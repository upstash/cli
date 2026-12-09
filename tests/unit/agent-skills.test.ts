import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import {
  addNoSkillsOption,
  afterCreate,
  installSkill,
  planSkill,
  skillForCommand,
  skillInstallDisabled,
} from "../../src/agent-skills.js";
import { printAgentHint, resetAgentHints } from "../../src/agent-hints.js";
import type { RepoFiles } from "../../src/setup/repo.js";

const VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CODEX_CI",
  "CODEX_SANDBOX",
  "CODEX_THREAD_ID",
  "CURSOR_AGENT",
  "GEMINI_CLI",
  "OPENCODE",
  "CLINE_ACTIVE",
  "AGENT",
  "AI_AGENT",
  "CI",
  "UPSTASH_NO_SKILLS",
  "UPSTASH_NO_AGENT_HINTS",
  "HOME",
  "UPSTASH_CONFIG_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "XDG_CONFIG_HOME",
  "APPDATA",
];

const LINE = "Installed the upstash-redis-js agent skill in";
const OPT_OUT = "(skip with --no-skills or UPSTASH_NO_SKILLS=1).";
const CLAUDE_HINT =
  "Upstash plugin for Claude Code: `npx -y upstash@latest setup --claude --yes`. Guide: https://upstash.com/get-started.md";

let home: string;
let project: string;
const saved: Record<string, string | undefined> = {};
const origCwd = process.cwd();

function repo(): RepoFiles {
  return new Map([
    ["skills/upstash-redis-js/SKILL.md", Buffer.from("---\nname: upstash-redis-js\n---\nredis")],
    ["skills/upstash-redis-js/references/cache.md", Buffer.from("cache")],
    ["skills/upstash-vector-js/SKILL.md", Buffer.from("vector")],
  ]);
}

function capture() {
  const lines: string[] = [];
  return { lines, write: (t: string) => void lines.push(t) };
}

const shared = (skill = "upstash-redis-js") => join(project, ".agents", "skills", skill);
const claude = (skill = "upstash-redis-js") => join(project, ".claude", "skills", skill);

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "upstash-skills-home-")));
  project = realpathSync(mkdtempSync(join(tmpdir(), "upstash-skills-project-")));
  for (const k of VARS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.HOME = home;
  process.env.UPSTASH_CONFIG_HOME = join(home, "upstash-config");
  process.env.XDG_CONFIG_HOME = join(home, ".config");
  process.env.APPDATA = join(home, "AppData");
  process.chdir(project);
  resetAgentHints();
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  process.chdir(origCwd);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
});

describe("skillForCommand", () => {
  it("maps create commands to the product skill", () => {
    expect(skillForCommand("redis", "create")).toBe("upstash-redis-js");
    expect(skillForCommand("vector", "create")).toBe("upstash-vector-js");
    expect(skillForCommand("search", "create")).toBe("upstash-search-js");
    expect(skillForCommand("blob", "create")).toBe("upstash-blob-js");
    expect(skillForCommand("blob", "mb")).toBe("upstash-blob-js");
  });

  it("ignores other commands", () => {
    expect(skillForCommand("redis", "list")).toBeUndefined();
    expect(skillForCommand("redis", "create-branch")).toBeUndefined();
    expect(skillForCommand("team", "create")).toBeUndefined();
    expect(skillForCommand("qstash", "get")).toBeUndefined();
    expect(skillForCommand("redis", undefined)).toBeUndefined();
  });
});

describe("skillInstallDisabled", () => {
  it("is off in CI and with UPSTASH_NO_SKILLS", () => {
    expect(skillInstallDisabled({})).toBe(false);
    expect(skillInstallDisabled({ CI: "true" })).toBe(true);
    expect(skillInstallDisabled({ UPSTASH_NO_SKILLS: "1" })).toBe(true);
    expect(skillInstallDisabled({ UPSTASH_NO_SKILLS: "0" })).toBe(false);
  });
});

describe("addNoSkillsOption", () => {
  it("adds --no-skills to the create commands only", () => {
    const program = new Command();
    for (const name of ["redis", "vector", "search", "blob", "team"]) {
      const cmd = program.command(name);
      cmd.command("create");
      cmd.command("list");
      if (name === "blob") cmd.command("mb");
    }
    addNoSkillsOption(program);
    const has = (p: string, s: string) =>
      program.commands.find((c) => c.name() === p)!.commands.find((c) => c.name() === s)!.options.some((o) => o.long === "--no-skills");
    for (const p of ["redis", "vector", "search", "blob"]) expect(has(p, "create")).toBe(true);
    expect(has("blob", "mb")).toBe(true);
    expect(has("redis", "list")).toBe(false);
    expect(has("team", "create")).toBe(false);
  });
});

