import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  CLAUDE_CODE_HINT,
  agentHintsDisabled,
  detectCodingAgent,
  emitClaudeCodeHint,
  isRootHelp,
  offerSetupAfterLogin,
  offerSkillInstall,
  printAgentHint,
  resetAgentHints,
  setSkillsRunner,
  topLevelCommand,
} from "../../src/agent-hints.js";
import { setPromptIO } from "../../src/setup/ui.js";
import { deleteConfig, readSkillOffer, writeConfig, writeSkillOffer, writeTelemetryDisabled } from "../../src/config.js";

const AGENT_VARS = [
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
  "UPSTASH_NO_AGENT_HINTS",
];

let home: string;
const saved: Record<string, string | undefined> = {};
const origCwd = process.cwd();

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "upstash-hints-"));
  for (const k of [...AGENT_VARS, "HOME", "UPSTASH_CONFIG_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.HOME = home;
  process.env.UPSTASH_CONFIG_HOME = join(home, "upstash-config");
  process.chdir(home);
  resetAgentHints();
});

afterEach(() => {
  vi.restoreAllMocks();
  setPromptIO({});
  process.chdir(origCwd);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

function capture(): { lines: string[]; write: (t: string) => void } {
  const lines: string[] = [];
  return { lines, write: (t) => lines.push(t) };
}

describe("detectCodingAgent", () => {
  it("maps agent variables to setup flags", () => {
    expect(detectCodingAgent({ CLAUDECODE: "1" })).toEqual({ id: "claude", setup: "claude" });
    expect(detectCodingAgent({ CLAUDE_CODE_CHILD_SESSION: "1" })).toEqual({ id: "claude", setup: "claude" });
    expect(detectCodingAgent({ CODEX_CI: "1" })?.setup).toBe("codex");
    expect(detectCodingAgent({ CODEX_SANDBOX: "seatbelt" })?.setup).toBe("codex");
    expect(detectCodingAgent({ CODEX_THREAD_ID: "abc" })?.setup).toBe("codex");
    expect(detectCodingAgent({ CURSOR_AGENT: "1" })?.setup).toBe("cursor");
    expect(detectCodingAgent({ GEMINI_CLI: "1" })?.setup).toBe("gemini");
    expect(detectCodingAgent({ OPENCODE: "1" })?.setup).toBe("opencode");
  });

  it("detects agents setup has no flag for", () => {
    expect(detectCodingAgent({ CLINE_ACTIVE: "true" })).toEqual({ id: "cline" });
    expect(detectCodingAgent({ AGENT: "goose" })).toEqual({ id: "goose" });
    expect(detectCodingAgent({ AI_AGENT: "Cursor" })).toEqual({ id: "cursor", setup: "cursor" });
  });

  it("ignores empty and false-y values", () => {
    expect(detectCodingAgent({})).toBeUndefined();
    expect(detectCodingAgent({ CLAUDECODE: "", AGENT: "0", AI_AGENT: "false" })).toBeUndefined();
  });
});

describe("agentHintsDisabled", () => {
  it("is on in CI and with the opt-out variable", () => {
    expect(agentHintsDisabled({})).toBe(false);
    expect(agentHintsDisabled({ CI: "true" })).toBe(true);
    expect(agentHintsDisabled({ CI: "false" })).toBe(false);
    expect(agentHintsDisabled({ UPSTASH_NO_AGENT_HINTS: "1" })).toBe(true);
  });
});

describe("argv helpers", () => {
  it("finds the top-level command past global options", () => {
    expect(topLevelCommand(["--email", "a@b.c", "--api-key", "k", "redis", "list"])).toBe("redis");
    expect(topLevelCommand(["--env-path=.env", "setup"])).toBe("setup");
    expect(topLevelCommand(["--help"])).toBeUndefined();
  });

  it("recognises root help only", () => {
    expect(isRootHelp(["--help"], true)).toBe(true);
    expect(isRootHelp(["help"], true)).toBe(true);
    expect(isRootHelp([], false)).toBe(true);
    expect(isRootHelp([], true)).toBe(false);
    expect(isRootHelp(["redis", "--help"], false)).toBe(false);
    expect(isRootHelp(["help", "redis"], false)).toBe(false);
  });
});

describe("Claude Code plugin hint", () => {
  it("writes the exact tag once per process", () => {
    const out = capture();
    emitClaudeCodeHint("redis", { CLAUDECODE: "1" }, out.write);
    emitClaudeCodeHint("redis", { CLAUDECODE: "1" }, out.write);
    expect(out.lines).toEqual([`${CLAUDE_CODE_HINT}\n`]);
    expect(CLAUDE_CODE_HINT).toBe('<claude-code-hint v="1" type="plugin" value="upstash@claude-plugins-official" />');
  });

  it("is written for child sessions and plain help too", () => {
    const out = capture();
    emitClaudeCodeHint(undefined, { CLAUDE_CODE_CHILD_SESSION: "1" }, out.write);
    expect(out.lines).toHaveLength(1);
  });

  it("is skipped outside Claude Code and for setup and telemetry", () => {
    const out = capture();
    emitClaudeCodeHint("redis", {}, out.write);
    emitClaudeCodeHint("setup", { CLAUDECODE: "1" }, out.write);
    emitClaudeCodeHint("telemetry", { CLAUDECODE: "1" }, out.write);
    expect(out.lines).toEqual([]);
  });

  it("defaults to stderr", () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    emitClaudeCodeHint("redis", { CLAUDECODE: "1" });
    expect(stderr).toHaveBeenCalledWith(`${CLAUDE_CODE_HINT}\n`);
    expect(stdout).not.toHaveBeenCalled();
  });
});

describe("plain-text agent hint", () => {
  it("names the detected agent's setup flag, once per process", async () => {
    const out = capture();
    await printAgentHint({ CODEX_CI: "1" }, out.write);
    await printAgentHint({ CODEX_CI: "1" }, out.write);
    expect(out.lines).toHaveLength(1);
    expect(out.lines[0]).toContain("`npx -y upstash@latest setup --codex --yes`");
    expect(out.lines[0]).toContain("https://upstash.com/get-started.md");
    expect(out.lines[0]!.trimEnd()).not.toContain("\n");
  });

  it("asks unknown agents to pick their flag", async () => {
    const out = capture();
    await printAgentHint({ AGENT: "goose" }, out.write);
    expect(out.lines[0]).toContain("setup --<agent> --yes");
  });

  it("stays quiet without an agent, in CI, and when opted out", async () => {
    const out = capture();
    await printAgentHint({}, out.write);
    await printAgentHint({ CLAUDECODE: "1", CI: "1" }, out.write);
    await printAgentHint({ CLAUDECODE: "1", UPSTASH_NO_AGENT_HINTS: "1" }, out.write);
    expect(out.lines).toEqual([]);
  });

  it("stays quiet when that agent is already connected", async () => {
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { upstash: { type: "http", url: "x" } } }));
    const out = capture();
    await printAgentHint({ CLAUDECODE: "1" }, out.write);
    expect(out.lines).toEqual([]);
  });

  it("never writes to stdout", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await printAgentHint({ OPENCODE: "1" });
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stdout).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});

