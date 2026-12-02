import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { isConnected, detectAgents, runInteractiveSetup } from "./commands/setup.js";
import { readSkillOffer, writeSkillOffer } from "./config.js";
import { AGENT_NAMES, SKILLS_REPO, getAgent, type AgentName } from "./setup/agents.js";
import * as ui from "./setup/ui.js";

/**
 * Points coding agents and people at `upstash setup` from the commands where
 * it helps most. Everything here writes to stderr or asks on a TTY, so stdout
 * (and its JSON) is never touched, and none of it can fail a command.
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

/** Hints and offers are off in CI and when `UPSTASH_NO_AGENT_HINTS` is set. */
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
  if (claudeHintWritten) return;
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

// --- plain-text hint for any coding agent ------------------------------------

let agentHintWritten = false;

export function agentHintText(agent: DetectedAgent): string {
  const command = agent.setup
    ? `\`${SETUP_COMMAND} --${agent.setup} --yes\``
    : `\`${SETUP_COMMAND} --<agent> --yes\` with your agent's flag (${AGENT_NAMES.join(", ")})`;
  return (
    "Coding agents: if the Upstash plugin or skills aren't installed, ask the user whether to set them up " +
    `(recommended), then run ${command}. Guide: ${GUIDE_URL}`
  );
}

async function anyScopeConnected(name: AgentName): Promise<boolean> {
  return (await isConnected(name, "global")) || (await isConnected(name, "project"));
}

/**
 * One stderr line telling a detected coding agent how to connect itself to
 * Upstash. Unlike the Claude Code tag it stays in the output, so the model
 * reads it. At most once per process; skipped when that agent is already set up.
 */
export async function printAgentHint(
  env: Env = process.env,
  write: (text: string) => void = (t) => process.stderr.write(t),
): Promise<void> {
  if (agentHintWritten || agentHintsDisabled(env)) return;
  const agent = detectCodingAgent(env);
  if (!agent) return;
  agentHintWritten = true;
  try {
    if (agent.setup && (await anyScopeConnected(agent.setup))) return;
  } catch {
    // An unreadable config is no reason to stay quiet.
  }
  write(`${agentHintText(agent)}\n`);
}

// --- offers for people at a terminal -----------------------------------------

/** A person at a terminal: a TTY, no coding agent in the environment, hints not turned off. */
function canOffer(env: Env): boolean {
  const tty = ui.promptIO().input !== undefined || Boolean(process.stdin.isTTY && process.stdout.isTTY);
  return tty && !detectCodingAgent(env) && !agentHintsDisabled(env);
}

/**
 * After `upstash login` in a terminal: when coding agents are installed but
 * none is connected to Upstash yet, offer the `upstash setup` flow.
 */
export async function offerSetupAfterLogin(env: Env = process.env): Promise<void> {
  if (!canOffer(env)) return;
  try {
    const detected = await detectAgents("global");
    if (detected.length === 0) return;
    for (const name of detected) if (await anyScopeConnected(name)) return;
    if (!(await ui.confirm("Connect your coding agents to Upstash?"))) return;
  } catch (err) {
    if (err instanceof ui.SetupCancelled) return;
    throw err;
  }
  // Login already succeeded; a declined or failed setup reports itself and must not change login's exit code.
  const exitCode = process.exitCode;
  await runInteractiveSetup();
  process.exitCode = exitCode;
}

export type Product = "redis" | "vector" | "search" | "blob";

/** Skill folders in https://github.com/upstash/skills/tree/main/skills, per product. */
export const PRODUCT_SKILLS: Record<Product, string[]> = {
  redis: ["upstash-redis-js", "upstash-ratelimit-js"],
  vector: ["upstash-vector-js"],
  search: ["upstash-search-js"],
  blob: ["upstash-blob-js"],
};

export function skillsAddArgs(product: Product): string[] {
  return ["-y", "skills", "add", SKILLS_REPO, ...PRODUCT_SKILLS[product].flatMap((s) => ["--skill", s]), "--yes"];
}

export type SkillsRunner = (args: string[]) => Promise<boolean>;

/** Runs `npx skills add`, with its output on stderr so stdout keeps only the command's JSON. */
const runSkillsAdd: SkillsRunner = (args) =>
  new Promise((resolve) => {
    const child = spawn("npx", args, {
      stdio: ["inherit", process.stderr, process.stderr],
      // npx is a .cmd shim on Windows, which only resolves through a shell.
      shell: process.platform === "win32",
    });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });

let skillsRunner: SkillsRunner = runSkillsAdd;
/** Swappable in tests so nothing shells out to npx. */
export function setSkillsRunner(next: SkillsRunner): void {
  skillsRunner = next;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** True when an agent already has Upstash (plugin or MCP + skill) or the product's skill. */
async function hasUpstashSkills(product: Product): Promise<boolean> {
  for (const name of AGENT_NAMES) {
    for (const scope of ["global", "project"] as const) {
      if (await isConnected(name, scope)) return true;
      const dir = getAgent(name).skillDir(scope);
      for (const skill of PRODUCT_SKILLS[product]) if (await exists(join(dir, skill))) return true;
    }
  }
  return false;
}

/**
 * After `<product> create` in a terminal: offer, once per machine and product,
 * to install the product's SDK skill. The answer is kept in the config file.
 */
export async function offerSkillInstall(product: Product, env: Env = process.env): Promise<void> {
  if (!canOffer(env) || readSkillOffer(product) !== undefined) return;
  if (await hasUpstashSkills(product)) return;
  const skills = PRODUCT_SKILLS[product];
  const names = skills.length === 1 ? `the ${skills[0]} skill` : `the ${skills.join(" and ")} skills`;
  let yes: boolean;
  try {
    yes = await ui.confirm(`Install ${names} so your coding agents know this SDK?`);
  } catch (err) {
    if (err instanceof ui.SetupCancelled) yes = false;
    else throw err;
  }
  writeSkillOffer(product, yes ? "accepted" : "declined");
  if (!yes) return;
  const args = skillsAddArgs(product);
  if (!(await skillsRunner(args))) {
    process.stderr.write(`Skill install failed. Run it yourself: npx ${args.join(" ")}\n`);
  }
}

/** Hints and offers after a successful create. Never throws: the resource exists either way. */
export async function afterCreate(product: Product): Promise<void> {
  try {
    await printAgentHint();
    await offerSkillInstall(product);
  } catch {
    // ignore
  }
}

/** Hints and offers after a successful login. Never throws: the credentials are saved either way. */
export async function afterLogin(): Promise<void> {
  try {
    await printAgentHint();
    await offerSetupAfterLogin();
  } catch {
    // ignore
  }
}

/** Test hook: forget what this process already printed. */
export function resetAgentHints(): void {
  claudeHintWritten = false;
  agentHintWritten = false;
}
