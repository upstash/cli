import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { registerExec } from "../../src/commands/redis/exec.js";
import { loadEnvFile } from "../../src/env-file.js";

const URL_NAME = "UPSTASH_REDIS_REST_URL";
const TOKEN_NAME = "UPSTASH_REDIS_REST_TOKEN";
const FILE_URL = "https://file.upstash.io";
const SHELL_URL = "https://shell.upstash.io";
const FLAG_URL = "https://flag.upstash.io";

let dir: string;
let savedEnv: NodeJS.ProcessEnv;
let fetchMock: ReturnType<typeof vi.fn>;

interface Sources {
  file?: Record<string, string>;
  shell?: Record<string, string>;
  flags?: string[];
}

async function exec({ file = {}, shell = {}, flags = [] }: Sources): Promise<void> {
  Object.assign(process.env, shell);
  const path = join(dir, ".env");
  writeFileSync(path, Object.entries(file).map(([name, value]) => `${name}=${value}\n`).join(""));
  expect(loadEnvFile(path)).toBeUndefined();
  const program = new Command().exitOverride();
  registerExec(program);
  await program.parseAsync(["node", "upstash", "exec", ...flags, "GET", "key"]);
}

function expectRequest(url: string, token: string): void {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [calledUrl, init] = fetchMock.mock.calls[0]!;
  expect(calledUrl).toBe(url);
  expect(init.headers.Authorization).toBe(`Bearer ${token}`);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "upstash-exec-"));
  savedEnv = { ...process.env };
  delete process.env[URL_NAME];
  delete process.env[TOKEN_NAME];
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ result: "OK" })));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  process.env = savedEnv;
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("redis exec credentials", () => {
  const file = { [URL_NAME]: FILE_URL, [TOKEN_NAME]: "file-token" };
  const shell = { [URL_NAME]: SHELL_URL, [TOKEN_NAME]: "shell-token" };

  it.each<[string, Sources, string, string]>([
    ["both from the env file", { file }, FILE_URL, "file-token"],
    ["both from the shell", { shell }, SHELL_URL, "shell-token"],
    ["the shell over the env file", { file, shell }, SHELL_URL, "shell-token"],
    [
      "flags over everything",
      { file, shell, flags: ["--db-url", FLAG_URL, "--db-token", "flag-token"] },
      FLAG_URL,
      "flag-token",
    ],
    ["--db-url with the env file token", { file, flags: ["--db-url", FLAG_URL] }, FLAG_URL, "file-token"],
    ["--db-url with the shell token", { file, shell, flags: ["--db-url", FLAG_URL] }, FLAG_URL, "shell-token"],
    ["the shell URL with --db-token", { shell, flags: ["--db-token", "flag-token"] }, SHELL_URL, "flag-token"],
  ])("uses %s", async (_name, sources, url, token) => {
    await exec(sources);
    expectRequest(url, token);
  });

  it.each<[string, Sources, string]>([
    ["the shell", { file: { [URL_NAME]: FILE_URL }, shell: { [TOKEN_NAME]: "shell-token" } }, "the shell environment"],
    ["the shell when the file has both", { file, shell: { [TOKEN_NAME]: "shell-token" } }, "the shell environment"],
    ["--db-token", { file, flags: ["--db-token", "flag-token"] }, "--db-token"],
  ])("rejects an env file URL with a token from %s", async (_name, sources, tokenSource) => {
    const error = await exec(sources).then(() => undefined, (e: Error) => e);
    expect(error?.message).toContain(`token comes from ${tokenSource}`);
    expect(error?.message).toContain("Pass --db-url");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    "https://db.upstash.io/",
    "https://db.kv.vercel-storage.com",
    "https://db.aws.kv-store.laravel.cloud",
    "https://DB.UPSTASH.IO",
  ])("accepts the Upstash URL %s", async (url) => {
    await exec({ flags: ["--db-url", url, "--db-token", "flag-token"] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    "https://example.com",
    "https://upstash.io.example.com",
    "https://evilupstash.io",
    "https://db.upstash.io@example.com",
    "https://example.com/db.upstash.io",
    "https://example.com?x=.upstash.io",
    "http://localhost:8079",
    "db.upstash.io",
  ])("rejects %s without sending the token", async (url) => {
    const sources: Sources[] = [
      { flags: ["--db-url", url, "--db-token", "flag-token"] },
      { shell: { [URL_NAME]: url, [TOKEN_NAME]: "shell-token" } },
    ];
    for (const source of sources) {
      await expect(exec(source)).rejects.toThrow("not an Upstash Redis REST URL");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
