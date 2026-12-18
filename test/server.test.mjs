import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { FREE_TEST_KEY, startMock } from "./mock-server.mjs";

const PHONE = "+15555550123";
let mock;
const seen = [];
before(async () => {
  mock = await startMock({ log: (e) => seen.push(e) });
});
after(() => mock.close());

async function withClient(key, run, api = mock) {
  const client = new Client({ name: "test", version: "0" });
  const env = { PATH: process.env.PATH, CLAW_MESSENGER_API_URL: api.url };
  if (key) env.CLAW_MESSENGER_API_KEY = key;
  await client.connect(new StdioClientTransport({ command: "node", args: ["dist/index.js"], env }));
  const call = async (name, args = {}) => {
    const t = Date.now();
    const r = await client.callTool({ name, arguments: args });
    return { error: r.isError === true, text: r.content[0].text, ms: Date.now() - t };
  };
  try {
    await run(call, client);
  } finally {
    await client.close();
  }
}

test("starts without a key, and every tool says how to get one", () =>
  withClient("", async (call, client) => {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 10);
    assert.ok(client.getInstructions().length < 1500);
    const start = await call("get_started");
    assert.equal(start.error, false);
    assert.equal(JSON.parse(start.text).api_key_set, false);
    for (const [name, args] of [
      ["send_text_message", { to: PHONE, text: "hi" }],
      ["wait_for_reply", { timeout_seconds: 5 }],
      ["register_contact", { phone_number: PHONE }],
      ["check_readiness", {}],
    ]) {
      const r = await call(name, args);
      assert.equal(r.error, true);
      assert.equal(JSON.parse(r.text).error, "missing_api_key");
    }
  }));

test("a rejected key comes back at once on every tool", () =>
  withClient("cm_live_00000000_notarealkey0000", async (call) => {
    for (const [name, args] of [
      ["send_text_message", { to: PHONE, text: "hi" }],
      ["wait_for_reply", { timeout_seconds: 60 }],
      ["register_contact", { phone_number: PHONE }],
      ["list_contacts", {}],
      ["check_readiness", {}],
    ]) {
      const r = await call(name, args);
      assert.equal(r.error, true, name);
      assert.equal(JSON.parse(r.text).error, "invalid_api_key", name);
      assert.ok(r.ms < 3000, `${name} took ${r.ms}ms`);
      assert.ok(!r.text.includes("notarealkey"));
    }
  }));

test("register, check, send, and read the reply", () =>
  withClient("cm_live_test_key", async (call) => {
    assert.equal((await call("register_contact", { phone_number: PHONE })).error, false);
    assert.equal(JSON.parse((await call("check_readiness")).text).ready, true);
    assert.equal(JSON.parse((await call("send_text_message", { to: PHONE, text: "done?" })).text).sent, true);
    // A filter for someone else must not throw this reply away.
    assert.deepEqual(
      JSON.parse((await call("wait_for_reply", { timeout_seconds: 1, from: "+15555550199" })).text).received,
      [],
    );
    const reply = JSON.parse((await call("wait_for_reply", { timeout_seconds: 10 })).text);
    assert.equal(reply.received[0].text, "Got it, yes");
  }));

test("the key never appears in a URL", () => {
  const opens = seen.filter((e) => e.ws === "open");
  assert.ok(opens.length > 0);
  for (const e of opens) {
    assert.ok(e.header);
    assert.ok(!e.url.includes("key="));
    assert.match(e.url, /client=claw-messenger-mcp\/\d/);
  }
});

test("only sending a text is marked as reaching outside the account", () =>
  withClient("", async (_call, client) => {
    const { tools } = await client.listTools();
    const needsApproval = tools
      .filter((t) => !t.annotations.readOnlyHint && (t.annotations.destructiveHint !== false || t.annotations.openWorldHint !== false))
      .map((t) => t.name);
    assert.deepEqual(needsApproval, ["send_text_message"]);
  }));

// What the texts said before the free test existed. They must not change while it is off.
const SET_A_KEY =
  "Ask the user to create a key at https://www.clawmessenger.com/dashboard and set CLAW_MESSENGER_API_KEY in this MCP server's env, then restart the server. Call get_started for plans and setup steps.";

