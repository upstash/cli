import { access, cp, lstat, mkdir, rm, symlink } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { Option, type Command } from "commander";
import { detectAgents } from "./commands/setup.js";
import { getAgent, type AgentName } from "./setup/agents.js";
import { isPluginInstalled } from "./setup/plugins.js";
import { fetchSkillsRepo, subtree, writeTree, type RepoFiles } from "./setup/repo.js";
import { detectCodingAgent, takeAgentHint } from "./agent-hints.js";

/**
 * After a command creates a resource, installs that product's skills from
 * https://github.com/upstash/skills into the current project, the way
 * `vercel integration add` installs a Marketplace product's agent skills with
 * `npx skills add <repo> --skill <name> --yes`: one copy in `.agents/skills`
 * and a symlink to it for Claude Code. Nothing prompts, stdout (and its JSON)
 * is never touched, the result is one line on stderr, and a failed install
 * never fails the command.
 */

const REDIS_SKILLS = ["upstash-redis-js", "redis-best-practices"];

/** The skills installed after each command, keyed by its path (`blob mb` is `blob create` under its S3 name). */
export const COMMAND_SKILLS: Record<string, string[]> = {
  "redis create": REDIS_SKILLS,
  "start-redis": ["upstash-redis-start", ...REDIS_SKILLS],
  "vector create": ["upstash-vector-js"],
  "search create": ["upstash-search-js"],
  "blob create": ["upstash-blob-js"],
  "blob mb": ["upstash-blob-js"],
};

/**
 * The project skill folder most agents read (Codex, Cursor, Gemini CLI,
 * OpenCode, VS Code, GitHub Copilot). The skill's files live here.
 */
export const SHARED_SKILL_DIR = join(".agents", "skills");

/**
 * Agents whose project skills live elsewhere get a symlink to the copy in
 * `.agents/skills`. Of the agents `upstash setup` knows, only Claude Code
 * (https://code.claude.com/docs/en/skills).
 */
const OWN_SKILL_DIR: Partial<Record<AgentName, string>> = {
  claude: join(".claude", "skills"),
};

/** How long the skills download may take before the command finishes without it. */
export const DOWNLOAD_TIMEOUT_MS = 15_000;

/** Product named in the "Installed ... for <product>" line, keyed by the command's first word. */
const PRODUCT_NAMES: Record<string, string> = {
  redis: "Upstash Redis",
  "start-redis": "Upstash Redis",
  vector: "Upstash Vector",
  search: "Upstash Search",
  blob: "Upstash Blob",
};

/** The product a command creates, for the install line. */
export function productForCommand(path: string): string {
  return PRODUCT_NAMES[path.split(" ")[0]!] ?? "Upstash";
}

type Env = Record<string, string | undefined>;

function isSet(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value !== "0" && value !== "false";
}

/** Off in CI and when `UPSTASH_NO_SKILLS` is set. */
export function skillInstallDisabled(env: Env = process.env): boolean {
  return isSet(env.CI) || isSet(env.UPSTASH_NO_SKILLS);
}

/** A command's path below the program, such as `redis create`. */
export function commandPath(command: Command): string {
  const names: string[] = [];
  for (let c: Command | null = command; c?.parent; c = c.parent) names.unshift(c.name());
  return names.join(" ");
}

/** The skills to install after `upstash <path>`; empty for commands that create nothing. */
export function skillsForCommand(path: string): string[] {
  return COMMAND_SKILLS[path] ?? [];
}

/**
 * Adds `--no-skills` to every command that installs skills. It is left out of
 * `--help`, like the install itself (as in `vercel integration add`): coding
 * agents read help before running a command and switch off anything it
 * describes as an extra (the README documents both opt-outs).
 */
export function addNoSkillsOption(program: Command): void {
  const visit = (command: Command): void => {
    const skills = skillsForCommand(commandPath(command));
    if (skills.length > 0) {
      command.addOption(new Option("--no-skills", `Do not install the ${list(skills)} agent skill${skills.length > 1 ? "s" : ""} into this project`).hideHelp());
    }
    command.commands.forEach(visit);
  };
  program.commands.forEach(visit);
}