describe("planSkill", () => {
  it("copies into .agents/skills only, without Claude Code", async () => {
    mkdirSync(join(home, ".cursor"));
    mkdirSync(join(home, ".codex"));
    mkdirSync(join(home, ".gemini"));
    expect(await planSkill("upstash-redis-js", {})).toEqual({ copy: shared(), links: [] });
  });

  it("links .claude/skills when Claude Code runs the command or is installed", async () => {
    expect(await planSkill("upstash-redis-js", { CLAUDECODE: "1" })).toEqual({ copy: shared(), links: [claude()] });
    mkdirSync(join(home, ".claude"));
    expect(await planSkill("upstash-redis-js", {})).toEqual({ copy: shared(), links: [claude()] });
  });

  it("skips Claude Code with the Upstash plugin or the skill installed globally", async () => {
    mkdirSync(join(home, ".claude", "plugins"), { recursive: true });
    writeFileSync(join(home, ".claude", "plugins", "installed_plugins.json"), '{"plugins":{"upstash@upstash":[]}}');
    expect((await planSkill("upstash-redis-js", { CLAUDECODE: "1" })).links).toEqual([]);
    rmSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".claude", "skills", "upstash-redis-js"), { recursive: true });
    expect((await planSkill("upstash-redis-js", { CLAUDECODE: "1" })).links).toEqual([]);
  });

  it("only links when the files are already there", async () => {
    mkdirSync(shared(), { recursive: true });
    expect(await planSkill("upstash-redis-js", { CLAUDECODE: "1" })).toEqual({ links: [claude()] });
  });

  it("has nothing to do when both are there", async () => {
    mkdirSync(shared(), { recursive: true });
    mkdirSync(claude(), { recursive: true });
    expect(await planSkill("upstash-redis-js", { CLAUDECODE: "1" })).toEqual({ links: [] });
  });
});

