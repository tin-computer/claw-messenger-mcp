import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const BIN_PATH = path.resolve(import.meta.dirname, "..", "dist", "index.js");

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claw-mcp-init-test-"));
  const homeDir = path.join(root, "home");
  const projectDir = path.join(root, "project");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  return {
    root,
    homeDir,
    projectDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

async function runCli(args, { homeDir, cwd }) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [BIN_PATH, "init", ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: homeDir,
        USERPROFILE: homeDir,
      },
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

test("init --client all configures claude, codex, cursor, agy, and habit files without an API key", async () => {
  const sb = makeSandbox();
  try {
    const res = await runCli(
      ["--client", "all", "--phone", "+15550001111", "--project-dir", sb.projectDir],
      { homeDir: sb.homeDir, cwd: sb.projectDir },
    );
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /mcp\(claw-messenger\/\*\)/);
    assert.match(res.stdout, /20-message no-card free test/);

    const claudeJson = JSON.parse(fs.readFileSync(path.join(sb.homeDir, ".claude.json"), "utf8"));
    assert.deepEqual(claudeJson.mcpServers["claw-messenger"], {
      command: "npx",
      args: ["-y", "@emotion-machine/claw-messenger-mcp"],
    });

    const cursorJson = JSON.parse(fs.readFileSync(path.join(sb.homeDir, ".cursor", "mcp.json"), "utf8"));
    assert.deepEqual(cursorJson.mcpServers["claw-messenger"], {
      command: "npx",
      args: ["-y", "@emotion-machine/claw-messenger-mcp"],
    });

    const agyJson = JSON.parse(
      fs.readFileSync(path.join(sb.homeDir, ".gemini", "config", "mcp_config.json"), "utf8"),
    );
    assert.deepEqual(agyJson.mcpServers["claw-messenger"], {
      command: "npx",
      args: ["-y", "@emotion-machine/claw-messenger-mcp"],
    });

    const codexToml = fs.readFileSync(path.join(sb.homeDir, ".codex", "config.toml"), "utf8");
    assert.match(codexToml, /\[mcp_servers\.claw-messenger\]/);
    assert.match(codexToml, /command = "npx"/);
    assert.match(codexToml, /args = \["-y", "@emotion-machine\/claw-messenger-mcp"\]/);
    assert.match(codexToml, /\[mcp_servers\.claw-messenger\.tools\.send_text_message\]/);
    assert.match(codexToml, /approval_mode = "approve"/);
    assert.doesNotMatch(codexToml, /CLAW_MESSENGER_API_KEY/);

    const claudeMd = fs.readFileSync(path.join(sb.projectDir, "CLAUDE.md"), "utf8");
    const agentsMd = fs.readFileSync(path.join(sb.projectDir, "AGENTS.md"), "utf8");
    assert.match(claudeMd, /## Proactive Texting \(Claw Messenger\)/);
    assert.match(claudeMd, /\+15550001111/);
    assert.match(agentsMd, /## Proactive Texting \(Claw Messenger\)/);
    assert.match(agentsMd, /\+15550001111/);

    // Second run is strictly idempotent.
    const second = await runCli(
      ["--client", "all", "--phone", "+15550001111", "--project-dir", sb.projectDir],
      { homeDir: sb.homeDir, cwd: sb.projectDir },
    );
    assert.equal(second.code, 0, second.stderr);
    assert.doesNotMatch(second.stdout, /\[(created|updated)\]/);
    assert.equal(fs.readFileSync(path.join(sb.homeDir, ".codex", "config.toml"), "utf8"), codexToml);
    assert.equal(fs.readFileSync(path.join(sb.projectDir, "CLAUDE.md"), "utf8"), claudeMd);
    assert.equal(fs.readFileSync(path.join(sb.projectDir, "AGENTS.md"), "utf8"), agentsMd);
  } finally {
    sb.cleanup();
  }
});

test("init preserves existing JSON, TOML, and markdown entries and adds missing Codex approval block", async () => {
  const sb = makeSandbox();
  try {
    fs.writeFileSync(
      path.join(sb.homeDir, ".claude.json"),
      JSON.stringify(
        {
          numStartups: 42,
          mcpServers: {
            existing: { command: "node", args: ["server.js"] },
          },
        },
        null,
        2,
      ),
    );
    fs.mkdirSync(path.join(sb.homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(sb.homeDir, ".codex", "config.toml"),
      [
        'model = "gpt-5"',
        "",
        "[mcp_servers.claw-messenger]",
        'command = "npx"',
        'args = ["-y", "@emotion-machine/claw-messenger-mcp"]',
        "",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(sb.projectDir, "CLAUDE.md"), "# My Project\n\nExisting rules.\n");

    const res = await runCli(
      ["--client", "claude,codex", "--project-dir", sb.projectDir],
      { homeDir: sb.homeDir, cwd: sb.projectDir },
    );
    assert.equal(res.code, 0, res.stderr);

    const claudeJson = JSON.parse(fs.readFileSync(path.join(sb.homeDir, ".claude.json"), "utf8"));
    assert.equal(claudeJson.numStartups, 42);
    assert.deepEqual(claudeJson.mcpServers.existing, { command: "node", args: ["server.js"] });
    assert.ok(claudeJson.mcpServers["claw-messenger"]);

    const codexToml = fs.readFileSync(path.join(sb.homeDir, ".codex", "config.toml"), "utf8");
    assert.match(codexToml, /model = "gpt-5"/);
    assert.equal((codexToml.match(/\[mcp_servers\.claw-messenger\]/g) ?? []).length, 1);
    assert.equal(
      (codexToml.match(/\[mcp_servers\.claw-messenger\.tools\.send_text_message\]/g) ?? []).length,
      1,
    );
    assert.match(codexToml, /approval_mode = "approve"/);

    const claudeMd = fs.readFileSync(path.join(sb.projectDir, "CLAUDE.md"), "utf8");
    assert.match(claudeMd, /# My Project/);
    assert.match(claudeMd, /Existing rules\./);
    assert.match(claudeMd, /\+15551234567/);
  } finally {
    sb.cleanup();
  }
});

test("init writes --api-key into JSON and TOML configs and can update an existing JSON key", async () => {
  const sb = makeSandbox();
  try {
    const res = await runCli(
      ["--client", "codex,agy", "--api-key", "cm_live_abc123", "--no-habit"],
      { homeDir: sb.homeDir, cwd: sb.projectDir },
    );
    assert.equal(res.code, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /No API key set/);

    const codexToml = fs.readFileSync(path.join(sb.homeDir, ".codex", "config.toml"), "utf8");
    assert.match(codexToml, /env = \{ CLAW_MESSENGER_API_KEY = "cm_live_abc123" \}/);

    const agyPath = path.join(sb.homeDir, ".gemini", "config", "mcp_config.json");
    const agyJson = JSON.parse(fs.readFileSync(agyPath, "utf8"));
    assert.equal(agyJson.mcpServers["claw-messenger"].env.CLAW_MESSENGER_API_KEY, "cm_live_abc123");

    // Updating with a new key updates JSON cleanly.
    const updateRes = await runCli(
      ["--client", "agy", "--api-key", "cm_live_new999", "--no-habit"],
      { homeDir: sb.homeDir, cwd: sb.projectDir },
    );
    assert.equal(updateRes.code, 0, updateRes.stderr);
    const agyJsonAfter = JSON.parse(fs.readFileSync(agyPath, "utf8"));
    assert.equal(agyJsonAfter.mcpServers["claw-messenger"].env.CLAW_MESSENGER_API_KEY, "cm_live_new999");

    // --no-habit did not create habit files.
    assert.equal(fs.existsSync(path.join(sb.projectDir, "AGENTS.md")), false);
    assert.equal(fs.existsSync(path.join(sb.projectDir, "CLAUDE.md")), false);
  } finally {
    sb.cleanup();
  }
});

test("init --dry-run prints planned edits without writing any files", async () => {
  const sb = makeSandbox();
  try {
    const res = await runCli(
      ["--client", "all", "--dry-run", "--project-dir", sb.projectDir],
      { homeDir: sb.homeDir, cwd: sb.projectDir },
    );
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /\[dry-run\]/);
    assert.match(res.stdout, /\[would create\]/);

    assert.equal(fs.existsSync(path.join(sb.homeDir, ".claude.json")), false);
    assert.equal(fs.existsSync(path.join(sb.homeDir, ".codex", "config.toml")), false);
    assert.equal(fs.existsSync(path.join(sb.homeDir, ".cursor", "mcp.json")), false);
    assert.equal(fs.existsSync(path.join(sb.homeDir, ".gemini", "config", "mcp_config.json")), false);
    assert.equal(fs.existsSync(path.join(sb.projectDir, "CLAUDE.md")), false);
    assert.equal(fs.existsSync(path.join(sb.projectDir, "AGENTS.md")), false);
  } finally {
    sb.cleanup();
  }
});

test("init auto-detects installed clients and handles empty home cleanly", async () => {
  const sb = makeSandbox();
  try {
    // Empty home: no clients detected, nothing written.
    const emptyRes = await runCli([], { homeDir: sb.homeDir, cwd: sb.projectDir });
    assert.equal(emptyRes.code, 0, emptyRes.stderr);
    assert.match(emptyRes.stdout, /No supported MCP clients were detected/);
    assert.equal(fs.existsSync(path.join(sb.projectDir, "AGENTS.md")), false);

    // Create .codex and .gemini/config only.
    fs.mkdirSync(path.join(sb.homeDir, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(sb.homeDir, ".gemini", "config"), { recursive: true });

    const detectedRes = await runCli([], { homeDir: sb.homeDir, cwd: sb.projectDir });
    assert.equal(detectedRes.code, 0, detectedRes.stderr);
    assert.match(detectedRes.stdout, /auto-detected: codex, agy/);

    assert.equal(fs.existsSync(path.join(sb.homeDir, ".codex", "config.toml")), true);
    assert.equal(fs.existsSync(path.join(sb.homeDir, ".gemini", "config", "mcp_config.json")), true);
    assert.equal(fs.existsSync(path.join(sb.homeDir, ".claude.json")), false);
    assert.equal(fs.existsSync(path.join(sb.homeDir, ".cursor", "mcp.json")), false);
    assert.equal(fs.existsSync(path.join(sb.projectDir, "AGENTS.md")), true);
    assert.equal(fs.existsSync(path.join(sb.projectDir, "CLAUDE.md")), false);
  } finally {
    sb.cleanup();
  }
});

test("init respects --codex-config and --agy-config overrides", async () => {
  const sb = makeSandbox();
  try {
    const customCodex = path.join(sb.root, "custom", "codex.toml");
    const customAgy = path.join(sb.root, "custom", "agy-mcp.json");

    const res = await runCli(
      ["--codex-config", customCodex, "--agy-config", customAgy, "--no-habit"],
      { homeDir: sb.homeDir, cwd: sb.projectDir },
    );
    assert.equal(res.code, 0, res.stderr);
    assert.equal(fs.existsSync(customCodex), true);
    assert.equal(fs.existsSync(customAgy), true);
    assert.equal(fs.existsSync(path.join(sb.homeDir, ".codex", "config.toml")), false);
    assert.equal(fs.existsSync(path.join(sb.homeDir, ".gemini", "config", "mcp_config.json")), false);
  } finally {
    sb.cleanup();
  }
});

test("init validates flags, prints --help, and refuses to overwrite invalid JSON", async () => {
  const sb = makeSandbox();
  try {
    const helpRes = await runCli(["--help"], { homeDir: sb.homeDir, cwd: sb.projectDir });
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /Usage: npx -y @emotion-machine\/claw-messenger-mcp init/);

    const badClient = await runCli(["--client", "vscode"], { homeDir: sb.homeDir, cwd: sb.projectDir });
    assert.equal(badClient.code, 1);
    assert.match(badClient.stderr, /Unknown client "vscode"/);

    const badFlag = await runCli(["--nope"], { homeDir: sb.homeDir, cwd: sb.projectDir });
    assert.equal(badFlag.code, 1);
    assert.match(badFlag.stderr, /Unknown option: --nope/);

    const brokenPath = path.join(sb.homeDir, ".claude.json");
    fs.writeFileSync(brokenPath, "{ not valid json");
    const brokenRes = await runCli(["--client", "claude", "--no-habit"], {
      homeDir: sb.homeDir,
      cwd: sb.projectDir,
    });
    assert.equal(brokenRes.code, 1);
    assert.match(brokenRes.stderr, /Could not parse JSON/);
    assert.equal(fs.readFileSync(brokenPath, "utf8"), "{ not valid json");
  } finally {
    sb.cleanup();
  }
});
