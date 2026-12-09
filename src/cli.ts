#!/usr/bin/env node
import { Command } from "commander";
import pkg from "../package.json" with { type: "json" };
const { version } = pkg;
import { registerRedis } from "./commands/redis/index.js";
import { registerTeam } from "./commands/team/index.js";
import { registerVector } from "./commands/vector/index.js";
import { registerSearch } from "./commands/search/index.js";
import { registerQStash } from "./commands/qstash/index.js";
import { registerBlob } from "./commands/blob/index.js";
import { registerLogin } from "./commands/login.js";
import { registerLogout } from "./commands/logout.js";
import { registerStartRedis } from "./commands/start-redis.js";
import { registerTelemetry } from "./commands/telemetry.js";
import { registerSetup } from "./commands/setup.js";
import { handleError } from "./output.js";
import { withDefaultCommand } from "./default-command.js";
import { afterCommand, isRootHelp, printAgentHint } from "./agent-hints.js";
import { addNoSkillsOption, afterCreate } from "./agent-skills.js";
import dotenv from "dotenv";

// Pre-scan argv for --env-path before Commander parses, so dotenv loads
// the right file before any command action reads process.env.
function findEnvPath(argv: string[]): string | undefined {
  const eq = argv.find((a) => a.startsWith("--env-path="));
  if (eq) return eq.slice("--env-path=".length);
  const i = argv.indexOf("--env-path");
  return i !== -1 ? argv[i + 1] : undefined;
}
const envFilePath = findEnvPath(process.argv);
const dotenvResult = dotenv.config(envFilePath ? { path: envFilePath } : undefined);
if (envFilePath && dotenvResult.error) {
  console.error(JSON.stringify({ error: `Could not load env file: ${envFilePath}` }));
  process.exit(1);
}

const program = new Command();

program
  .name("upstash")
  .description("Agent-friendly CLI for Upstash")
  .version(version)
  .option("--env-path <path>", "Path to a .env file to load credentials from")
  .option("--email <email>", "Upstash email (overrides UPSTASH_EMAIL)")
  .option("--api-key <key>", "Upstash API key (overrides UPSTASH_API_KEY)")
  .addHelpText(
    "after",
    "\nConnect your coding agents to Upstash: upstash setup\n" +
      "Set UPSTASH_NO_AGENT_HINTS=1 to turn off the coding-agent hints.\n" +
      "Creating a Redis, Vector, Search or Blob resource also installs its agent skill into the\n" +
      "current project (.agents/skills, linked into .claude/skills); skip it with --no-skills or UPSTASH_NO_SKILLS=1.",
  )
  .hook("postAction", async (_program, action) => {
    let top: Command = action;
    while (top.parent && top.parent !== program) top = top.parent;
    // After `<product> create`, install that product's agent skill into the project.
    // Its line carries the agent hint, so the separate hint is skipped then.
    if (await afterCreate(top.name(), action === top ? undefined : action)) return;
    await afterCommand(top.name());
  });

registerLogin(program);
registerLogout(program);
registerStartRedis(program);
registerSetup(program);
registerTelemetry(program);
registerRedis(program);
registerTeam(program);
registerVector(program);
registerSearch(program);
registerQStash(program);
registerBlob(program);
addNoSkillsOption(program);

const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const args = withDefaultCommand(process.argv.slice(2), interactive);
// Every hint goes to stderr, so stdout and its JSON stay clean.
if (isRootHelp(args, interactive)) await printAgentHint();
program.parseAsync(args, { from: "user" }).catch(handleError);
