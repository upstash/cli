import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_HINT_INTERVAL_MS,
  CLAUDE_CODE_HINT,
  TERMINAL_TIP,
  afterCommand,
  agentHintsDisabled,
  detectCodingAgent,
  emitClaudeCodeHint,
  isRootHelp,
  printAgentHint,
  printTerminalTip,
  resetAgentHints,
  topLevelCommand,
} from "../../src/agent-hints.js";
import { deleteConfig, readHintShown, writeConfig, writeHintShown, writeTelemetryDisabled } from "../../src/config.js";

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
  process.exitCode = undefined;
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

describe("agent hint", () => {
  it("states the agent's setup command and the command's skills, once per process", async () => {
    const out = capture();
    await printAgentHint("vector", { env: { CODEX_CI: "1" }, write: out.write });
    await printAgentHint("vector", { env: { CODEX_CI: "1" }, write: out.write });
    expect(out.lines).toHaveLength(1);
    expect(out.lines[0]).toBe(
      "Upstash for coding agents: `npx -y upstash@latest setup --codex --yes` adds the Upstash skills " +
        "(including upstash-vector-js) and the Upstash MCP server. Guide: https://upstash.com/get-started.md\n",
    );
  });

  it("gives no instructions to the agent", async () => {
    const out = capture();
    await printAgentHint("redis", { env: { CLAUDECODE: "1" }, write: out.write });
    expect(out.lines[0]).not.toMatch(/\bask\b|\bplease\b|\bshould\b|\bmust\b/i);
  });

  it("lists the flags for agents setup has no flag for", async () => {
    const out = capture();
    await printAgentHint(undefined, { env: { AGENT: "goose" }, write: out.write });
    expect(out.lines[0]).toContain("setup --<agent> --yes` (agents: claude");
    expect(out.lines[0]).not.toContain("including");
  });

  it("stays quiet without an agent, in CI, and when opted out", async () => {
    const out = capture();
    await printAgentHint("redis", { env: {}, write: out.write });
    await printAgentHint("redis", { env: { CLAUDECODE: "1", CI: "1" }, write: out.write });
    await printAgentHint("redis", { env: { CLAUDECODE: "1", UPSTASH_NO_AGENT_HINTS: "1" }, write: out.write });
    expect(out.lines).toEqual([]);
  });

  it("stays quiet when the agent has the MCP server or an Upstash skill", async () => {
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { upstash: { type: "http", url: "x" } } }));
    const out = capture();
    await printAgentHint("redis", { env: { CLAUDECODE: "1" }, write: out.write });
    resetAgentHints();
    mkdirSync(join(home, ".agents", "skills", "upstash-redis-js"), { recursive: true });
    await printAgentHint("redis", { env: { CODEX_CI: "1" }, write: out.write });
    expect(out.lines).toEqual([]);
  });

  it("is rate-limited per agent after commands, but not on root help", async () => {
    const out = capture();
    const t0 = new Date("2026-12-01T00:00:00Z");
    const env = { CURSOR_AGENT: "1" };
    expect(await printAgentHint("redis", { env, write: out.write, now: t0, rateLimited: true })).toBe(true);
    expect(readHintShown("agent:cursor")).toEqual(t0);
    resetAgentHints();
    const soon = new Date(t0.getTime() + AGENT_HINT_INTERVAL_MS - 1);
    expect(await printAgentHint("redis", { env, write: out.write, now: soon, rateLimited: true })).toBe(false);
    expect(await printAgentHint(undefined, { env, write: out.write, now: soon })).toBe(true);
    resetAgentHints();
    const later = new Date(t0.getTime() + AGENT_HINT_INTERVAL_MS);
    expect(await printAgentHint("redis", { env, write: out.write, now: later, rateLimited: true })).toBe(true);
    expect(out.lines).toHaveLength(3);
  });

  it("never writes to stdout", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await printAgentHint("blob", { env: { OPENCODE: "1" } });
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stdout).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});

describe("terminal tip", () => {
  const tip = (env: Record<string, string> = {}, tty = true) => {
    const out = capture();
    return printTerminalTip({ env, tty, write: out.write }).then((shown) => ({ shown, lines: out.lines }));
  };

  it("shows once per machine when an agent is installed without Upstash", async () => {
    mkdirSync(join(home, ".cursor"));
    const first = await tip();
    expect(first.shown).toBe(true);
    expect(first.lines[0]).toContain(TERMINAL_TIP);
    expect((await tip()).shown).toBe(false);
  });

  it("stays quiet with no agent installed, outside a terminal, under an agent, in CI, or opted out", async () => {
    expect((await tip()).shown).toBe(false);
    mkdirSync(join(home, ".cursor"));
    expect((await tip({}, false)).shown).toBe(false);
    expect((await tip({ CODEX_CI: "1" })).shown).toBe(false);
    expect((await tip({ CI: "1" })).shown).toBe(false);
    expect((await tip({ UPSTASH_NO_AGENT_HINTS: "1" })).shown).toBe(false);
    expect(readHintShown("terminal")).toBeUndefined();
  });

  it("stays quiet when an installed agent already has Upstash", async () => {
    mkdirSync(join(home, ".cursor"));
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { upstash: { url: "x" } } }));
    expect((await tip()).shown).toBe(false);
  });
});

describe("afterCommand", () => {
  it("prints the agent hint after ordinary commands", async () => {
    const out = capture();
    await afterCommand("team", { env: { GEMINI_CLI: "1" }, write: out.write });
    expect(out.lines).toHaveLength(1);
    expect(out.lines[0]).toContain("setup --gemini --yes");
  });

  it("skips setup, telemetry, help and failed commands", async () => {
    const out = capture();
    const env = { GEMINI_CLI: "1" };
    for (const command of ["setup", "telemetry", "help", undefined]) await afterCommand(command, { env, write: out.write });
    process.exitCode = 1;
    await afterCommand("redis", { env, write: out.write });
    expect(out.lines).toEqual([]);
  });
});

describe("hint timestamps in the config", () => {
  it("survive login, telemetry changes and logout", () => {
    const at = new Date("2026-12-01T00:00:00Z");
    writeHintShown("terminal", at);
    writeConfig({ email: "a@b.c", apiKey: "k" });
    writeTelemetryDisabled(true);
    writeHintShown("agent:codex", at);
    expect(deleteConfig()).toBe(true);
    expect(readHintShown("terminal")).toEqual(at);
    expect(readHintShown("agent:codex")).toEqual(at);
    expect(existsSync(join(home, "upstash-config", "config.json"))).toBe(true);
  });
});