async function withFreeTest(run) {
  const api = await startMock({ freeTest: true });
  try {
    await withClient("", (call) => run(call, api), api);
  } finally {
    api.close();
  }
}

test("with the free test off, nothing points to it", () =>
  withClient("", async (call) => {
    const start = JSON.parse((await call("get_started")).text);
    assert.deepEqual(Object.keys(start), [
      "api_key_set", "what_it_does", "get_a_key", "set_the_key", "plans_per_month", "first_text", "limits", "docs",
    ]);
    const missing = JSON.parse((await call("list_contacts")).text);
    assert.equal(missing.next, SET_A_KEY);
    const refused = await call("start_free_test");
    assert.equal(refused.error, true);
    assert.equal(JSON.parse(refused.text).error, "free_test_unavailable");
    assert.equal(JSON.parse(refused.text).next, SET_A_KEY);
    assert.equal(JSON.parse((await call("check_free_test")).text).error, "free_test_not_started");
  }));

test("a free test runs from the code to a reply, and the key is never shown", () =>
  withFreeTest(async (call, api) => {
    const seenTexts = [];
    const ask = async (name, args) => {
      const r = await call(name, args);
      seenTexts.push(r.text);
      return { ...r, data: JSON.parse(r.text) };
    };
    assert.match((await ask("get_started")).data.free_test, /start_free_test.*20 messages over 7 days/);
    assert.match((await ask("list_contacts")).data.next, /^Call start_free_test/);

    const started = (await ask("start_free_test")).data;
    assert.equal(
      started.tell_user,
      "Text CLAW-ABC2345 to +15555550100 to start a free Claw Messenger test. No card, no sign-up.",
    );
    assert.match(started.sms_link, /^sms:/);
    assert.ok(!JSON.stringify(started).includes("poll-"));
    // Asking again gives the same code, and waiting says it is still waiting.
    assert.deepEqual((await ask("start_free_test")).data, started);
    assert.equal((await ask("check_free_test", { timeout_seconds: 0 })).data.status, "waiting_for_text");
    assert.match((await ask("list_contacts")).data.next, /check_free_test/);

    setTimeout(() => api.textCode(), 500);
    const confirmed = (await ask("check_free_test", { timeout_seconds: 10 })).data;
    assert.equal(confirmed.status, "confirmed");
    assert.equal(confirmed.phone_number, PHONE);
    assert.match(confirmed.next, /first text now.*Name Claw Messenger.*wait_for_reply/);
    assert.match(confirmed.keep_it.tell_user, /Claw Messenger.*claim\?t=.*CLAW_MESSENGER_API_KEY/);

    const sent = (await ask("send_text_message", { to: PHONE, text: "hi" })).data;
    assert.equal(sent.free_test.messages_left, 19);
    assert.match(sent.next, /wait_for_reply/);
    assert.match(sent.note, /^A status of accepted or delivered is diagnostic/);
    const invite = (await ask("invite_to_free_test")).data;
    assert.equal(invite.share_text, "Text CLAW-GUEST23 to +15555550100 to chat with my agent on Claw Messenger.");
    assert.ok(!JSON.stringify(invite).includes("guest-poll"));
    assert.deepEqual(api.sent.map((m) => m.to), [PHONE]);
    assert.equal((await ask("wait_for_reply", { timeout_seconds: 10 })).data.received.length, 1);
    assert.equal((await ask("check_free_test")).data.status, "running");
    assert.equal((await ask("start_free_test")).data.error, "api_key_already_set");

    api.setMessagesLeft(0);
    const ended = (await ask("send_text_message", { to: PHONE, text: "hi" })).data;
    assert.equal(ended.error, "free_test_ended");
    assert.match(ended.next, /Claw Messenger/);
    assert.equal((await ask("check_free_test")).data.status, "over");
    for (const text of seenTexts) assert.ok(!text.includes(FREE_TEST_KEY));
  }));

test("an account that is not on a free test cannot invite", () =>
  withClient("cm_live_test_key", async (call) => {
    const r = await call("invite_to_free_test");
    assert.equal(r.error, true);
    assert.match(r.text, /No guest invite is available/);
  }));

