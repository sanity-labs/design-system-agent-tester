/**
 * The Claude Agent SDK runner: an opt-in alternative to the API runner.
 *
 * It runs the design-system agent the way a developer runs Claude Code. One
 * session works inside the project directory, with file tools and the arm's
 * MCP server. The agent writes the files itself. This module reads them back
 * and returns them in the same shape the API generation returns (`fullText`
 * with `---FILE:` blocks), so every stage after generation runs unchanged:
 * parsing, install, build, gates, measurement.
 *
 * What the agent may use is decided per call, not by the SDK's defaults:
 *   - the arm's MCP server (`mcp`), when it has one;
 *   - Read, Write, Edit, Glob and Grep, only for paths inside the project
 *     directory. A `docsPackage` is installed there before the session, so the
 *     design system's own docs are readable at node_modules/<name>/docs/;
 *   - nothing else. Shell, web access, subagents and skills are denied.
 *
 * The SDK lives in runners/claude-agent-sdk/, with its own @anthropic-ai/sdk.
 * The API runner keeps the root project's dependencies, so importing this file
 * costs nothing unless a test sets `runner: "sdk"`.
 *
 * Spike limits (see the arm's README):
 *   - Only the first generation uses the SDK. Repair turns still use the API.
 *   - Skills are not loaded by the SDK; the arm's prompt points at them.
 */

import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMcpClient } from "./mcp-client.js";

const RUNNER_DIR = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "runners",
  "claude-agent-sdk",
);
const SDK_ENTRY = join(RUNNER_DIR, "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs");

// Round-trip limits, fitted to the ui5-closed arm. The arm reads its docs one
// file per round-trip, and a complete run in 2026-11-10/12.56 took 60, so the
// nudge gives room for that and the stop is a ceiling above it. The SDK's own
// maxTurns counts conversation turns, and a tool result does not start one, so
// it cannot cap these reads.
export const TOOL_ROUND_NUDGE_AT = 55;
export const MAX_TOOL_ROUNDS = 75;

// Spend ceiling per session, in USD. A backstop for the round-trip cap.
export const MAX_BUDGET_USD = 5;

/** "continue", "nudge" (stop researching and write the files) or "stop" (end the session). */
export function roundTripStage(roundTrips) {
  if (roundTrips >= MAX_TOOL_ROUNDS) return "stop";
  if (roundTrips >= TOOL_ROUND_NUDGE_AT) return "nudge";
  return "continue";
}

// Directories the agent should not be credited for writing. A build creates
// them, and the harness does not measure them.
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".claude", ".vite"]);
const MAX_FILE_BYTES = 1_000_000;

// Built-in tools the agent may not use.
const DENIED_TOOLS = ["Bash", "WebFetch", "WebSearch", "Agent", "Skill", "TodoWrite", "ToolSearch"];

// File tools, limited to the project directory by decideTool.
const FILE_TOOLS = new Set(["Read", "Write", "Edit", "Glob", "Grep"]);

/** Every file the agent left in the project directory, with its text. */
async function readProjectFiles(root, dir = root) {
  const out = [];
  for (const name of (await readdir(dir)).sort()) {
    const full = join(dir, name);
    const info = await stat(full);
    if (info.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      out.push(...(await readProjectFiles(root, full)));
    } else if (info.size <= MAX_FILE_BYTES) {
      out.push({
        path: relative(root, full).split(sep).join("/"),
        content: await readFile(full, "utf-8"),
      });
    }
  }
  return out;
}

/** The `---FILE:` blocks the API runner would have produced for the same files. */
export function fileBlocks(files) {
  return files.map((f) => `---FILE: ${f.path}---\n${f.content}\n---END FILE---`).join("\n\n");
}

/** A tool result's text, whether the SDK gives a string or a list of text parts. */
function resultText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p) => (p.type === "text" ? p.text : `[${p.type}]`)).join("\n");
  }
  return content == null ? "" : JSON.stringify(content);
}

/** `mcp__dsds__dsds_get_agent_context` → `dsds_get_agent_context`, the name the tool log uses. */
export function displayToolName(name) {
  return name.replace(/^mcp__[^_]+__/, "");
}

/** True when `path` is `root` or inside it. Relative paths are taken from `root`. */
export function isInside(root, path) {
  const full = isAbsolute(path) ? resolve(path) : resolve(root, path);
  return full === resolve(root) || full.startsWith(resolve(root) + sep);
}

/**
 * The decision for one tool call. Pure, so the rule can be tested directly.
 * `allowedMcpPrefixes` are the tool-name prefixes of the arm's own servers.
 */
