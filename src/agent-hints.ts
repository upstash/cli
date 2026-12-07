import { access } from "node:fs/promises";
import { join } from "node:path";
import { isConnected, detectAgents } from "./commands/setup.js";
import { readHintShown, writeHintShown } from "./config.js";
import { AGENT_NAMES, SKILL_NAME, getAgent, type AgentName } from "./setup/agents.js";
import { dim } from "./setup/ui.js";

/**
 * Points coding agents and people at `upstash setup` after the commands they
 * already run. Every hint is one line on stderr: nothing prompts, nothing is
 * installed, stdout (and its JSON) is never touched, and none of it can fail a
 * command.
 */

export const GUIDE_URL = "https://upstash.com/get-started.md";
export const SETUP_COMMAND = "npx -y upstash@latest setup";

export interface DetectedAgent {
  /** Short name of the agent, e.g. "codex" or the value of `AGENT`. */
  id: string;
  /** The matching `upstash setup --<flag>`, when setup supports the agent. */
  setup?: AgentName;
}

type Env = Record<string, string | undefined>;

function isSet(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value !== "0" && value !== "false";
}

/**
 * The coding agent this process runs under, from the variables agents set in
 * the shells they spawn. `AGENT` / `AI_AGENT` are the generic conventions; their
 * value names the agent.
 */
export function detectCodingAgent(env: Env = process.env): DetectedAgent | undefined {
  if (isSet(env.CLAUDECODE) || isSet(env.CLAUDE_CODE_CHILD_SESSION)) return { id: "claude", setup: "claude" };
  if (isSet(env.CODEX_CI) || isSet(env.CODEX_SANDBOX) || isSet(env.CODEX_THREAD_ID)) return { id: "codex", setup: "codex" };
  if (isSet(env.CURSOR_AGENT)) return { id: "cursor", setup: "cursor" };
  if (isSet(env.GEMINI_CLI)) return { id: "gemini", setup: "gemini" };
  if (isSet(env.OPENCODE)) return { id: "opencode", setup: "opencode" };
  if (isSet(env.CLINE_ACTIVE)) return { id: "cline" };
  for (const key of ["AGENT", "AI_AGENT"] as const) {
    const value = env[key];
    if (!isSet(value)) continue;
    const id = value!.trim().toLowerCase();
    const setup = (AGENT_NAMES as string[]).includes(id) ? (id as AgentName) : undefined;
    return setup ? { id, setup } : { id };
  }
  return undefined;
}

/** Hints are off in CI and when `UPSTASH_NO_AGENT_HINTS` is set. */
export function agentHintsDisabled(env: Env = process.env): boolean {
  return isSet(env.CI) || isSet(env.UPSTASH_NO_AGENT_HINTS);
}

// --- Claude Code plugin hint -------------------------------------------------

export const CLAUDE_CODE_HINT = '<claude-code-hint v="1" type="plugin" value="upstash@claude-plugins-official" />';

/** Commands that do not get the hint: setup installs the plugin itself, telemetry is housekeeping. */
const NO_CLAUDE_HINT = new Set(["setup", "telemetry"]);

let claudeHintWritten = false;

/**
 * Claude Code reads this tag from a CLI's output, strips it before the model
 * sees it, and may offer to install the named plugin. See
 * https://code.claude.com/docs/en/plugins/cli-hints. It has an effect only
 * once the plugin is listed in Claude Code's official marketplace
 * (`claude-plugins-official`); until then Claude Code drops it silently.
 */
export function emitClaudeCodeHint(
  command: string | undefined,
  env: Env = process.env,
  write: (text: string) => void = (t) => process.stderr.write(t),
): void {
  if (claudeHintWritten || agentHintsDisabled(env)) return;
  if (!isSet(env.CLAUDECODE) && !isSet(env.CLAUDE_CODE_CHILD_SESSION)) return;
  if (command && NO_CLAUDE_HINT.has(command)) return;
  claudeHintWritten = true;
  write(`${CLAUDE_CODE_HINT}\n`);
}

/** Global options that take a value; their value is not a command name. */
const VALUE_OPTIONS = new Set(["--env-path", "--email", "--api-key"]);

