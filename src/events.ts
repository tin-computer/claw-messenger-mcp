/**
 * SEP-3415 (io.modelcontextprotocol/events) push & poll event support for
 * Claw Messenger MCP server.
 *
 * Bridges inbound WebSocket frames from ClawWs to thin EventOccurrence
 * notifications over stdio, with messageId deduplication, per-chat burst
 * coalescing, TTL expiration, and revocation propagation.
 */

import { randomUUID } from "node:crypto";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ErrorCode, InitializeRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export const EVENTS_PROTOCOL_VERSION = "2026-07-28";
export const EVENTS_EXTENSION_KEY = "io.modelcontextprotocol/events";
export const INBOUND_EVENT_URI = "claw://messages/inbound";
export const INBOUND_EVENT_NAME = "claw.message.received";

const DEFAULT_TTL_SECONDS = 30 * 60;
const MAX_TTL_SECONDS = 30 * 60;
const MAX_SEEN_IDS = 500;
const MAX_POLL_BUFFER = 200;
const DEFAULT_COALESCE_MS = 1_500;

export interface EventInboundMessage {
  from: string;
  text: string;
  messageId: string;
  isGroup: boolean;
  chatId: string;
  receivedAt: string;
}

export interface EventSource {
  hasApiKey: () => boolean;
  ensureListening: () => Promise<void>;
  onMessage: (listener: (msg: EventInboundMessage) => void) => () => void;
  onClose: (listener: (code: number, reason: string, err: Error) => void) => () => void;
  redactKey: (text: string) => string;
}

export interface EventOccurrence {
  subscriptionId: string;
  eventId: string;
  type: typeof INBOUND_EVENT_NAME;
  timestamp: string;
  data: {
    messageId: string;
    messageIds?: string[];
    count?: number;
    from: string;
    isGroup: boolean;
    chatId: string;
    preview_bytes: number;
    action: string;
    text?: string;
    texts?: string[];
  };
}

interface PendingBatch {
  messages: EventInboundMessage[];
  timer: NodeJS.Timeout;
}

interface Subscription {
  subscriptionId: string;
  deliveryMode: "push" | "poll";
  fromFilter?: string;
  expiresAt: number;
  status: "active" | "terminated" | "expired";
  terminationReason?: string;
  ttlTimer: NodeJS.Timeout;
  batches: Map<string, PendingBatch>;
  pollQueue: Array<{ seq: number; occurrence: EventOccurrence }>;
}

const EventsListRequestSchema = z.object({
  method: z.literal("events/list"),
  params: z.object({}).passthrough().optional(),
});

const EventsSubscribeParamsSchema = z
  .object({
    uri: z.string().optional(),
    name: z.string().optional(),
    event: z.string().optional(),
    deliveryMode: z.enum(["push", "poll"]).optional(),
    filter: z
      .object({
        from: z.string().optional(),
      })
      .passthrough()
      .optional(),
    ttlSeconds: z.number().int().min(1).max(MAX_TTL_SECONDS).optional(),
  })
  .passthrough()
  .optional();

const EventsSubscribeRequestSchema = z.object({
  method: z.literal("events/subscribe"),
  params: EventsSubscribeParamsSchema,
});

const EventsStreamRequestSchema = z.object({
  method: z.literal("events/stream"),
  params: EventsSubscribeParamsSchema,
});

const EventsUnsubscribeRequestSchema = z.object({
  method: z.literal("events/unsubscribe"),
  params: z
    .object({
      subscriptionId: z.string().min(1),
    })
    .passthrough(),
});

