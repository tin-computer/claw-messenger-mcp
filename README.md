# Claw Messenger MCP server

Send an iMessage, text a phone number, or send SMS/RCS to a contact from any
AI agent that runs local MCP servers (Claude Code, Codex, Cursor, Claude Desktop and others). Two-way: the agent
can also wait for the human's reply. No Mac required; works from Linux, Docker,
Windows, or any cloud.

Backed by [Claw Messenger](https://www.clawmessenger.com), the Mac-free
iMessage, RCS, and SMS API for AI agents.

## Tools

| Tool | What it does |
| --- | --- |
| `get_started` | Explains how to get a key, plans and prices, and the steps to a first verified reply. Works without a key and sends nothing. |
| `send_text_message` | Send a text to a phone number. iPhone recipients get an iMessage experience; everyone else falls back to RCS or SMS automatically. |
| `wait_for_reply` | Wait for the next incoming message from a registered contact. |
| `register_contact` | Register a phone number the agent may have conversations with. |
| `list_contacts` | List registered contacts. |
| `check_readiness` | Verify the key, plan, and listener are ready before the first send. |

## Quick setup (`init`)

Configure your coding agent, add Codex auto-approval for `send_text_message`,
and append the proactive texting habit rule to `CLAUDE.md` / `AGENTS.md` in one
command:

```bash
npx -y @emotion-machine/claw-messenger-mcp init --phone +15551234567
```

It auto-detects installed clients (Claude Code, Codex, Cursor, Antigravity) and
works without an API key so you can start the 20-message no-card free test right
away. Common flags:

- `--client claude|codex|cursor|agy|all`: pick specific client(s) instead of auto-detecting
- `--phone +1...`: your E.164 phone number for the habit rule
- `--api-key cm_live_...`: optional API key (omit for the free test)
- `--project-dir <dir>`: directory for `CLAUDE.md` / `AGENTS.md` (default: current directory)
- `--dry-run`: preview planned edits without writing files
- `--no-habit`: skip updating `CLAUDE.md` / `AGENTS.md`

## Setup

1. Sign up at [clawmessenger.com](https://www.clawmessenger.com/sign-up) (7-day
   trial, card required) and copy your API key (`cm_live_...`) from the dashboard.
2. Add the server to your MCP client.

Claude Code:

```bash
claude mcp add claw-messenger -e CLAW_MESSENGER_API_KEY=cm_live_YOUR_KEY -- npx -y @emotion-machine/claw-messenger-mcp
```

Codex:

```bash
codex mcp add claw-messenger --env CLAW_MESSENGER_API_KEY=cm_live_YOUR_KEY -- npx -y @emotion-machine/claw-messenger-mcp
```

Cursor, Claude Desktop and other clients that run local servers:

```json
{
  "mcpServers": {
    "claw-messenger": {
      "command": "npx",
      "args": ["-y", "@emotion-machine/claw-messenger-mcp"],
      "env": {
        "CLAW_MESSENGER_API_KEY": "cm_live_YOUR_KEY"
      }
    }
  }
}
```

The server also starts without a key. The agent can then call `get_started` to
explain the setup, and the other tools say that the key is missing.

3. Register the phone number you want the agent to text
   (`register_contact`), then send a first message and confirm with
   `wait_for_reply`. Setup is proven only when a real reply reaches the agent;
   an accepted or delivered status alone is diagnostic.

## Approvals

Each tool carries MCP annotations. Reading, checking and registering a contact
reach nobody, so clients can run them without asking. `send_text_message` is
marked as reaching another person, so a client that asks before such actions
will ask before each text.

Codex asks before each text in an interactive session. In `codex exec` nobody is
there to answer, so the send is refused. To let an unattended run send, allow
that one tool in `~/.codex/config.toml`:

```toml
[mcp_servers.claw-messenger.tools.send_text_message]
approval_mode = "approve"
```

Only do this where every registered contact expects messages from the agent.

## Errors

A failed call returns `error`, `message` and `next`, where `next` is what to do.

| `error` | What to do |
| --- | --- |
| `missing_api_key` | Set `CLAW_MESSENGER_API_KEY` and restart the server. |
| `invalid_api_key` | Correct the key and restart. A retry with the same key fails again. |
| `account_inactive` | Check the plan on the billing page. |
| `try_again_later` | Wait a minute, then try once more. |
| `no_answer` | Check with the recipient before sending the same text again. |

## Unreleased

Not in 0.2.0 on npm yet.

- `start_free_test` and `check_free_test`: a free Claw Messenger test, with no
  card and no sign-up, for a user who has no API key. The user texts a code from
  their own phone, and the agent can then text that phone and read the replies.
  They work when Claw Messenger is offering a free test. `get_started` says
  whether it is.
- The key from a free test stays in memory and is never shown in a tool result.
  To keep the account, the user signs in with the link `check_free_test`
  returns, makes a key on the dashboard and sets `CLAW_MESSENGER_API_KEY`.
- `invite_to_free_test`: a code the user can pass on to one other person, who
  joins by texting it. Nobody is texted before they text us.
- `send_text_message` says what to do after the send, and how many free test
  messages are left.
- `wait_for_reply` keeps waiting when the server moves the connection.

## Development

`npm test` builds the server and runs it against a local stand-in for the API.
It needs no key and sends no texts.

## Notes and limits

- Messages route through a shared managed sending number; recipients see the
  conversation in Apple Messages (or their SMS/RCS app). You cannot bring your
  own number on self-serve plans.
- Inbound messages are delivered only from registered contacts. Plans register
  1 to 50 contacts and include 250 to 15,000 messages per month; see
  [pricing](https://www.clawmessenger.com/pricing.md).
- Conversational use, not bulk: every self-serve plan caps first-time
  conversations at 20 distinct new recipients per rolling 24 hours.
- Security details: <https://www.clawmessenger.com/security>. Agent guide:
  <https://www.clawmessenger.com/llms.txt>.