export function decideTool({
  toolName,
  input,
  projectDir,
  allowedMcpPrefixes,
  stage = "continue",
}) {
  if (stage !== "continue") {
    return {
      behavior: "deny",
      message:
        "You have done enough research. Stop calling tools and write every project file as ---FILE: path--- blocks in your reply now.",
    };
  }
  if (allowedMcpPrefixes.some((prefix) => toolName.startsWith(prefix))) {
    return { behavior: "allow" };
  }
  if (FILE_TOOLS.has(toolName)) {
    // Glob and Grep search from the project directory when no path is given.
    const path = input?.file_path ?? input?.path;
    if (path === undefined && (toolName === "Glob" || toolName === "Grep"))
      return { behavior: "allow" };
    if (typeof path === "string" && isInside(projectDir, path)) return { behavior: "allow" };
    return { behavior: "deny", message: `${toolName} is limited to the project directory.` };
  }
  return { behavior: "deny", message: `${toolName} is not available in this run.` };
}

/**
 * Install the design system into the project directory, so its docs sit at
 * node_modules/<name>/docs/. The package.json used for the install is removed
 * afterwards, so the agent writes its own.
 */
export async function installDocsPackage(projectDir, spec) {
  await writeFile(
    join(projectDir, "package.json"),
    JSON.stringify({ name: "docs-reference", private: true, version: "0.0.0" }, null, 2),
  );
  await new Promise((done, fail) => {
    execFile(
      "npm",
      ["install", spec, "--no-audit", "--no-fund", "--package-lock=false"],
      { cwd: projectDir, timeout: 240_000, maxBuffer: 16 * 1024 * 1024 },
      (err, _stdout, stderr) =>
        err ? fail(new Error(`could not install ${spec}: ${stderr || err.message}`)) : done(),
    );
  });
  await rm(join(projectDir, "package.json"), { force: true });
  await rm(join(projectDir, "package-lock.json"), { force: true });
}

/**
 * One generation attempt through the SDK. Returns the same fields as the API
 * generation: `fullText` plus the four token buckets.
 */
