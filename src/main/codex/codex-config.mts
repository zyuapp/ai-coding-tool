import { grantsTool, toolReach } from "../agent/approval-grant.mjs";
import { mcpToolName } from "../tools/tool-names.mjs";
import type { ProviderRunInput } from "../agent/agent-provider.mjs";
import type { ServedToolSet } from "../agent/run-tools.mjs";
import { leadsThreads } from "../../domain/coordination.js";
import type { ServedTools } from "../tools/mcp-http-host.mjs";

/** The name Codex files the app's own tools under. */
export const APP_SERVER_NAME = "aicodingtool";
/** Where the app server finds the bearer token for the app's tool service. */
export const TOOL_TOKEN_ENV = "AICODINGTOOL_MCP_TOKEN";
export const COMPUTER_USE_SERVER_NAME = "cua-driver";

type TomlTable = Readonly<{ [key: string]: TomlValue }>;
type TomlValue = string | boolean | number | readonly TomlValue[] | TomlTable;

/** These bundled plugins target Codex's desktop surfaces. User plugins retain their own settings. */
const APP_SURFACE_PLUGINS = ["browser", "chrome", "computer-use", "unified-computer-use", "codex-app-tools"];

const ESCAPED: Record<string, string> = { "\\": "\\\\", "\"": "\\\"", "\n": "\\n", "\r": "\\r", "\t": "\\t" };

function tomlString(value: string) {
  return `"${value.replace(/[\\"\u0000-\u001f\u007f]/g, (char) => ESCAPED[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)}"`;
}

/** One TOML value, as `-c key=value` takes it. */
export function toml(value: TomlValue): string {
  if (typeof value === "string") return tomlString(value);
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return `[${(value as readonly TomlValue[]).map(toml).join(", ")}]`;
  const entries = Object.entries(value as TomlTable).map(([key, entry]) => `${tomlString(key)} = ${toml(entry)}`);
  return entries.length ? `{ ${entries.join(", ")} }` : "{}";
}

export const APP_FEATURES = ["--enable", "fast_mode", "--enable", "goals",
  "-c", `plugins=${toml(Object.fromEntries(APP_SURFACE_PLUGINS.map((name) => [`${name}@openai-bundled`, { enabled: false }])) )}`,
];

/**
 * Codex asks the user in chat only outside a coordinator. Under one, a coordinator and its threads put
 * a question to the user with raise_decision, which the coordinator's Overview and Needs you show, as
 * Claude there must. It is disabled there, not just left off, so the user's own config cannot turn it on.
 */
const questionFeatures = (coordinated: boolean) => [coordinated ? "--disable" : "--enable", "default_mode_request_user_input"];

/** A coordinator hands work only to threads the user can see, and a subagent hands none on, so each runs without Codex's own subagents, as it does without Claude's. */
const COORDINATOR_WITHHELD_FEATURES = ["--disable", "multi_agent", "--disable", "multi_agent_v2"];
/** The app keeps Home's memory, the same one for every engine, so its session keeps none of its own. */
const HOME_WITHHELD_FEATURES = ["--disable", "memories"];

type ConfigSources = Pick<ProviderRunInput, "channel" | "policy" | "computerUse" | "coordinationRole" | "subagent">;

/**
 * The config overrides a Codex app server is spawned with. The app's own tools are served flat
 * under one server and granted tool by tool as Claude grants them; the rest prompt. Bundled
 * computer use prompts like any other MCP server, except where the run's policy grants it unasked.
 */
export function codexConfig(input: ConfigSources, served: ServedTools | undefined, sets: readonly ServedToolSet[] = []): string[] {
  const config: Record<string, TomlValue> = {};
  if (served) {
    config[`mcp_servers.${APP_SERVER_NAME}.url`] = served.url;
    config[`mcp_servers.${APP_SERVER_NAME}.bearer_token_env_var`] = TOOL_TOKEN_ENV;
    const unasked = grantsTool("workspace", input);
    config[`mcp_servers.${APP_SERVER_NAME}.default_tools_approval_mode`] = unasked ? "approve" : "prompt";
    /** Every tool is spelled out, so an approval the user's own config holds for the same name cannot outlast the policy. */
    for (const { server, tools } of sets) {
      for (const tool of tools) {
        config[`mcp_servers.${APP_SERVER_NAME}.tools.${tool.name}.approval_mode`] = unasked || grantsTool(toolReach(mcpToolName(server, tool.name))) ? "approve" : "prompt";
      }
    }
  }
  if (input.computerUse.status === "available") {
    const { command, args, env } = input.computerUse.mcp;
    config[`mcp_servers.${COMPUTER_USE_SERVER_NAME}.command`] = command;
    config[`mcp_servers.${COMPUTER_USE_SERVER_NAME}.args`] = args;
    config[`mcp_servers.${COMPUTER_USE_SERVER_NAME}.env`] = env;
    if (grantsTool("computer-use", input)) config[`mcp_servers.${COMPUTER_USE_SERVER_NAME}.default_tools_approval_mode`] = "approve";
  }
  const features = [...questionFeatures(input.coordinationRole !== undefined), ...leadsThreads(input.coordinationRole) || input.subagent ? COORDINATOR_WITHHELD_FEATURES : [], ...input.coordinationRole === "home" ? HOME_WITHHELD_FEATURES : []];
  return [...APP_FEATURES, ...features, ...Object.entries(config).flatMap(([key, value]) => ["-c", `${key}=${toml(value)}`])];
}