test("a text that cannot start a test says why", () =>
  withFreeTest(async (call, api) => {
    for (const reason of ["phone_already_used", "phone_in_use", "expired", "unavailable"]) {
      await call("start_free_test");
      api.textCode(reason);
      const r = await call("check_free_test", { timeout_seconds: 5 });
      assert.equal(r.error, true);
      assert.equal(JSON.parse(r.text).error, `free_test_${reason}`);
    }
  }));

test("waiting for a reply survives the user signing in to keep the account", () =>
  withFreeTest(async (call, api) => {
    await call("start_free_test");
    api.textCode();
    await call("check_free_test");
    const waiting = call("wait_for_reply", { timeout_seconds: 4 });
    setTimeout(() => api.moveAccount(), 1_000);
    const r = await waiting;
    assert.equal(r.error, false, r.text);
    assert.deepEqual(JSON.parse(r.text).received, []);
    assert.equal((await call("send_text_message", { to: PHONE, text: "hi" })).error, false);
  }));

// ---------------------------------------------------------------------------
// PR-1B: Actionable ToolError hints for plan limits
// ---------------------------------------------------------------------------

test("PR-1B: limit errors on send_text_message and register_contact return actionable upgrade URL", async () => {
  const api = await startMock();
  try {
    await withClient("cm_live_limit_key", async (call) => {
      api.setSendLimitError({
        errorCode: "monthly_message_limit_reached",
        error: "monthly_message_limit_reached: Your Base plan hit its 250-message monthly cap.",
      });
      const msgLimit = await call("send_text_message", { to: PHONE, text: "hi" });
      assert.equal(msgLimit.error, true);
      const msgPayload = JSON.parse(msgLimit.text);
      assert.equal(msgPayload.error, "monthly_message_limit_reached");
      assert.match(msgPayload.next, /https:\/\/www\.clawmessenger\.com\/billing\?upgrade=next/);

      api.setSendLimitError({
        errorCode: "phone_route_limit_reached",
        error: "phone_route_limit_reached: Your Base plan includes 1 registered contact.",
        upgradeUrl: "https://www.clawmessenger.com/billing?upgrade=next",
      });
      const routeSendLimit = await call("send_text_message", { to: PHONE, text: "hi" });
      assert.equal(routeSendLimit.error, true);
      const routeSendPayload = JSON.parse(routeSendLimit.text);
      assert.equal(routeSendPayload.error, "phone_route_limit_reached");
      assert.match(routeSendPayload.next, /https:\/\/www\.clawmessenger\.com\/billing\?upgrade=next/);

      api.setRouteLimitError(true);
      const regLimit = await call("register_contact", { phone_number: "+15555550199" });
      assert.equal(regLimit.error, true);
      const regPayload = JSON.parse(regLimit.text);
      assert.equal(regPayload.error, "phone_route_limit_reached");
      assert.match(regPayload.next, /https:\/\/www\.clawmessenger\.com\/billing\?upgrade=next/);
    }, api);
  } finally {
    api.close();
  }
});

// ---------------------------------------------------------------------------
// SEP-3415 (io.modelcontextprotocol/events) raw stdio tests
// ---------------------------------------------------------------------------