describe("offers", () => {
  const ENTER = "\r";
  const NO = "\x1b[B\r";

  /** Runs an offer against fake terminal streams, typing one answer. */
  async function answer<T>(fn: () => Promise<T>, keys: string | undefined): Promise<{ screen: string }> {
    const input = new PassThrough();
    const output = new PassThrough();
    let screen = "";
    output.on("data", (d) => (screen += d.toString()));
    setPromptIO({ input, output });
    const done = fn();
    if (keys !== undefined) {
      await new Promise((r) => setTimeout(r, 30));
      for (const key of keys.match(/\x1b\[.|./gs) ?? []) input.write(key);
    }
    await done;
    return { screen };
  }

  const config = (): Record<string, any> =>
    JSON.parse(readFileSync(join(home, "upstash-config", "config.json"), "utf8"));

  it("offers the product skill once per machine and runs skills add on yes", async () => {
    const runs: string[][] = [];
    setSkillsRunner(async (args) => (runs.push(args), true));
    const { screen } = await answer(() => offerSkillInstall("redis", {}), ENTER);
    expect(screen).toContain("upstash-redis-js and upstash-ratelimit-js");
    expect(runs).toEqual([
      ["-y", "skills", "add", "upstash/skills", "--skill", "upstash-redis-js", "--skill", "upstash-ratelimit-js", "--yes"],
    ]);
    expect(config().skill_offers).toEqual({ redis: "accepted" });

    const again = await answer(() => offerSkillInstall("redis", {}), undefined);
    expect(again.screen).toBe("");
    expect(runs).toHaveLength(1);
  });

  it("remembers a no without installing", async () => {
    const runs: string[][] = [];
    setSkillsRunner(async (args) => (runs.push(args), true));
    await answer(() => offerSkillInstall("vector", {}), NO);
    expect(runs).toEqual([]);
    expect(config().skill_offers).toEqual({ vector: "declined" });
  });

  it("does not offer to agents, in CI, when opted out, or when Upstash is already connected", async () => {
    const runs: string[][] = [];
    setSkillsRunner(async (args) => (runs.push(args), true));
    for (const env of [{ CURSOR_AGENT: "1" }, { CI: "1" }, { UPSTASH_NO_AGENT_HINTS: "1" }]) {
      expect((await answer(() => offerSkillInstall("search", env), undefined)).screen).toBe("");
    }
    mkdirSync(join(home, ".cursor", "skills", "upstash"), { recursive: true });
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { upstash: { url: "x" } } }));
    expect((await answer(() => offerSkillInstall("blob", {}), undefined)).screen).toBe("");
    expect(runs).toEqual([]);
    expect(existsSync(join(home, "upstash-config", "config.json"))).toBe(false);
  });

  it("does not offer outside a terminal", async () => {
    setSkillsRunner(async () => {
      throw new Error("must not run");
    });
    await offerSkillInstall("redis", {});
    expect(existsSync(join(home, "upstash-config", "config.json"))).toBe(false);
  });

  it("offers setup after login when agents are installed but none is connected", async () => {
    mkdirSync(join(home, ".cursor"));
    const { screen } = await answer(() => offerSetupAfterLogin({}), NO);
    expect(screen).toContain("Connect your coding agents to Upstash?");
    expect(existsSync(join(home, ".cursor", "plugins"))).toBe(false);
  });

  it("skips the login offer when an agent is connected, none is installed, or an agent runs it", async () => {
    expect((await answer(() => offerSetupAfterLogin({}), undefined)).screen).toBe("");
    mkdirSync(join(home, ".cursor"));
    expect((await answer(() => offerSetupAfterLogin({ CODEX_CI: "1" }), undefined)).screen).toBe("");
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { upstash: { url: "x" } } }));
    expect((await answer(() => offerSetupAfterLogin({}), undefined)).screen).toBe("");
  });
});

describe("skill offer answers in the config", () => {
  it("survive login, telemetry changes and logout", () => {
    writeSkillOffer("redis", "declined");
    writeConfig({ email: "a@b.c", apiKey: "k" });
    writeTelemetryDisabled(true);
    writeSkillOffer("blob", "accepted");
    expect(readSkillOffer("redis")).toBe("declined");
    expect(deleteConfig()).toBe(true);
    expect(readSkillOffer("redis")).toBe("declined");
    expect(readSkillOffer("blob")).toBe("accepted");
  });
});