const EventsPollRequestSchema = z.object({
  method: z.literal("events/poll"),
  params: z
    .object({
      subscriptionId: z.string().min(1),
      cursor: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .passthrough(),
});

function parseCoalesceMs(): number {
  const raw = process.env.CLAW_MCP_EVENTS_COALESCE_MS;
  if (raw === undefined || raw === "") return DEFAULT_COALESCE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_COALESCE_MS;
  return Math.min(Math.floor(parsed), 10_000);
}

export function isEventsEnabled(argv = process.argv, env = process.env): boolean {
  if (argv.includes("--no-events")) return false;
  if (env.CLAW_MCP_DISABLE_EVENTS === "1") return false;
  return true;
}

export function attachEventsSupport(lowLevelServer: Server, source: EventSource): { dispose: () => void } {
  const enabled = isEventsEnabled();
  const inlineBody = process.env.CLAW_MCP_EVENTS_INLINE_BODY === "1";
  const coalesceMs = parseCoalesceMs();

  const subscriptions = new Map<string, Subscription>();
  const seenMessageIds = new Set<string>();
  let eventSeq = 0;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let disposed = false;

  // Override initialize to negotiate 2026-07-28 + io.modelcontextprotocol/events
  // when requested, while preserving 1.x (2025-11-25 and older) negotiation intact.
  const baseOnInitialize = (
    lowLevelServer as unknown as {
      _oninitialize: (req: z.infer<typeof InitializeRequestSchema>) => Promise<{
        protocolVersion: string;
        capabilities: Record<string, unknown>;
        serverInfo: unknown;
        instructions?: string;
      }>;
    }
  )._oninitialize.bind(lowLevelServer);

  lowLevelServer.setRequestHandler(InitializeRequestSchema, async (request) => {
    const baseResult = await baseOnInitialize(request);
    if (!enabled || request.params.protocolVersion !== EVENTS_PROTOCOL_VERSION) {
      return baseResult;
    }
    const existingExtensions =
      baseResult.capabilities &&
      typeof baseResult.capabilities.extensions === "object" &&
      baseResult.capabilities.extensions !== null
        ? (baseResult.capabilities.extensions as Record<string, unknown>)
        : {};
    return {
      ...baseResult,
      protocolVersion: EVENTS_PROTOCOL_VERSION,
      capabilities: {
        ...baseResult.capabilities,
        extensions: {
          ...existingExtensions,
          [EVENTS_EXTENSION_KEY]: {
            delivery: ["push", "poll"],
          },
        },
      },
    };
  });

  function rememberMessageId(messageId: string): boolean {
    if (!messageId) return true;
    if (seenMessageIds.has(messageId)) return false;
    seenMessageIds.add(messageId);
    if (seenMessageIds.size > MAX_SEEN_IDS) {
      const oldest = seenMessageIds.values().next().value;
      if (oldest !== undefined) seenMessageIds.delete(oldest);
    }
    return true;
  }

  function buildOccurrence(sub: Subscription, batch: EventInboundMessage[]): EventOccurrence {
    const last = batch[batch.length - 1];
    const seq = ++eventSeq;
    const totalBytes = batch.reduce((sum, m) => sum + Buffer.byteLength(m.text, "utf8"), 0);
    if (batch.length === 1) {
      return {
        subscriptionId: sub.subscriptionId,
        eventId: last.messageId || `evt-${seq}`,
        type: INBOUND_EVENT_NAME,
        timestamp: last.receivedAt,
        data: {
          messageId: last.messageId,
          from: last.from,
          isGroup: last.isGroup,
          chatId: last.chatId,
          preview_bytes: totalBytes,
          action: "Call read_inbound_message(messageId) to inspect the text.",
          ...(inlineBody ? { text: last.text } : {}),
        },
      };
    }
    const ids = batch.map((m) => m.messageId).filter(Boolean);
    return {
      subscriptionId: sub.subscriptionId,
      eventId: last.messageId || `evt-${seq}`,
      type: INBOUND_EVENT_NAME,
      timestamp: last.receivedAt,
      data: {
        messageId: last.messageId,
        messageIds: ids,
        count: batch.length,
        from: last.from,
        isGroup: last.isGroup,
        chatId: last.chatId,
        preview_bytes: totalBytes,
        action: "Call read_inbound_message(from) to inspect the texts.",
        ...(inlineBody ? { texts: batch.map((m) => m.text) } : {}),
      },
    };
  }

  function emitNotification(method: string, params: Record<string, unknown>): void {
    if (disposed) return;
    void lowLevelServer.notification({ method, params }).catch(() => {
      // Ignore notification write errors when transport is closing.
    });
  }

  function flushBatch(sub: Subscription, chatKey: string): void {
    const pending = sub.batches.get(chatKey);
    if (!pending) return;
    clearTimeout(pending.timer);
    sub.batches.delete(chatKey);
    if (sub.status !== "active" || pending.messages.length === 0) return;

    const occurrence = buildOccurrence(sub, pending.messages);
    const seq = eventSeq;
    sub.pollQueue.push({ seq, occurrence });
    if (sub.pollQueue.length > MAX_POLL_BUFFER) {
      sub.pollQueue.splice(0, sub.pollQueue.length - MAX_POLL_BUFFER);
    }

    if (sub.deliveryMode === "push") {
      emitNotification("notifications/events/occurred", { ...occurrence });
    }
  }

  function clearSubscriptionTimers(sub: Subscription): void {
    clearTimeout(sub.ttlTimer);
    for (const pending of sub.batches.values()) {
      clearTimeout(pending.timer);
    }
    sub.batches.clear();
  }

  function hasActiveSubscriptions(): boolean {
    for (const sub of subscriptions.values()) {
      if (sub.status === "active") return true;
    }
    return false;
  }

  function scheduleReconnect(): void {
    if (disposed || reconnectTimer || !hasActiveSubscriptions()) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (disposed || !hasActiveSubscriptions()) return;
      void source.ensureListening().catch(() => {
        // Close handler handles fatal termination; transient failures retry.
        scheduleReconnect();
      });
    }, 300);
  }

  const unsubMessage = source.onMessage((msg) => {
    if (disposed) return;
    if (!rememberMessageId(msg.messageId)) return;

    for (const sub of subscriptions.values()) {
      if (sub.status !== "active") continue;
      if (sub.fromFilter && msg.from !== sub.fromFilter) continue;

      const chatKey = msg.chatId || msg.from;
      const existing = sub.batches.get(chatKey);
      if (existing) {
        existing.messages.push(msg);
      } else if (coalesceMs === 0) {
        sub.batches.set(chatKey, {
          messages: [msg],
          timer: setTimeout(() => {}, 0),
        });
        flushBatch(sub, chatKey);
      } else {
        const timer = setTimeout(() => flushBatch(sub, chatKey), coalesceMs);
        sub.batches.set(chatKey, { messages: [msg], timer });
      }
    }
  });

  const unsubClose = source.onClose((code, _reason, err) => {
    if (disposed) return;
    if (code === 4001 || code === 4003) {
      const termReason = code === 4001 ? "invalid_api_key" : "account_inactive";
      const safeMessage = source.redactKey(err.message || termReason);
      for (const sub of subscriptions.values()) {
        if (sub.status !== "active") continue;
        sub.status = "terminated";
        sub.terminationReason = termReason;
        clearSubscriptionTimers(sub);
        emitNotification("notifications/events/status", {
          subscriptionId: sub.subscriptionId,
          status: "terminated",
          reason: termReason,
          message: safeMessage,
        });
      }
      return;
    }

    // Transient disconnect (e.g., 1012 account move or 1006 network drop): keep
    // active subscriptions alive by re-opening the upstream WebSocket.
    if (hasActiveSubscriptions()) {
      scheduleReconnect();
    }
  });

  lowLevelServer.setRequestHandler(EventsListRequestSchema, async () => {
    if (!enabled) {
      throw new McpError(ErrorCode.MethodNotFound, "Events extension is disabled.");
    }
    return {
      events: [
        {
          uri: INBOUND_EVENT_URI,
          name: INBOUND_EVENT_NAME,
          description: "Wakes the session when a registered phone contact replies over iMessage, RCS, or SMS.",
          deliveryModes: ["push", "poll"],
          filterSchema: {
            type: "object",
            properties: {
              from: {
                type: "string",
                description: "Optional E.164 phone number filter",
              },
            },
            additionalProperties: false,
          },
        },
      ],
    };
  });

  async function handleSubscribe(
    params: z.infer<typeof EventsSubscribeParamsSchema>,
    defaultMode: "push" | "poll",
  ) {
    if (!enabled) {
      throw new McpError(ErrorCode.MethodNotFound, "Events extension is disabled.");
    }
    const requestedUri = params?.uri;
    const requestedName = params?.name ?? params?.event;
    if (requestedUri && requestedUri !== INBOUND_EVENT_URI) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown event uri: ${requestedUri}`);
    }
    if (requestedName && requestedName !== INBOUND_EVENT_NAME) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown event name: ${requestedName}`);
    }

    try {
      await source.ensureListening();
    } catch (err) {
      const msg = source.redactKey(err instanceof Error ? err.message : String(err));
      const code = (err as { code?: string })?.code;
      const next = (err as { next?: string })?.next;
      throw new McpError(
        ErrorCode.InvalidRequest,
        code ? `${code}: ${msg}${next ? ` ${next}` : ""}` : msg,
      );
    }

    const subscriptionId = `sub_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const deliveryMode = params?.deliveryMode ?? defaultMode;
    const fromFilter = typeof params?.filter?.from === "string" && params.filter.from.trim() ? params.filter.from.trim() : undefined;
    const ttlSeconds = params?.ttlSeconds ?? DEFAULT_TTL_SECONDS;
    const expiresAt = Date.now() + ttlSeconds * 1000;

    const ttlTimer = setTimeout(() => {
      const current = subscriptions.get(subscriptionId);
      if (!current || current.status !== "active") return;
      current.status = "expired";
      clearSubscriptionTimers(current);
      emitNotification("notifications/events/status", {
        subscriptionId,
        status: "expired",
        reason: "ttl_elapsed",
      });
    }, ttlSeconds * 1000);
    ttlTimer.unref?.();

    const sub: Subscription = {
      subscriptionId,
      deliveryMode,
      fromFilter,
      expiresAt,
      status: "active",
      ttlTimer,
      batches: new Map(),
      pollQueue: [],
    };
    subscriptions.set(subscriptionId, sub);

    return {
      subscriptionId,
      uri: INBOUND_EVENT_URI,
      name: INBOUND_EVENT_NAME,
      deliveryMode,
      status: sub.status,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  lowLevelServer.setRequestHandler(EventsSubscribeRequestSchema, async (req) =>
    handleSubscribe(req.params, "push"),
  );

  lowLevelServer.setRequestHandler(EventsStreamRequestSchema, async (req) =>
    handleSubscribe(req.params, "push"),
  );

  lowLevelServer.setRequestHandler(EventsUnsubscribeRequestSchema, async (req) => {
    if (!enabled) {
      throw new McpError(ErrorCode.MethodNotFound, "Events extension is disabled.");
    }
    const { subscriptionId } = req.params;
    const sub = subscriptions.get(subscriptionId);
    if (sub) {
      clearSubscriptionTimers(sub);
      subscriptions.delete(subscriptionId);
    }
    return {
      subscriptionId,
      unsubscribed: Boolean(sub),
    };
  });

  lowLevelServer.setRequestHandler(EventsPollRequestSchema, async (req) => {
    if (!enabled) {
      throw new McpError(ErrorCode.MethodNotFound, "Events extension is disabled.");
    }
    const { subscriptionId, cursor, limit = 50 } = req.params;
    const sub = subscriptions.get(subscriptionId);
    if (!sub) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown subscriptionId: ${subscriptionId}`);
    }
    const afterSeq = cursor ? Number(cursor) : 0;
    const matched = sub.pollQueue.filter((item) => item.seq > (Number.isFinite(afterSeq) ? afterSeq : 0));
    const slice = matched.slice(0, limit);
    const nextCursor = slice.length > 0 ? String(slice[slice.length - 1].seq) : cursor ?? "0";
    return {
      subscriptionId,
      status: sub.status,
      ...(sub.terminationReason ? { reason: sub.terminationReason } : {}),
      events: slice.map((item) => item.occurrence),
      nextCursor,
    };
  });

  function dispose(): void {
    disposed = true;
    unsubMessage();
    unsubClose();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    for (const sub of subscriptions.values()) {
      clearSubscriptionTimers(sub);
    }
    subscriptions.clear();
  }

  return { dispose };
}