async function withRawStdio(key, run, { api = mock, envExtra = {}, args = [] } = {}) {
  const env = {
    PATH: process.env.PATH,
    CLAW_MESSENGER_API_URL: api.url,
    CLAW_MCP_EVENTS_COALESCE_MS: "80",
    ...envExtra,
  };
  if (key) env.CLAW_MESSENGER_API_KEY = key;
  const child = spawn("node", ["dist/index.js", ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  const notifWaiters = [];

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
      } else if (msg.method) {
        notifications.push(msg);
        for (const wake of notifWaiters.splice(0)) wake();
      }
    }
  });

  const rpc = (method, params = {}) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC ${method} timed out`));
      }, 5000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };

  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  };

  const waitNotification = async (predicate, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = notifications.find(predicate);
      if (found) return found;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.max(10, deadline - Date.now()));
        notifWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    throw new Error(`Timed out waiting for notification. Seen: ${JSON.stringify(notifications)}`);
  };

  try {
    await run({ rpc, notify, notifications, waitNotification });
  } finally {
    child.stdin.end();
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }
}

test("SEP-3415: initialize negotiates 2026-07-28 events and preserves 2025-11-25 fallback", async () => {
  await withRawStdio("cm_live_sep_test", async ({ rpc, notify }) => {
    const init = await rpc("initialize", {
      protocolVersion: "2026-07-28",
      capabilities: {},
      clientInfo: { name: "claude-code-test", version: "2.1.345" },
    });
    assert.equal(init.result.protocolVersion, "2026-07-28");
    assert.deepEqual(init.result.capabilities.extensions["io.modelcontextprotocol/events"], {
      delivery: ["push", "poll"],
    });
    notify("notifications/initialized");

    const listed = await rpc("events/list");
    assert.equal(listed.result.events.length, 1);
    assert.equal(listed.result.events[0].name, "claw.message.received");
    assert.equal(listed.result.events[0].uri, "claw://messages/inbound");
    assert.deepEqual(listed.result.events[0].deliveryModes, ["push", "poll"]);
  });

  await withRawStdio("cm_live_sep_legacy", async ({ rpc, notify }) => {
    const init = await rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "codex-test", version: "0.169.0" },
    });
    assert.equal(init.result.protocolVersion, "2025-11-25");
    assert.equal(init.result.capabilities.extensions?.["io.modelcontextprotocol/events"], undefined);
    notify("notifications/initialized");
    const tools = await rpc("tools/list");
    assert.equal(tools.result.tools.length, 10);
    assert.ok(tools.result.tools.some((t) => t.name === "wait_for_reply"));
    assert.ok(tools.result.tools.some((t) => t.name === "read_inbound_message"));
  });

  await withRawStdio(
    "cm_live_sep_disabled",
    async ({ rpc, notify }) => {
      const init = await rpc("initialize", {
        protocolVersion: "2026-07-28",
        capabilities: {},
        clientInfo: { name: "claude-code-test", version: "2.1.345" },
      });
      assert.equal(init.result.capabilities.extensions?.["io.modelcontextprotocol/events"], undefined);
      notify("notifications/initialized");
      const listed = await rpc("events/list");
      assert.ok(listed.error);
    },
    { envExtra: { CLAW_MCP_DISABLE_EVENTS: "1" } },
  );
});

test("SEP-3415: subscribe opens WS immediately, pushes thin EventOccurrence, coalesces bursts, and read_inbound_message drains inbox", async () => {
  const api = await startMock();
  try {
    await withRawStdio(
      "cm_live_sep_push_secret",
      async ({ rpc, notify, notifications, waitNotification }) => {
        await rpc("initialize", {
          protocolVersion: "2026-07-28",
          capabilities: {},
          clientInfo: { name: "claude-code-test", version: "2.1.345" },
        });
        notify("notifications/initialized");

        assert.equal(api.getConnections(), 0);
        const sub = await rpc("events/subscribe", {
          uri: "claw://messages/inbound",
          deliveryMode: "push",
        });
        assert.equal(sub.result.status, "active");
        assert.equal(api.getConnections(), 1);
        const subId = sub.result.subscriptionId;

        // Outbound echoes must be ignored.
        api.pushInbound({ from: PHONE, text: "echo", messageId: "echo-1", chatId: "chat-1", direction: "outbound" });

        // Push a real inbound message.
        api.pushInbound({ from: PHONE, text: "Secret body text", messageId: "msg-thin-1", chatId: "chat-1" });
        const occ = await waitNotification(
          (n) => n.method === "notifications/events/occurred" && n.params.eventId === "msg-thin-1",
        );
        assert.equal(occ.params.subscriptionId, subId);
        assert.equal(occ.params.type, "claw.message.received");
        assert.equal(occ.params.data.messageId, "msg-thin-1");
        assert.equal(occ.params.data.preview_bytes, Buffer.byteLength("Secret body text", "utf8"));
        assert.equal(occ.params.data.text, undefined);
        assert.ok(!JSON.stringify(occ).includes("Secret body text"));

        // Permissioned read_inbound_message retrieves and clears the message.
        const readResp = await rpc("tools/call", {
          name: "read_inbound_message",
          arguments: { messageId: "msg-thin-1" },
        });
        const readData = JSON.parse(readResp.result.content[0].text);
        assert.equal(readData.messages.length, 1);
        assert.equal(readData.messages[0].text, "Secret body text");
        assert.equal(readData.remaining, 0);

        // Burst coalescing: two rapid messages in the same chat coalesce into one notification.
        const beforeCount = notifications.filter((n) => n.method === "notifications/events/occurred").length;
        api.pushInbound({ from: PHONE, text: "Part 1", messageId: "burst-1", chatId: "chat-burst" });
        api.pushInbound({ from: PHONE, text: "Part 2", messageId: "burst-2", chatId: "chat-burst" });
        const burstOcc = await waitNotification(
          (n) => n.method === "notifications/events/occurred" && n.params.eventId === "burst-2",
        );
        await new Promise((r) => setTimeout(r, 160));
        const afterCount = notifications.filter((n) => n.method === "notifications/events/occurred").length;
        assert.equal(afterCount, beforeCount + 1);
        assert.equal(burstOcc.params.data.count, 2);
        assert.deepEqual(burstOcc.params.data.messageIds, ["burst-1", "burst-2"]);

        // Poll also returns cursor-indexed events.
        const polled = await rpc("events/poll", { subscriptionId: subId });
        assert.equal(polled.result.events.length, 2);

        // Unsubscribe tears down cleanly.
        const unsub = await rpc("events/unsubscribe", { subscriptionId: subId });
        assert.equal(unsub.result.unsubscribed, true);
      },
      { api },
    );
  } finally {
    api.close();
  }
});

test("SEP-3415: duplicate messageId after 1012 reconnect is deduplicated and 4003 terminates subscription without leaking apiKey", async () => {
  const api = await startMock();
  try {
    const SECRET_KEY = "cm_live_never_leak_this_key_999";
    await withRawStdio(
      SECRET_KEY,
      async ({ rpc, notify, notifications, waitNotification }) => {
        await rpc("initialize", {
          protocolVersion: "2026-07-28",
          capabilities: {},
          clientInfo: { name: "claude-code-test", version: "2.1.345" },
        });
        notify("notifications/initialized");

        const sub = await rpc("events/subscribe", { uri: "claw://messages/inbound" });
        const subId = sub.result.subscriptionId;

        api.pushInbound({ from: PHONE, text: "First delivery", messageId: "dup-1", chatId: "chat-dup" });
        await waitNotification((n) => n.method === "notifications/events/occurred" && n.params.eventId === "dup-1");

        // Trigger 1012 reconnect and wait for the subscription loop to open a new socket.
        assert.equal(api.getTotalConnections(), 1);
        api.moveAccount();
        const deadline = Date.now() + 3000;
        while (api.getTotalConnections() < 2 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(api.getTotalConnections(), 2);
        assert.equal(api.getConnections(), 1);

        // Replay duplicate messageId and then send a fresh one.
        api.pushInbound({ from: PHONE, text: "First delivery", messageId: "dup-1", chatId: "chat-dup" });
        api.pushInbound({ from: PHONE, text: "Fresh delivery", messageId: "fresh-2", chatId: "chat-fresh" });
        await waitNotification((n) => n.method === "notifications/events/occurred" && n.params.eventId === "fresh-2");
        const dupCount = notifications.filter(
          (n) => n.method === "notifications/events/occurred" && n.params.eventId === "dup-1",
        ).length;
        assert.equal(dupCount, 1);

        // Fatal 4003 close terminates subscription cleanly and never leaks apiKey.
        api.closeAll(4003, `Subscription inactive for key ${SECRET_KEY}`);
        const statusNotif = await waitNotification(
          (n) => n.method === "notifications/events/status" && n.params.subscriptionId === subId,
        );
        assert.equal(statusNotif.params.status, "terminated");
        assert.equal(statusNotif.params.reason, "account_inactive");
        assert.ok(!JSON.stringify(statusNotif).includes(SECRET_KEY));
      },
      { api },
    );
  } finally {
    api.close();
  }
});