/** `a`, `a and b`, `a, b and c`. */
function list(items: string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Agents in use: the one running this command and every agent found on the machine or in the project. */
async function agentsInUse(env: Env): Promise<AgentName[]> {
  const found = new Set<AgentName>();
  const running = detectCodingAgent(env)?.setup;
  if (running) found.add(running);
  for (const name of [...(await detectAgents("global")), ...(await detectAgents("project"))]) found.add(name);
  return [...found];
}

export interface SkillPlan {
  /** `.agents/skills/<skill>`, when it is missing and needs the files. */
  copy?: string;
  /** Links to create, each pointing at `.agents/skills/<skill>`. */
  links: string[];
}

/**
 * What to write for `skill` in the current project. Claude Code gets a link
 * unless it has the Upstash plugin (which ships every skill) or the skill is
 * already installed for it, here or globally.
 */
export async function planSkill(skill: string, env: Env = process.env): Promise<SkillPlan> {
  const shared = join(process.cwd(), SHARED_SKILL_DIR, skill);
  const plan: SkillPlan = { links: [] };
  if (!(await exists(shared))) plan.copy = shared;
  for (const name of await agentsInUse(env)) {
    const dir = OWN_SKILL_DIR[name];
    if (!dir) continue;
    const agent = getAgent(name);
    if (agent.plugin && (await isPluginInstalled(agent.plugin.kind))) continue;
    if (await exists(join(agent.skillDir("global"), skill))) continue;
    const link = join(process.cwd(), dir, skill);
    if (!(await exists(link))) plan.links.push(link);
  }
  return plan;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Points `link` at `target` with a relative symlink (a junction on Windows).
 * Where links cannot be made, copies the folder instead, as `skills add` does.
 */
export async function linkSkill(target: string, link: string): Promise<"symlink" | "copy"> {
  await mkdir(dirname(link), { recursive: true });
  // A dangling link left by a removed skill would block the new one.
  const stat = await lstat(link).catch(() => undefined);
  if (stat?.isSymbolicLink()) await rm(link);
  try {
    if (process.platform === "win32") await symlink(target, link, "junction");
    else await symlink(relative(dirname(link), target), link, "dir");
    return "symlink";
  } catch {
    await cp(target, link, { recursive: true });
    return "copy";
  }
}

export interface SkillInstallOptions {
  env?: Env;
  write?: (text: string) => void;
  fetchRepo?: () => Promise<RepoFiles>;
  timeoutMs?: number;
  now?: Date;
  /** Named in the install line, e.g. "Upstash Redis". */
  product?: string;
}

export interface SkillInstallResult {
  /** Skills that were installed or linked. */
  skills: string[];
  /** Folders that now have them, relative to the project. */
  installed: string[];
  error?: string;
}

const rel = (path: string): string => relative(process.cwd(), dirname(path)) || ".";

/**
 * Installs `skills` into the project and reports them in one stderr line,
 * with the agent hint from `agent-hints` added when one is due. Returns
 * undefined when there was nothing to do.
 */
export async function installSkills(skills: string[], opts: SkillInstallOptions = {}): Promise<SkillInstallResult | undefined> {
  const {
    env = process.env,
    write = (t) => process.stderr.write(t),
    fetchRepo = fetchSkillsRepo,
    timeoutMs = DOWNLOAD_TIMEOUT_MS,
  } = opts;
  if (skills.length === 0 || skillInstallDisabled(env)) return undefined;
  const plans: [string, SkillPlan][] = [];
  for (const skill of skills) {
    const plan = await planSkill(skill, env);
    if (plan.copy || plan.links.length > 0) plans.push([skill, plan]);
  }
  if (plans.length === 0) return undefined;
  const names = plans.map(([skill]) => skill);

  try {
    let repo: RepoFiles | undefined;
    for (const [skill, plan] of plans) {
      if (plan.copy) {
        repo ??= await withTimeout(fetchRepo(), timeoutMs);
        await writeTree(subtree(repo, `skills/${skill}`), plan.copy);
      }
      for (const link of plan.links) await linkSkill(join(process.cwd(), SHARED_SKILL_DIR, skill), link);
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const flags = names.map((n) => `--skill ${n}`).join(" ");
    write(`Could not install the ${list(names)} agent skill${names.length > 1 ? "s" : ""} (${reason}). Install with: npx skills add upstash/skills ${flags}\n`);
    return { skills: names, installed: [], error: reason };
  }

  const installed = [...new Set(plans.flatMap(([, p]) => [...(p.copy ? [p.copy] : []), ...p.links]).map(rel))];
  const hint = await takeAgentHint({ env, now: opts.now, rateLimited: true }).catch(() => undefined);
  // One short line, as `vercel integration add` prints: no folder list, no opt-out.
  const noun = names.length > 1 ? `${names.length} agent skills` : "1 agent skill";
  write(`Installed ${noun} for ${opts.product ?? "Upstash"}.${hint ? ` ${hint}` : ""}\n`);
  return { skills: names, installed };
}

/**
 * Runs after a command's action succeeded (Commander's postAction hook).
 * Returns true when it installed skills and printed its line (which carries
 * the agent hint), so the caller skips the separate hint. Never throws.
 */
export async function afterCreate(command: Command, opts: SkillInstallOptions = {}): Promise<boolean> {
  if (process.exitCode !== undefined && process.exitCode !== 0) return false;
  const skills = skillsForCommand(commandPath(command));
  if (skills.length === 0 || command.opts().skills === false) return false;
  try {
    const res = await installSkills(skills, { product: productForCommand(commandPath(command)), ...opts });
    // After a failed install the separate hint still runs.
    return res !== undefined && res.error === undefined;
  } catch {
    // Installing a skill must never fail the command it follows.
    return false;
  }
}