describe("installSkill", () => {
  it("writes one copy and links it for Claude Code, with the hint on the same line", async () => {
    const out = capture();
    const res = await installSkill("upstash-redis-js", { env: { CLAUDECODE: "1" }, write: out.write, fetchRepo: async () => repo() });
    expect(res?.installed).toEqual([".agents/skills", ".claude/skills"]);
    expect(readFileSync(join(shared(), "SKILL.md"), "utf8")).toContain("redis");
    expect(readFileSync(join(shared(), "references", "cache.md"), "utf8")).toBe("cache");
    expect(existsSync(shared("upstash-vector-js"))).toBe(false);
    expect(lstatSync(claude()).isSymbolicLink()).toBe(true);
    expect(readlinkSync(claude())).toBe(join("..", "..", ".agents", "skills", "upstash-redis-js"));
    expect(readFileSync(join(claude(), "SKILL.md"), "utf8")).toContain("redis");
    expect(out.lines).toEqual([`${LINE} .agents/skills and .claude/skills ${OPT_OUT} ${CLAUDE_HINT}\n`]);
  });

  it("leaves the hint out without an agent, when hints are off, or when it was just shown", async () => {
    const out = capture();
    await installSkill("upstash-redis-js", { env: {}, write: out.write, fetchRepo: async () => repo() });
    expect(out.lines).toEqual([`${LINE} .agents/skills ${OPT_OUT}\n`]);

    rmSync(join(project, ".agents"), { recursive: true });
    out.lines.length = 0;
    await installSkill("upstash-redis-js", {
      env: { CLAUDECODE: "1", UPSTASH_NO_AGENT_HINTS: "1" },
      write: out.write,
      fetchRepo: async () => repo(),
    });
    expect(out.lines).toEqual([`${LINE} .agents/skills and .claude/skills ${OPT_OUT}\n`]);

    rmSync(join(project, ".agents"), { recursive: true });
    rmSync(join(project, ".claude"), { recursive: true });
    out.lines.length = 0;
    resetAgentHints();
    await printAgentHint({ env: { CLAUDECODE: "1" }, write: () => {}, rateLimited: true });
    resetAgentHints();
    await installSkill("upstash-redis-js", { env: { CLAUDECODE: "1" }, write: out.write, fetchRepo: async () => repo() });
    expect(out.lines).toEqual([`${LINE} .agents/skills and .claude/skills ${OPT_OUT}\n`]);
  });

  it("replaces a dangling link", async () => {
    mkdirSync(join(project, ".claude", "skills"), { recursive: true });
    symlinkSync(join(project, "gone"), claude());
    await installSkill("upstash-redis-js", { env: { CLAUDECODE: "1" }, write: () => {}, fetchRepo: async () => repo() });
    expect(readFileSync(join(claude(), "SKILL.md"), "utf8")).toContain("redis");
  });

  it("does nothing the second time", async () => {
    const fetchRepo = vi.fn(async () => repo());
    const out = capture();
    await installSkill("upstash-redis-js", { env: { CLAUDECODE: "1" }, write: out.write, fetchRepo });
    const again = await installSkill("upstash-redis-js", { env: { CLAUDECODE: "1" }, write: out.write, fetchRepo });
    expect(again).toBeUndefined();
    expect(fetchRepo).toHaveBeenCalledTimes(1);
    expect(out.lines).toHaveLength(1);
  });

  it("does nothing when disabled", async () => {
    const fetchRepo = vi.fn(async () => repo());
    const out = capture();
    for (const env of [{ CI: "1" }, { UPSTASH_NO_SKILLS: "1" }]) {
      expect(await installSkill("upstash-redis-js", { env, write: out.write, fetchRepo })).toBeUndefined();
    }
    expect(fetchRepo).not.toHaveBeenCalled();
    expect(out.lines).toEqual([]);
    expect(existsSync(join(project, ".agents"))).toBe(false);
  });

  it("reports a failed download without throwing", async () => {
    const out = capture();
    const res = await installSkill("upstash-redis-js", {
      env: {},
      write: out.write,
      fetchRepo: async () => {
        throw new Error("Could not download upstash/skills: HTTP 503");
      },
    });
    expect(res?.error).toContain("503");
    expect(out.lines[0]).toContain("Could not install the upstash-redis-js agent skill");
    expect(out.lines[0]).toContain("npx skills add upstash/skills --skill upstash-redis-js");
    expect(existsSync(shared())).toBe(false);
  });

  it("gives up on a slow download", async () => {
    const res = await installSkill("upstash-redis-js", {
      env: {},
      write: () => {},
      fetchRepo: () => new Promise(() => {}),
      timeoutMs: 20,
    });
    expect(res?.error).toContain("timed out");
  });
});

describe("afterCreate", () => {
  const create = (args: string[] = []) => {
    const cmd = new Command("create").option("--no-skills");
    cmd.parse(args, { from: "user" });
    return cmd;
  };

  it("installs after a create command, leaves stdout alone and takes over the hint", async () => {
    const stdout = vi.spyOn(process.stdout, "write");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await afterCreate("vector", create(), { env: {}, fetchRepo: async () => repo() })).toBe(true);
    expect(existsSync(join(shared("upstash-vector-js"), "SKILL.md"))).toBe(true);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledTimes(1);
  });

  it("skips --no-skills, other commands and failed commands", async () => {
    const fetchRepo = vi.fn(async () => repo());
    expect(await afterCreate("redis", create(["--no-skills"]), { env: {}, fetchRepo })).toBe(false);
    expect(await afterCreate("redis", new Command("list"), { env: {}, fetchRepo })).toBe(false);
    process.exitCode = 1;
    expect(await afterCreate("redis", create(), { env: {}, fetchRepo })).toBe(false);
    expect(fetchRepo).not.toHaveBeenCalled();
  });

  it("leaves the hint to the caller when the install fails", async () => {
    const out = capture();
    const failing = async () => {
      throw new Error("offline");
    };
    expect(await afterCreate("redis", create(), { env: {}, write: out.write, fetchRepo: failing })).toBe(false);
  });
});

describe("agent hint after a project install", () => {
  it("still points at setup on later commands", async () => {
    await installSkill("upstash-redis-js", { env: {}, write: () => {}, fetchRepo: async () => repo() });
    const out = capture();
    expect(await printAgentHint({ env: { CODEX_CI: "1" }, write: out.write })).toBe(true);
    expect(out.lines[0]).toContain("setup --codex --yes");
  });
});
