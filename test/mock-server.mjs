// A local stand-in for the Claw Messenger API. It sends no texts.
// Any key is accepted unless it contains "notarealkey". Each sent message gets one reply.
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

// The free test is off unless `freeTest` is set. A test plays the user's text with `textCode()`.
export const FREE_TEST_KEY = "cm_live_free_test_key";
export function startMock({ port = 0, replyDelayMs = 200, log = () => {}, freeTest = false } = {}) {
  const routes = [];
  const sent = [];
  let codes = 0;
  let outcome = "waiting";
  let messagesLeft = 20;
  const claimUrl = "https://www.clawmessenger.com/claim?t=claim-token";
  const testInfo = () => ({
    messages_left: messagesLeft,
    ends_at: "2027-01-01T00:00:00+00:00",
    upgrade_url: claimUrl,
    can_invite_guest: messagesLeft > 0,
    ...(messagesLeft <= 5 ? { tell_user: `${messagesLeft} free Claw Messenger messages left. Pick a plan: ${claimUrl}` } : {}),
  });
  let connections = 0;
  let totalConnections = 0;
  let routeLimitError = false;
  let sendLimitError = null;
  const keyOk = (req) => {
    const auth = req.headers.authorization ?? "";
    const key = auth.startsWith("Bearer ")
      ? auth.slice(7)
      : new URL(req.url, "http://x").searchParams.get("key") ?? "";
    return key.length > 0 && !key.includes("notarealkey");
  };
  const http = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const path = new URL(req.url, "http://x").pathname;
      log({ http: `${req.method} ${path}`, body });
      const send = (status, payload, extraHeaders = {}) => {
        res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
        res.end(JSON.stringify(payload));
      };
      if (path.startsWith("/api/public/free-test")) {
        if (path.endsWith("/status")) {
          if (JSON.parse(body).poll_token !== `poll-${codes}`) return send(404, { detail: "Unknown code." });
          if (outcome !== "confirmed") return send(200, { status: outcome });
          return send(200, {
            status: "confirmed",
            phone_number: "+15555550123",
            free_test: testInfo(),
            api_key: FREE_TEST_KEY,
          });
        }
        if (!freeTest) return send(503, { detail: "The free test is not available right now." });
        if (path.endsWith("/code")) {
          codes += 1;
          outcome = "waiting";
          const message = "Connect me to my agent: claw-abc2345";
          return send(200, {
            code: "claw-abc2345",
            poll_token: `poll-${codes}`,
            text_to: "+15555550100",
            message,
            sms_link: `sms:+15555550100?&body=${encodeURIComponent(message)}`,
            expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
          });
        }
        return send(200, { messages: 20, days: 7 });
      }
      if (!keyOk(req)) return send(401, { detail: "Invalid API key" });
      if (path === "/api/routes" && req.method === "POST") {
        if (routeLimitError) {
          return send(
            429,
            {
              detail:
                "phone_route_limit_reached: Your Base plan includes 1 registered contact and you have 1.",
            },
            { "X-Claw-Upgrade-Url": "https://www.clawmessenger.com/billing?upgrade=next" },
          );
        }
        const { phone_number } = JSON.parse(body);
        const already = routes.some((r) => r.phone_number === phone_number);
        if (!already) routes.push({ phone_number });
        return send(200, { ok: true, phone_number, already_claimed: already });
      }
      if (path === "/api/routes") return send(200, { routes });
      if (path === "/api/free-test/invite") {
        if (req.headers.authorization !== `Bearer ${FREE_TEST_KEY}`) {
          return send(409, { detail: "No guest invite is available on this account." });
        }
        return send(200, { code: "claw-guest23", poll_token: "guest-poll", text_to: "+15555550100", expires_at: "2027-01-01T00:00:00+00:00" });
      }
      if (path === "/api/free-test") {
        if (sendLimitError) {
        ws.send(
          JSON.stringify({
            id: m.id,
            ok: false,
            error: sendLimitError.error,
            errorCode: sendLimitError.errorCode,
            ...(sendLimitError.upgradeUrl ? { upgradeUrl: sendLimitError.upgradeUrl } : {}),
          }),
        );
        return;
      }
      const onTest = req.headers.authorization === `Bearer ${FREE_TEST_KEY}`;
        return send(200, { free_test: onTest ? testInfo() : null, offer: null });
      }
      if (path === "/api/agent/readiness") {
        const ready = connections > 0;
        return send(200, {
          ready,
          action: ready ? "send_controlled_test" : "connect_agent",
          connection_state: ready ? "ready" : "never_connected",
        });
      }
      send(404, { detail: "Not Found" });
    });
  });
  const wss = new WebSocketServer({ server: http, path: "/ws" });
  wss.on("connection", (ws, req) => {
    log({ ws: "open", url: req.url.replace(/key=[^&]+/, "key=..."), header: Boolean(req.headers.authorization) });
    if (!keyOk(req)) {
      const reason = "API key not recognized. Regenerate your key at clawmessenger.com/dashboard";
      ws.send(JSON.stringify({ type: "error", message: reason, close_code: 4001 }));
      ws.close(4001, reason);
      return;
    }
    connections += 1;
    totalConnections += 1;
    ws.on("close", () => (connections -= 1));
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (m.type !== "send") return;
      sent.push({ to: m.to });
      log({ send: { to: m.to, text: m.parts?.[0]?.value } });
      if (sendLimitError) {
        ws.send(
          JSON.stringify({
            id: m.id,
            ok: false,
            error: sendLimitError.error,
            errorCode: sendLimitError.errorCode,
            ...(sendLimitError.upgradeUrl ? { upgradeUrl: sendLimitError.upgradeUrl } : {}),
          }),
        );
        return;
      }
      const onTest = req.headers.authorization === `Bearer ${FREE_TEST_KEY}`;
      if (onTest && messagesLeft === 0) {
        const error = `free_test_ended: the free Claw Messenger messages are used up. Pick a plan at ${claimUrl}`;
        ws.send(JSON.stringify({ id: m.id, ok: false, error, errorCode: "free_test_ended", freeTest: testInfo() }));
        return;
      }
      if (onTest) messagesLeft -= 1;
      ws.send(JSON.stringify({ id: m.id, ok: true, status: "accepted", freeTest: onTest ? testInfo() : null }));
      setTimeout(() => {
        ws.send(JSON.stringify({ type: "message", from: m.to, text: "Got it, yes", messageId: `in-${m.id}` }));
      }, replyDelayMs);
    });
  });
  return new Promise((resolve) => {
    http.listen(port, "127.0.0.1", () =>
      resolve({
        sent,
        getConnections: () => connections,
        getTotalConnections: () => totalConnections,
        textCode: (result = "confirmed") => (outcome = result),
        setMessagesLeft: (n) => (messagesLeft = n),
        setRouteLimitError: (enabled) => (routeLimitError = enabled),
        setSendLimitError: (err) => (sendLimitError = err),
        pushInbound: (frame) => {
          const payload = JSON.stringify({ type: "message", ...frame });
          for (const c of wss.clients) {
            if (c.readyState === 1) c.send(payload);
          }
        },
        closeAll: (code, reason) => {
          for (const c of wss.clients) {
            c.send(JSON.stringify({ type: "error", message: reason, close_code: code }));
            c.close(code, reason);
          }
        },
        moveAccount: () => {
          for (const c of wss.clients) {
            c.send(JSON.stringify({ type: "error", message: "Account moved. Reconnecting.", close_code: 1012 }));
            c.close(1012, "Account moved. Reconnecting.");
          }
        },
        url: `http://127.0.0.1:${http.address().port}`,
        close: () => {
          for (const c of wss.clients) c.terminate();
          wss.close();
          http.close();
        },
      }),
    );
  });
}
