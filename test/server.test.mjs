import assert from "node:assert/strict";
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
    assert.equal(tools.length, 9);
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
