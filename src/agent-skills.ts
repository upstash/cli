import { access } from "node:fs/promises";
import { join, relative } from "node:path";
import { detectAgents } from "./commands/setup.js";
import { getAgent, type AgentName } from "./setup/agents.js";
import { isPluginInstalled } from "./setup/plugins.js";
import { fetchSkillsRepo, subtree, writeTree, type RepoFiles } from "./setup/repo.js";
import { detectCodingAgent } from "./agent-hints.js";

/**
 * After a command creates a resource, installs that product's skill from
 * https://github.com/upstash/skills into the current project, the way
 * `vercel integration add` installs a Marketplace product's agent skills with
 * `npx skills add <repo> --skill <name> --yes`. Nothing prompts, stdout (and
 * its JSON) is never touched, the result is one line on stderr, and a failed
 * install never fails the command.
 */

/** The skill installed after `<product> create`. */
export const CREATE_SKILLS: Record<string, string> = {
  redis: "upstash-redis-js",
  vector: "upstash-vector-js",
  search: "upstash-search-js",
  blob: "upstash-blob-js",
};

/** Subcommands that create a resource (`blob mb` is `blob create` under its S3 name). */
const CREATE_COMMANDS = new Set(["create", "mb"]);

/** Shared project skill directory, read by Codex, OpenCode, VS Code and GitHub Copilot. */
export const SHARED_SKILL_DIR = join(".agents", "skills");

/** How long the skills download may take before the command finishes without it. */
export const DOWNLOAD_TIMEOUT_MS = 15_000;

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
  if (!product || !subcommand || !CREATE_COMMANDS.has(subcommand)) return undefined;
  return CREATE_SKILLS[product];
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Agents to install for: the one running this command and every agent found
 * on the machine or in the project, like `skills add --yes`.
 */
async function agentsInUse(env: Env): Promise<AgentName[]> {
  const found = new Set<AgentName>();
  const running = detectCodingAgent(env)?.setup;
  if (running) found.add(running);
  for (const name of [...(await detectAgents("global")), ...(await detectAgents("project"))]) found.add(name);
  return [...found];
}

/**
 * Project skill directories that should get the skill: the shared
 * `.agents/skills` plus the project directory of each agent in use that reads
 * another one. An agent is skipped when the Upstash plugin (which ships every
 * skill) is installed for it or it already has the skill, here or globally.
 */
export async function targetDirs(skill: string, env: Env = process.env): Promise<string[]> {
  const dirs = new Set<string>([join(process.cwd(), SHARED_SKILL_DIR)]);
  for (const name of await agentsInUse(env)) {
    const agent = getAgent(name);
    if (agent.plugin && (await isPluginInstalled(agent.plugin.kind))) continue;
    if (await exists(join(agent.skillDir("global"), skill))) continue;
    dirs.add(agent.skillDir("project"));
  }
  const missing: string[] = [];
  for (const dir of dirs) if (!(await exists(join(dir, skill)))) missing.push(dir);
  return missing;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export interface SkillInstallOptions {
  env?: Env;
  write?: (text: string) => void;
  fetchRepo?: () => Promise<RepoFiles>;
  timeoutMs?: number;
}

export interface SkillInstallResult {
  skill: string;
  installed: string[];
  error?: string;
}

/**
 * Installs `skill` into the project for every agent in use that lacks it, and
 * reports it in one stderr line. Returns undefined when there was nothing to do.
 */
export async function installSkill(skill: string, opts: SkillInstallOptions = {}): Promise<SkillInstallResult | undefined> {
  const {
    env = process.env,
    write = (t) => process.stderr.write(t),
    fetchRepo = fetchSkillsRepo,
    timeoutMs = DOWNLOAD_TIMEOUT_MS,
  } = opts;
  if (skillInstallDisabled(env)) return undefined;
  const dirs = await targetDirs(skill, env);
  if (dirs.length === 0) return undefined;

  const shown = dirs.map((d) => relative(process.cwd(), d) || ".").join(", ");
  try {
    const files = subtree(await withTimeout(fetchRepo(), timeoutMs), `skills/${skill}`);
    for (const dir of dirs) await writeTree(files, join(dir, skill));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    write(`Could not install the ${skill} skill (${reason}). Install it with: npx skills add upstash/skills --skill ${skill}\n`);
    return { skill, installed: [], error: reason };
  }
  write(`Installed the ${skill} agent skill in ${shown}. Set UPSTASH_NO_SKILLS=1 to skip this.\n`);
  return { skill, installed: dirs };
}

/**
 * Runs after a command's action succeeded (Commander's postAction hook), with
 * the top-level command and the subcommand. Never throws.
 */
export async function afterCreate(
  product: string | undefined,
  subcommand: string | undefined,
  opts: SkillInstallOptions = {},
): Promise<void> {
  if (process.exitCode !== undefined && process.exitCode !== 0) return;
  const skill = skillForCommand(product, subcommand);
  if (!skill) return;
  try {
    await installSkill(skill, opts);
  } catch {
    // Installing a skill must never fail the command it follows.
  }
}