/** The top-level command in argv (`redis` in `--email x redis list`), if any. */
export function topLevelCommand(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (VALUE_OPTIONS.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return undefined;
}

/** `upstash`, `upstash --help` or `upstash help`, not a subcommand's help. */
export function isRootHelp(args: string[], interactive: boolean): boolean {
  const command = topLevelCommand(args);
  if (command === "help") return topLevelCommand(args.slice(args.indexOf("help") + 1)) === undefined;
  if (command !== undefined) return false;
  return args.includes("--help") || args.includes("-h") || (args.length === 0 && !interactive);
}

// --- which skills a command is about -----------------------------------------

/** Skill folders in https://github.com/upstash/skills/tree/main/skills, per top-level command. */
export const PRODUCT_SKILLS: Record<string, string[]> = {
  redis: ["upstash-redis-js", "upstash-ratelimit-js"],
  vector: ["upstash-vector-js"],
  search: ["upstash-search-js"],
  qstash: ["upstash-qstash-js", "upstash-workflow-js"],
  blob: ["upstash-blob-js"],
};

/** Commands that get no hint after them: setup is the thing hinted at, telemetry is housekeeping. */
const NO_HINT_AFTER = new Set(["setup", "telemetry", "help"]);

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** The agent already has Upstash: the plugin or MCP entry, the `upstash` skill, or a product skill. */
async function agentHasUpstash(name: AgentName): Promise<boolean> {
  const skills = [SKILL_NAME, ...Object.values(PRODUCT_SKILLS).flat()];
  for (const scope of ["global", "project"] as const) {
    if (await isConnected(name, scope)) return true;
    const dir = getAgent(name).skillDir(scope);
    for (const skill of skills) if (await exists(join(dir, skill))) return true;
  }
  return false;
}

// --- hint for coding agents ----------------------------------------------------

/** An agent sees the line at most once per this window, per machine. */
export const AGENT_HINT_INTERVAL_MS = 3 * 24 * 60 * 60 * 1000;

let agentHintWritten = false;

/**
 * A plain statement of what `setup` does and how to run it. It deliberately
 * gives the agent no instructions ("ask the user", "run this"): agents rightly
 * treat imperative text in tool output as a prompt-injection risk.
 */
export function agentHintText(agent: DetectedAgent, command?: string): string {
  const run = agent.setup
    ? `\`${SETUP_COMMAND} --${agent.setup} --yes\``
    : `\`${SETUP_COMMAND} --<agent> --yes\` (agents: ${AGENT_NAMES.join(", ")})`;
  const skills = command ? PRODUCT_SKILLS[command] : undefined;
  const which = skills ? ` (including ${skills.join(" and ")})` : "";
  return `Upstash for coding agents: ${run} adds the Upstash skills${which} and the Upstash MCP server. Guide: ${GUIDE_URL}`;
}

interface HintOptions {
  env?: Env;
  write?: (text: string) => void;
  now?: Date;
  /** Root help always gets the line; after other commands it is rate-limited. */
  rateLimited?: boolean;
}

/**
 * One stderr line telling a detected coding agent how to connect itself to
 * Upstash. Unlike the Claude Code tag it stays in the output, so the model
 * reads it. Skipped when that agent already has Upstash.
 */
export async function printAgentHint(command?: string, opts: HintOptions = {}): Promise<boolean> {
  const { env = process.env, write = (t) => process.stderr.write(t), now = new Date(), rateLimited = false } = opts;
  if (agentHintWritten || agentHintsDisabled(env)) return false;
  const agent = detectCodingAgent(env);
  if (!agent) return false;
  const key = `agent:${agent.id}`;
  if (rateLimited) {
    const last = readHintShown(key);
    if (last && now.getTime() - last.getTime() < AGENT_HINT_INTERVAL_MS) return false;
  }
  agentHintWritten = true;
  try {
    if (agent.setup && (await agentHasUpstash(agent.setup))) return false;
  } catch {
    // An unreadable config is no reason to stay quiet.
  }
  write(`${agentHintText(agent, command)}\n`);
  if (rateLimited) writeHintShown(key, now);
  return true;
}

// --- tip for people at a terminal ----------------------------------------------

export const TERMINAL_TIP = "Tip: give your coding agents the Upstash skills and MCP server with `upstash setup`";

/**
 * Once per machine, after a command run by a person at a terminal who has a
 * coding agent installed that does not have Upstash yet.
 */
export async function printTerminalTip(opts: HintOptions & { tty?: boolean } = {}): Promise<boolean> {
  const {
    env = process.env,
    write = (t) => process.stderr.write(t),
    now = new Date(),
    tty = Boolean(process.stdin.isTTY && process.stderr.isTTY),
  } = opts;
  if (!tty || detectCodingAgent(env) || agentHintsDisabled(env)) return false;
  if (readHintShown("terminal")) return false;
  const installed = await detectAgents("global");
  if (installed.length === 0) return false;
  for (const name of installed) if (await agentHasUpstash(name)) return false;
  write(`${dim(TERMINAL_TIP)}\n`);
  writeHintShown("terminal", now);
  return true;
}

// --- after every command ---------------------------------------------------------

/**
 * Runs after a command's action succeeded (Commander's postAction hook).
 * `command` is the top-level command name. Never throws.
 */
export async function afterCommand(command: string | undefined, opts: HintOptions = {}): Promise<void> {
  if (!command || NO_HINT_AFTER.has(command)) return;
  if (process.exitCode !== undefined && process.exitCode !== 0) return;
  try {
    if (!(await printAgentHint(command, { ...opts, rateLimited: true }))) await printTerminalTip(opts);
  } catch {
    // A hint must never fail the command it follows.
  }
}

/** Test hook: forget what this process already printed. */
export function resetAgentHints(): void {
  claudeHintWritten = false;
  agentHintWritten = false;
}
