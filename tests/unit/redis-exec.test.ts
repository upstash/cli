import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { registerExec } from "../../src/commands/redis/exec.js";

let fetchMock: ReturnType<typeof vi.fn>;

async function exec(...flags: string[]): Promise<void> {
  const program = new Command().exitOverride();
  registerExec(program);
  await program.parseAsync(["node", "upstash", "exec", ...flags, "GET", "key"]);
}

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ result: "OK" })));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("redis exec database URL", () => {
  it.each([
    "https://db.upstash.io",
    "https://db.upstash.io/",
    "https://DB.UPSTASH.IO",
    "https://db.kv.vercel-storage.com",
    "https://db.aws.kv-store.laravel.cloud",
  ])("accepts %s", async (url) => {
    await exec("--db-url", url, "--db-token", "token");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe(url.replace(/\/$/, ""));
    expect(init.headers.Authorization).toBe("Bearer token");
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
    await expect(exec("--db-url", url, "--db-token", "token")).rejects.toThrow("not an Upstash Redis REST URL");

    vi.stubEnv("UPSTASH_REDIS_REST_URL", url);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "token");
    await expect(exec()).rejects.toThrow("not an Upstash Redis REST URL");

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