export async function generateWithSdk({
  model,
  promptContent,
  baseSystemPrompt,
  iterDir,
  iterLabel,
  mcpConfig,
  docsPackage = null,
  projectDir,
  effort = null,
  maxBudgetUsd = MAX_BUDGET_USD,
}) {
  const { query } = await import(pathToFileURL(SDK_ENTRY).href);

  // A fresh project for every attempt. The agent builds from nothing.
  await rm(projectDir, { recursive: true, force: true });
  await mkdir(projectDir, { recursive: true });

  // The design system's docs, installed where the agent can read them.
  if (docsPackage) {
    console.log(`[${iterLabel}] Installing ${docsPackage} for the agent to read...`);
    await installDocsPackage(projectDir, docsPackage);
  }

  const mcpServers = {};
  const nudgeMessage =
    "You have done enough research. Stop calling tools and write every project file as ---FILE: path--- blocks in your reply now.";
  const allowedMcpPrefixes = [];
  let instructions = "";

  // The design system's MCP server, configured the same way the API runner
  // starts it. Its instructions go into the system prompt, as on the API path.
  if (mcpConfig) {
    const env = {
      ...(typeof mcpConfig.env === "function"
        ? mcpConfig.env(mcpConfig.defaultDirectory)
        : (mcpConfig.env ?? {})),
      LINT_SOURCE_DIR: projectDir,
    };
    const probe = await createMcpClient({ ...mcpConfig, env: () => env });
    instructions = probe.getInstructions() || "";
    await probe.stop().catch(() => {});
    const args =
      typeof mcpConfig.args === "function"
        ? mcpConfig.args(mcpConfig.defaultDirectory)
        : (mcpConfig.args ?? []);
    mcpServers.dsds = { type: "stdio", command: mcpConfig.command, args, env };
    allowedMcpPrefixes.push("mcp__dsds__");
  }

  const systemPrompt = instructions ? `${baseSystemPrompt}\n\n${instructions}` : baseSystemPrompt;

  console.log(`[${iterLabel}] SDK session starting in ${projectDir}`);

  // Round-trips are assistant messages: one per model call, whether or not it
  // made a tool call. The stage is read by canUseTool on every tool request.
  const state = { roundTrips: 0, stage: "continue", interrupted: false };

  const transcript = [];
  const toolLog = [];
  const pending = new Map();
  const assistantText = [];
  let turn = 0;
  let final = null;

  const session = query({
    prompt: promptContent,
    options: {
      cwd: projectDir,
      model,
      systemPrompt,
      ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
      // Every call is decided by canUseTool, not by a blanket bypass.
      permissionMode: "default",
      hooks: {
        PreToolUse: [
          {
            hooks: [
              async () =>
                state.stage === "continue"
                  ? {}
                  : {
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "deny",
                        permissionDecisionReason: nudgeMessage,
                      },
                    },
            ],
          },
        ],
      },
      canUseTool: async (toolName, input) =>
        decideTool({ toolName, input, projectDir, allowedMcpPrefixes, stage: state.stage }),
      disallowedTools: DENIED_TOOLS,
      // Nothing from the developer's own Claude settings, CLAUDE.md or skills.
      settingSources: [],
      maxBudgetUsd,
      ...(effort ? { effort } : {}),
    },
  });

  const writeEvidence = async (extra) => {
    await writeFile(join(iterDir, "_mcp_tool_log.json"), JSON.stringify(toolLog, null, 2), "utf-8");
    await writeFile(
      join(iterDir, "_sdk_transcript.json"),
      JSON.stringify(
        {
          roundTrips: state.roundTrips,
          stage: state.stage,
          interrupted: state.interrupted,
          transcript,
          ...extra,
        },
        null,
        2,
      ),
      "utf-8",
    );
  };

  try {
    for await (const message of session) {
      transcript.push({ type: message.type, subtype: message.subtype ?? null });
      if (message.type === "assistant") {
        turn++;
        state.roundTrips++;
        state.stage = roundTripStage(state.roundTrips);
        if (state.stage === "stop" && !state.interrupted) {
          state.interrupted = true;
          await session.interrupt().catch(() => {});
        }
        for (const block of message.message?.content ?? []) {
          if (block.type === "text") assistantText.push(block.text);
          if (block.type === "tool_use") {
            const entry = {
              turn,
              tool: displayToolName(block.name),
              input: block.input,
              resultText: "",
              resultLength: 0,
              isDuplicate: false,
            };
            pending.set(block.id, entry);
            toolLog.push(entry);
          }
        }
      } else if (message.type === "user") {
        for (const block of message.message?.content ?? []) {
          if (block.type !== "tool_result") continue;
          const entry = pending.get(block.tool_use_id);
          if (!entry) continue;
          entry.resultText = resultText(block.content);
          entry.resultLength = entry.resultText.length;
        }
      } else if (message.type === "result") {
        final = message;
      }
    }
  } catch (err) {
    // The stream failed. Keep what it produced, so the failure can be read.
    await writeEvidence({ error: err.message, lastMessageType: transcript.at(-1)?.type ?? null });
    if (state.interrupted) {
      throw new Error(
        `SDK session stopped at the ${MAX_TOOL_ROUNDS}-round-trip cap before it wrote its files`,
      );
    }
    throw err;
  }

  // Credit the agent with what it wrote, read back from the project directory.
  const files = await readProjectFiles(projectDir);

  await writeFile(join(iterDir, "_mcp_tool_log.json"), JSON.stringify(toolLog, null, 2), "utf-8");
  const costUsd = final?.total_cost_usd ?? null;
  await writeFile(
    join(iterDir, "_sdk_transcript.json"),
    JSON.stringify(
      {
        roundTrips: state.roundTrips,
        stopReason: state.interrupted ? "round-trip cap" : null,
        turns: turn,
        subtype: final?.subtype ?? null,
        costUsd,
        transcript,
      },
      null,
      2,
    ),
    "utf-8",
  );

  if (state.interrupted) {
    throw new Error(
      `SDK session stopped at the ${MAX_TOOL_ROUNDS}-round-trip cap before it wrote its files`,
    );
  }
  if (final?.subtype === "error_max_budget_usd") {
    throw new Error(
      `SDK session stopped at the $${maxBudgetUsd} budget cap (cost so far: $${costUsd})`,
    );
  }

  // Token accounting comes from modelUsage, which the SDK documents as the
  // accounting source. The spike sums it across models, though only one is used.
  const usage = Object.values(final?.modelUsage ?? {});
  const sum = (key) => usage.reduce((n, u) => n + (u[key] ?? 0), 0);

  console.log(
    `[${iterLabel}] SDK session finished: ${turn} turn(s), ${files.length} file(s), ${final?.subtype ?? "no result"}`,
  );

  return {
    fullText: [...assistantText, fileBlocks(files)].filter(Boolean).join("\n\n"),
    closingFollowUp: false,
    uncachedInputTokens: sum("inputTokens"),
    cacheReadInputTokens: sum("cacheReadInputTokens"),
    cacheCreationInputTokens: sum("cacheCreationInputTokens"),
    outputTokens: sum("outputTokens"),
  };
}
