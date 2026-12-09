import { access, cp, lstat, mkdir, rm, symlink } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { Command } from "commander";
import { detectAgents } from "./commands/setup.js";
import { getAgent, type AgentName } from "./setup/agents.js";
import { isPluginInstalled } from "./setup/plugins.js";
import { fetchSkillsRepo, subtree, writeTree, type RepoFiles } from "./setup/repo.js";
import { detectCodingAgent, takeAgentHint } from "./agent-hints.js";

/**
 * After a command creates a resource, installs that product's skill from
 * https://github.com/upstash/skills into the current project, the way
 * `vercel integration add` installs a Marketplace product's agent skills with
 * `npx skills add <repo> --skill <name> --yes`: one copy in `.agents/skills`
 * and a symlink to it for Claude Code. Nothing prompts, stdout (and its JSON)
 * is never touched, the result is one line on stderr, and a failed install
 * never fails the command.
 */

/** The skill installed after `<product> create`. */
export const CREATE_SKILLS: Record<string, string> = {
  redis: "upstash-redis-js",
  vector: "upstash-vector-js",
  search: "upstash-search-js",
  blob: "upstash-blob-js",
};

/** Subcommands that create a resource (`blob mb` is `blob create` under its S3 name). */
const CREATE_COMMANDS = ["create", "mb"];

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

export const OPT_OUT = "--no-skills or UPSTASH_NO_SKILLS=1";

type Env = Record<string, string | undefined>;

function isSet(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value !== "0" && value !== "false";
}

/** Off in CI and when `UPSTASH_NO_SKILLS` is set. */
export function skillInstallDisabled(env: Env = process.env): boolean {
  return isSet(env.CI) || isSet(env.UPSTASH_NO_SKILLS);
}

/** The skill to install after `upstash <product> <subcommand>`, if that command creates something. */
export function skillForCommand(product: string | undefined, subcommand: string | undefined): string | undefined {
  if (!product || !subcommand || !CREATE_COMMANDS.includes(subcommand)) return undefined;
  return CREATE_SKILLS[product];
}

/** Adds `--no-skills` to every command that installs a skill. */
export function addNoSkillsOption(program: Command): void {
  for (const product of program.commands) {
    if (!CREATE_SKILLS[product.name()]) continue;
    for (const sub of product.commands) {
      if (CREATE_COMMANDS.includes(sub.name())) {
        sub.option("--no-skills", `Do not install the ${CREATE_SKILLS[product.name()]} agent skill into this project`);
      }
    }
  }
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
}

export interface SkillInstallResult {
  skill: string;
  /** Folders that now have the skill, relative to the project. */
  installed: string[];
  error?: string;
}

const rel = (path: string): string => relative(process.cwd(), dirname(path)) || ".";

/**
 * Installs `skill` into the project and reports it in one stderr line, with
 * the agent hint from `agent-hints` added when one is due. Returns undefined
 * when there was nothing to do.
 */
export async function installSkill(skill: string, opts: SkillInstallOptions = {}): Promise<SkillInstallResult | undefined> {
  const {
    env = process.env,
    write = (t) => process.stderr.write(t),
    fetchRepo = fetchSkillsRepo,
    timeoutMs = DOWNLOAD_TIMEOUT_MS,
  } = opts;
  if (skillInstallDisabled(env)) return undefined;
  const plan = await planSkill(skill, env);
  if (!plan.copy && plan.links.length === 0) return undefined;

  const shared = join(process.cwd(), SHARED_SKILL_DIR, skill);
  try {
    if (plan.copy) {
      const files = subtree(await withTimeout(fetchRepo(), timeoutMs), `skills/${skill}`);
      await writeTree(files, plan.copy);
    }
    for (const link of plan.links) await linkSkill(shared, link);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    write(`Could not install the ${skill} agent skill (${reason}). It can be installed with: npx skills add upstash/skills --skill ${skill}\n`);
    return { skill, installed: [], error: reason };
  }

  const installed = [...(plan.copy ? [plan.copy] : []), ...plan.links].map(rel);
  const hint = await takeAgentHint({ env, now: opts.now, rateLimited: true }).catch(() => undefined);
  write(`Installed the ${skill} agent skill in ${installed.join(" and ")} (skip with ${OPT_OUT}).${hint ? ` ${hint}` : ""}\n`);
  return { skill, installed };
}

/**
 * Runs after a command's action succeeded (Commander's postAction hook).
 * Returns true when it installed the skill and printed its line (which carries
 * the agent hint), so the caller skips the separate hint.
 * Never throws.
 */
export async function afterCreate(
  product: string | undefined,
  subcommand: Command | undefined,
  opts: SkillInstallOptions = {},
): Promise<boolean> {
  if (process.exitCode !== undefined && process.exitCode !== 0) return false;
  const skill = skillForCommand(product, subcommand?.name());
  if (!skill || subcommand?.opts().skills === false) return false;
  try {
    const res = await installSkill(skill, opts);
    // After a failed install the separate hint still runs.
    return res !== undefined && res.error === undefined;
  } catch {
    // Installing a skill must never fail the command it follows.
    return false;
  }
}
