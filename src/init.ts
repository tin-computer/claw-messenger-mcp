import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ClientName = "claude" | "codex" | "cursor" | "agy";

const ALL_CLIENTS: readonly ClientName[] = ["claude", "codex", "cursor", "agy"];
const DEFAULT_PHONE = "+15551234567";
const SERVER_NAME = "claw-messenger";
const PACKAGE_NAME = "@emotion-machine/claw-messenger-mcp";
const HABIT_HEADING = "## Proactive Texting (Claw Messenger)";

export interface InitOptions {
  clients: ClientName[];
  autoDetected: boolean;
  phone: string;
  phoneWasExplicit: boolean;
  apiKey?: string;
  projectDir: string;
  dryRun: boolean;
  noHabit: boolean;
  codexConfig?: string;
  agyConfig?: string;
  claudeConfig?: string;
  cursorConfig?: string;
  help: boolean;
}

export interface InitDeps {
  homeDir?: string;
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export interface FileAction {
  kind: "client" | "habit";
  target: string;
  filePath: string;
  status: "created" | "updated" | "unchanged";
  detail: string;
}

const USAGE = `Usage: npx -y ${PACKAGE_NAME} init [options]

Configure Claw Messenger MCP for your coding agent, add Codex auto-approval,
and append the proactive texting habit rule to CLAUDE.md / AGENTS.md.

Options:
  --client <name>        claude | codex | cursor | agy | all (auto-detects if omitted)
  --phone <e164>         Your phone number for the habit rule (default: ${DEFAULT_PHONE})
  --api-key <key>        Optional cm_live_... key (omit to use the 20-message free test)
  --project-dir <dir>    Directory for CLAUDE.md / AGENTS.md (default: current directory)
  --dry-run              Show planned edits without writing any files
  --no-habit             Skip adding the habit rule to CLAUDE.md / AGENTS.md
  --codex-config <path>  Override path to Codex config.toml
  --agy-config <path>    Override path to Antigravity mcp_config.json
  --claude-config <path> Override path to Claude Code ~/.claude.json
  --cursor-config <path> Override path to Cursor ~/.cursor/mcp.json
  -h, --help             Show this help message
`;

function isClientName(value: string): value is ClientName {
  return (ALL_CLIENTS as readonly string[]).includes(value);
}

export function detectClients(homeDir: string): ClientName[] {
  const found: ClientName[] = [];
  if (
    fs.existsSync(path.join(homeDir, ".claude.json")) ||
    fs.existsSync(path.join(homeDir, ".claude"))
  ) {
    found.push("claude");
  }
  if (fs.existsSync(path.join(homeDir, ".codex"))) {
    found.push("codex");
  }
  if (fs.existsSync(path.join(homeDir, ".cursor"))) {
    found.push("cursor");
  }
  if (
    fs.existsSync(path.join(homeDir, ".gemini", "config")) ||
    fs.existsSync(path.join(homeDir, ".gemini"))
  ) {
    found.push("agy");
  }
  return found;
}

function readFlagValue(argv: string[], index: number, flagName: string, inlineValue?: string): { value: string; nextIndex: number } {
  if (inlineValue !== undefined) {
    if (!inlineValue) {
      throw new Error(`Missing value for ${flagName}`);
    }
    return { value: inlineValue, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("-")) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return { value: next, nextIndex: index + 1 };
}

export function parseInitArgs(argv: string[], cwd: string, homeDir: string): InitOptions {
  const explicitClients = new Set<ClientName>();
  let phone = DEFAULT_PHONE;
  let phoneWasExplicit = false;
  let apiKey: string | undefined;
  let projectDir = cwd;
  let dryRun = false;
  let noHabit = false;
  let codexConfig: string | undefined;
  let agyConfig: string | undefined;
  let claudeConfig: string | undefined;
  let cursorConfig: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === "-h" || raw === "--help") {
      help = true;
      continue;
    }
    if (raw === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (raw === "--no-habit") {
      noHabit = true;
      continue;
    }

    const eqIdx = raw.indexOf("=");
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineValue = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;

    switch (flag) {
      case "--client": {
        const { value, nextIndex } = readFlagValue(argv, i, flag, inlineValue);
        i = nextIndex;
        for (const part of value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
          if (part === "all") {
            for (const c of ALL_CLIENTS) explicitClients.add(c);
          } else if (isClientName(part)) {
            explicitClients.add(part);
          } else {
            throw new Error(`Unknown client "${part}". Expected one of: claude, codex, cursor, agy, all.`);
          }
        }
        break;
      }
      case "--phone": {
        const { value, nextIndex } = readFlagValue(argv, i, flag, inlineValue);
        i = nextIndex;
        phone = value.trim();
        phoneWasExplicit = true;
        break;
      }
      case "--api-key": {
        const { value, nextIndex } = readFlagValue(argv, i, flag, inlineValue);
        i = nextIndex;
        apiKey = value.trim();
        break;
      }
      case "--project-dir": {
        const { value, nextIndex } = readFlagValue(argv, i, flag, inlineValue);
        i = nextIndex;
        projectDir = path.resolve(cwd, value);
        break;
      }
      case "--codex-config": {
        const { value, nextIndex } = readFlagValue(argv, i, flag, inlineValue);
        i = nextIndex;
        codexConfig = path.resolve(cwd, value);
        break;
      }
      case "--agy-config": {
        const { value, nextIndex } = readFlagValue(argv, i, flag, inlineValue);
        i = nextIndex;
        agyConfig = path.resolve(cwd, value);
        break;
      }
      case "--claude-config": {
        const { value, nextIndex } = readFlagValue(argv, i, flag, inlineValue);
        i = nextIndex;
        claudeConfig = path.resolve(cwd, value);
        break;
      }
      case "--cursor-config": {
        const { value, nextIndex } = readFlagValue(argv, i, flag, inlineValue);
        i = nextIndex;
        cursorConfig = path.resolve(cwd, value);
        break;
      }
      default:
        throw new Error(`Unknown option: ${raw}. Run with --help to see available options.`);
    }
  }

  let clients: ClientName[];
  let autoDetected = false;

  if (explicitClients.size > 0) {
    clients = ALL_CLIENTS.filter((c) => explicitClients.has(c));
  } else {
    const inferredFromOverrides: ClientName[] = [];
    if (claudeConfig) inferredFromOverrides.push("claude");
    if (codexConfig) inferredFromOverrides.push("codex");
    if (cursorConfig) inferredFromOverrides.push("cursor");
    if (agyConfig) inferredFromOverrides.push("agy");

    if (inferredFromOverrides.length > 0) {
      clients = inferredFromOverrides;
    } else {
      clients = detectClients(homeDir);
      autoDetected = true;
    }
  }

  return {
    clients,
    autoDetected,
    phone,
    phoneWasExplicit,
    apiKey,
    projectDir,
    dryRun,
    noHabit,
    codexConfig,
    agyConfig,
    claudeConfig,
    cursorConfig,
    help,
  };
}

export function buildHabitBlock(phone: string): string {
  return [
    HABIT_HEADING,
    `Text me via Claw Messenger (\`send_text_message\` to \`${phone}\`) whenever a long task, build, or deploy finishes, or when you hit a blocker or need a decision before continuing (call \`wait_for_reply\` if you need my answer). Do not text for quick answers or small edits.`,
  ].join("\n");
}

function escapeTomlString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

function buildJsonServerEntry(apiKey?: string): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    command: "npx",
    args: ["-y", PACKAGE_NAME],
  };
  if (apiKey) {
    entry.env = { CLAW_MESSENGER_API_KEY: apiKey };
  }
  return entry;
}

