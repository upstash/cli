import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterCreate,
  installSkill,
  skillForCommand,
  skillInstallDisabled,
  targetDirs,
} from "../../src/agent-skills.js";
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
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "XDG_CONFIG_HOME",
  "APPDATA",
];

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

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "upstash-skills-home-")));
  project = realpathSync(mkdtempSync(join(tmpdir(), "upstash-skills-project-")));
  for (const k of VARS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, ".config");
  process.env.APPDATA = join(home, "AppData");
  process.chdir(project);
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

describe("targetDirs", () => {
  it("always includes the shared .agents/skills", async () => {
    expect(await targetDirs("upstash-redis-js", {})).toEqual([join(project, ".agents", "skills")]);
  });

  it("adds the project folder of the running agent", async () => {
    const dirs = await targetDirs("upstash-redis-js", { CLAUDECODE: "1" });
    expect(dirs).toEqual([join(project, ".agents", "skills"), join(project, ".claude", "skills")]);
  });

  it("adds agents installed on the machine, once per folder", async () => {
    mkdirSync(join(home, ".cursor"));
    mkdirSync(join(home, ".codex"));
    const dirs = await targetDirs("upstash-redis-js", {});
    expect(dirs).toEqual([join(project, ".agents", "skills"), join(project, ".cursor", "skills")]);
  });

  it("skips an agent that has the Upstash plugin", async () => {
    mkdirSync(join(home, ".claude", "plugins"), { recursive: true });
    writeFileSync(join(home, ".claude", "plugins", "installed_plugins.json"), '{"plugins":{"upstash@upstash":[]}}');
    const dirs = await targetDirs("upstash-redis-js", { CLAUDECODE: "1" });
    expect(dirs).toEqual([join(project, ".agents", "skills")]);
  });

  it("skips an agent that has the skill globally", async () => {
    mkdirSync(join(home, ".claude", "skills", "upstash-redis-js"), { recursive: true });
    const dirs = await targetDirs("upstash-redis-js", { CLAUDECODE: "1" });
    expect(dirs).toEqual([join(project, ".agents", "skills")]);
  });

  it("skips folders that already have the skill", async () => {
    mkdirSync(join(project, ".agents", "skills", "upstash-redis-js"), { recursive: true });
    expect(await targetDirs("upstash-redis-js", {})).toEqual([]);
  });
});

describe("installSkill", () => {
  it("writes the skill and reports it on one line", async () => {
    const lines: string[] = [];
    const res = await installSkill("upstash-redis-js", {
      env: { CLAUDECODE: "1" },
      write: (t) => lines.push(t),
      fetchRepo: async () => repo(),
    });
    expect(res?.installed).toHaveLength(2);
    for (const dir of [".agents", ".claude"]) {
      const skill = join(project, dir, "skills", "upstash-redis-js");
      expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toContain("redis");
      expect(readFileSync(join(skill, "references", "cache.md"), "utf8")).toBe("cache");
      expect(existsSync(join(project, dir, "skills", "upstash-vector-js"))).toBe(false);
    }
    expect(lines).toEqual([
      "Installed the upstash-redis-js agent skill in .agents/skills, .claude/skills. Set UPSTASH_NO_SKILLS=1 to skip this.\n",
    ]);
  });

  it("does nothing the second time", async () => {
    const fetchRepo = vi.fn(async () => repo());
    const lines: string[] = [];
    await installSkill("upstash-redis-js", { env: {}, write: (t) => lines.push(t), fetchRepo });
    const again = await installSkill("upstash-redis-js", { env: {}, write: (t) => lines.push(t), fetchRepo });
    expect(again).toBeUndefined();
    expect(fetchRepo).toHaveBeenCalledTimes(1);
    expect(lines).toHaveLength(1);
  });

  it("does nothing when disabled", async () => {
    const fetchRepo = vi.fn(async () => repo());
    const lines: string[] = [];
    for (const env of [{ CI: "1" }, { UPSTASH_NO_SKILLS: "1" }]) {
      expect(await installSkill("upstash-redis-js", { env, write: (t) => lines.push(t), fetchRepo })).toBeUndefined();
    }
    expect(fetchRepo).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
    expect(existsSync(join(project, ".agents"))).toBe(false);
  });

  it("reports a failed download without throwing", async () => {
    const lines: string[] = [];
    const res = await installSkill("upstash-redis-js", {
      env: {},
      write: (t) => lines.push(t),
      fetchRepo: async () => {
        throw new Error("Could not download upstash/skills: HTTP 503");
      },
    });
    expect(res?.error).toContain("503");
    expect(lines[0]).toContain("Could not install the upstash-redis-js skill");
    expect(lines[0]).toContain("npx skills add upstash/skills --skill upstash-redis-js");
    expect(existsSync(join(project, ".agents", "skills", "upstash-redis-js"))).toBe(false);
  });

  it("gives up on a slow download", async () => {
    const lines: string[] = [];
    const res = await installSkill("upstash-redis-js", {
      env: {},
      write: (t) => lines.push(t),
      fetchRepo: () => new Promise(() => {}),
      timeoutMs: 20,
    });
    expect(res?.error).toContain("timed out");
  });
});

describe("afterCreate", () => {
  it("installs after a create command and leaves stdout alone", async () => {
    const stdout = vi.spyOn(process.stdout, "write");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await afterCreate("vector", "create", { env: {}, fetchRepo: async () => repo() });
    expect(existsSync(join(project, ".agents", "skills", "upstash-vector-js", "SKILL.md"))).toBe(true);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledTimes(1);
  });

  it("skips other commands and failed commands", async () => {
    const fetchRepo = vi.fn(async () => repo());
    await afterCreate("redis", "list", { env: {}, fetchRepo });
    process.exitCode = 1;
    await afterCreate("redis", "create", { env: {}, fetchRepo });
    expect(fetchRepo).not.toHaveBeenCalled();
  });
});