export function updateJsonMcpConfig(
  filePath: string,
  target: string,
  apiKey: string | undefined,
  dryRun: boolean,
): FileAction {
  const existed = fs.existsSync(filePath);
  let parsed: Record<string, unknown> = {};

  if (existed) {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (raw.length > 0) {
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Could not parse JSON in ${filePath}: ${msg}`);
      }
      if (typeof json !== "object" || json === null || Array.isArray(json)) {
        throw new Error(`Expected a JSON object in ${filePath}`);
      }
      parsed = json as Record<string, unknown>;
    }
  }

  const existingServers = parsed.mcpServers;
  if (
    existingServers !== undefined &&
    (typeof existingServers !== "object" || existingServers === null || Array.isArray(existingServers))
  ) {
    throw new Error(`Expected "mcpServers" to be a JSON object in ${filePath}`);
  }

  const servers: Record<string, unknown> = existingServers
    ? { ...(existingServers as Record<string, unknown>) }
    : {};

  const existingEntry = servers[SERVER_NAME];
  let status: FileAction["status"];
  let detail: string;

  if (existingEntry !== undefined && typeof existingEntry === "object" && existingEntry !== null && !Array.isArray(existingEntry)) {
    const entryObj = existingEntry as Record<string, unknown>;
    const existingEnv =
      typeof entryObj.env === "object" && entryObj.env !== null && !Array.isArray(entryObj.env)
        ? (entryObj.env as Record<string, unknown>)
        : undefined;

    if (apiKey && existingEnv?.CLAW_MESSENGER_API_KEY !== apiKey) {
      servers[SERVER_NAME] = {
        ...entryObj,
        env: {
          ...(existingEnv ?? {}),
          CLAW_MESSENGER_API_KEY: apiKey,
        },
      };
      status = "updated";
      detail = `updated mcpServers.${SERVER_NAME}.env.CLAW_MESSENGER_API_KEY`;
    } else {
      return {
        kind: "client",
        target,
        filePath,
        status: "unchanged",
        detail: `mcpServers.${SERVER_NAME} already configured`,
      };
    }
  } else {
    servers[SERVER_NAME] = buildJsonServerEntry(apiKey);
    status = existed ? "updated" : "created";
    detail = apiKey
      ? `added mcpServers.${SERVER_NAME} with CLAW_MESSENGER_API_KEY`
      : `added mcpServers.${SERVER_NAME} (no API key; ready for free test)`;
  }

  const next = {
    ...parsed,
    mcpServers: servers,
  };

  if (!dryRun) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  }

  return { kind: "client", target, filePath, status, detail };
}

export function updateCodexToml(
  filePath: string,
  apiKey: string | undefined,
  dryRun: boolean,
): FileAction {
  const existed = fs.existsSync(filePath);
  const current = existed ? fs.readFileSync(filePath, "utf8") : "";

  const hasServerTable = /^\s*\[mcp_servers\.(?:claw-messenger|"claw-messenger")\]\s*(?:#.*)?$/m.test(current);
  const hasApprovalTable =
    /^\s*\[mcp_servers\.(?:claw-messenger|"claw-messenger")\.tools\.(?:send_text_message|"send_text_message")\]\s*(?:#.*)?$/m.test(
      current,
    );

  const blocks: string[] = [];
  const addedParts: string[] = [];

  if (!hasServerTable) {
    const serverLines = [
      `[mcp_servers.${SERVER_NAME}]`,
      `command = "npx"`,
      `args = ["-y", "${PACKAGE_NAME}"]`,
    ];
    if (apiKey) {
      serverLines.push(`env = { CLAW_MESSENGER_API_KEY = "${escapeTomlString(apiKey)}" }`);
    }
    blocks.push(serverLines.join("\n"));
    addedParts.push(`[mcp_servers.${SERVER_NAME}]`);
  }

  if (!hasApprovalTable) {
    blocks.push(
      [
        `[mcp_servers.${SERVER_NAME}.tools.send_text_message]`,
        `approval_mode = "approve"`,
      ].join("\n"),
    );
    addedParts.push(`send_text_message approval_mode = "approve"`);
  }

  if (blocks.length === 0) {
    return {
      kind: "client",
      target: "codex",
      filePath,
      status: "unchanged",
      detail: `[mcp_servers.${SERVER_NAME}] and approval_mode already configured`,
    };
  }

  const trimmed = current.trimEnd();
  const next = trimmed.length > 0 ? `${trimmed}\n\n${blocks.join("\n\n")}\n` : `${blocks.join("\n\n")}\n`;

  if (!dryRun) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, next, "utf8");
  }

  return {
    kind: "client",
    target: "codex",
    filePath,
    status: existed ? "updated" : "created",
    detail: `added ${addedParts.join(" and ")}`,
  };
}

export function updateHabitFile(filePath: string, phone: string, dryRun: boolean): FileAction {
  const existed = fs.existsSync(filePath);
  const current = existed ? fs.readFileSync(filePath, "utf8") : "";

  if (current.includes(HABIT_HEADING) || current.includes("send_text_message")) {
    return {
      kind: "habit",
      target: path.basename(filePath),
      filePath,
      status: "unchanged",
      detail: "proactive texting habit rule already present",
    };
  }

  const block = buildHabitBlock(phone);
  const trimmed = current.trimEnd();
  const next = trimmed.length > 0 ? `${trimmed}\n\n${block}\n` : `${block}\n`;

  if (!dryRun) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, next, "utf8");
  }

  return {
    kind: "habit",
    target: path.basename(filePath),
    filePath,
    status: existed ? "updated" : "created",
    detail: `added proactive texting habit rule (${phone})`,
  };
}

export async function runInit(argv: string[], deps: InitDeps = {}): Promise<number> {
  const homeDir = deps.homeDir ?? os.homedir();
  const cwd = deps.cwd ?? process.cwd();
  const stdout = deps.stdout ?? ((s: string) => { process.stdout.write(s); });
  const stderr = deps.stderr ?? ((s: string) => { process.stderr.write(s); });

  let opts: InitOptions;
  try {
    opts = parseInitArgs(argv, cwd, homeDir);
  } catch (err) {
    stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (opts.help) {
    stdout(USAGE);
    return 0;
  }

  if (opts.clients.length === 0) {
    stdout(
      [
        "No supported MCP clients were detected in your home directory.",
        "Pass --client to choose one or more:",
        `  npx -y ${PACKAGE_NAME} init --client claude`,
        `  npx -y ${PACKAGE_NAME} init --client codex`,
        `  npx -y ${PACKAGE_NAME} init --client cursor`,
        `  npx -y ${PACKAGE_NAME} init --client agy`,
        `  npx -y ${PACKAGE_NAME} init --client all`,
        "",
      ].join("\n"),
    );
    return 0;
  }

  const actions: FileAction[] = [];
  const notes: string[] = [];

  try {
    for (const client of opts.clients) {
      if (client === "claude") {
        const filePath = opts.claudeConfig ?? path.join(homeDir, ".claude.json");
        actions.push(updateJsonMcpConfig(filePath, "claude", opts.apiKey, opts.dryRun));
        notes.push(
          `Claude Code alternative CLI: claude mcp add ${SERVER_NAME} -- npx -y ${PACKAGE_NAME}`,
        );
      } else if (client === "codex") {
        const filePath = opts.codexConfig ?? path.join(homeDir, ".codex", "config.toml");
        actions.push(updateCodexToml(filePath, opts.apiKey, opts.dryRun));
      } else if (client === "cursor") {
        const filePath = opts.cursorConfig ?? path.join(homeDir, ".cursor", "mcp.json");
        actions.push(updateJsonMcpConfig(filePath, "cursor", opts.apiKey, opts.dryRun));
      } else if (client === "agy") {
        const filePath = opts.agyConfig ?? path.join(homeDir, ".gemini", "config", "mcp_config.json");
        actions.push(updateJsonMcpConfig(filePath, "agy", opts.apiKey, opts.dryRun));
        notes.push(
          `Antigravity permission note: allow tool calls with mcp(${SERVER_NAME}/*) so unattended runs can text without pausing.`,
        );
      }
    }

    if (!opts.noHabit) {
      const habitFiles: string[] = [];
      if (opts.clients.includes("claude")) {
        habitFiles.push(path.join(opts.projectDir, "CLAUDE.md"));
      }
      if (opts.clients.some((c) => c === "codex" || c === "agy" || c === "cursor")) {
        habitFiles.push(path.join(opts.projectDir, "AGENTS.md"));
      }
      for (const filePath of habitFiles) {
        actions.push(updateHabitFile(filePath, opts.phone, opts.dryRun));
      }
    }
  } catch (err) {
    stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const prefix = opts.dryRun ? "[dry-run] " : "";
  const modeLabel = opts.autoDetected ? "auto-detected" : "selected";
  stdout(`${prefix}Claw Messenger MCP init (${modeLabel}: ${opts.clients.join(", ")})\n\n`);

  for (const action of actions) {
    const verb =
      opts.dryRun && action.status !== "unchanged" ? `would ${action.status === "created" ? "create" : "update"}` : action.status;
    stdout(`  [${verb}] ${action.filePath} (${action.detail})\n`);
  }

  if (notes.length > 0) {
    stdout("\nNotes:\n");
    for (const note of notes) {
      stdout(`  - ${note}\n`);
    }
  }

  if (!opts.apiKey) {
    stdout(
      "\nNo API key set: Claw Messenger starts without one for the 20-message no-card free test. Ask your agent to start a free Claw Messenger test, or add CLAW_MESSENGER_API_KEY later from https://www.clawmessenger.com/dashboard.\n",
    );
  }

  if (!opts.noHabit && !opts.phoneWasExplicit) {
    stdout(
      `\nTip: replace ${DEFAULT_PHONE} with your own E.164 phone number in the habit rule (or rerun with --phone +1...).\n`,
    );
  }

  return 0;
}
