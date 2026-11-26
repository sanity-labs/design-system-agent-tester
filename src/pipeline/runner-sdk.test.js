import { describe, expect, it } from "vitest";
import {
  decideTool,
  displayToolName,
  fileBlocks,
  isInside,
  MAX_TOOL_ROUNDS,
  roundTripStage,
  TOOL_ROUND_NUDGE_AT,
} from "./runner-sdk.js";

const PROJECT = "/tmp/proj";
const NONE = [];
const MCP = ["mcp__dsds__"];

describe("fileBlocks", () => {
  it("writes the same ---FILE: blocks the API runner parses", () => {
    expect(
      fileBlocks([
        { path: "package.json", content: "{}" },
        { path: "src/App.tsx", content: "export {}" },
      ]),
    ).toBe(
      "---FILE: package.json---\n{}\n---END FILE---\n\n---FILE: src/App.tsx---\nexport {}\n---END FILE---",
    );
  });

  it("returns an empty string for no files", () => {
    expect(fileBlocks([])).toBe("");
  });
});

describe("displayToolName", () => {
  it("strips the MCP server prefix so names match the API tool log", () => {
    expect(displayToolName("mcp__dsds__dsds_get_agent_context")).toBe("dsds_get_agent_context");
  });

  it("leaves built-in tool names unchanged", () => {
    expect(displayToolName("Write")).toBe("Write");
  });
});

describe("isInside", () => {
  it("accepts the project directory and paths beneath it, including the installed docs", () => {
    expect(isInside(PROJECT, "src/App.tsx")).toBe(true);
    expect(isInside(PROJECT, `${PROJECT}/node_modules/@sanity/ui/llms.txt`)).toBe(true);
    expect(isInside(PROJECT, PROJECT)).toBe(true);
  });

  it("refuses paths outside it, including prefix look-alikes and parent escapes", () => {
    expect(isInside(PROJECT, "../other/file.ts")).toBe(false);
    expect(isInside(PROJECT, "/Users/pj/Documents/secret.md")).toBe(false);
    expect(isInside(PROJECT, "/tmp/proj-evil/file.ts")).toBe(false);
  });
});

describe("decideTool", () => {
  const decide = (toolName, input, prefixes = NONE) =>
    decideTool({ toolName, input, projectDir: PROJECT, allowedMcpPrefixes: prefixes }).behavior;

  it("allows the arm's MCP server when it has one", () => {
    expect(decide("mcp__dsds__dsds_get_agent_context", {}, MCP)).toBe("allow");
  });

  it("allows Read, Write and Edit only inside the project", () => {
    expect(decide("Read", { file_path: "node_modules/@sanity/ui/llms.txt" })).toBe("allow");
    expect(decide("Write", { file_path: "src/App.tsx" })).toBe("allow");
    expect(decide("Edit", { file_path: "src/App.tsx" })).toBe("allow");
    expect(
      decide("Read", {
        file_path: "/Users/pj/Documents/Projects/ui/packages/ui/docs/index.dsds.yaml",
      }),
    ).toBe("deny");
  });

  it("allows Glob and Grep inside the project, including when no path is given", () => {
    expect(decide("Glob", { pattern: "**/*.dsds.yaml" })).toBe("allow");
    expect(decide("Grep", { pattern: "tabs" })).toBe("allow");
    expect(decide("Grep", { pattern: "tabs", path: "node_modules/@sanity/ui/docs" })).toBe("allow");
    expect(decide("Grep", { pattern: "tabs", path: "/Users/pj" })).toBe("deny");
  });

  it("denies everything else, including shell and web access", () => {
    for (const toolName of ["Bash", "WebFetch", "WebSearch", "Skill", "Agent"]) {
      expect(decide(toolName, {})).toBe("deny");
    }
  });
});

describe("roundTripStage", () => {
  it("continues below the nudge point, nudges at it, and stops at the cap", () => {
    expect(roundTripStage(1)).toBe("continue");
    expect(roundTripStage(TOOL_ROUND_NUDGE_AT - 1)).toBe("continue");
    expect(roundTripStage(TOOL_ROUND_NUDGE_AT)).toBe("nudge");
    expect(roundTripStage(MAX_TOOL_ROUNDS - 1)).toBe("nudge");
    expect(roundTripStage(MAX_TOOL_ROUNDS)).toBe("stop");
  });

  it("is fitted to the ui5-closed arm's 60-round-trip run", () => {
    expect(TOOL_ROUND_NUDGE_AT).toBe(55);
    expect(MAX_TOOL_ROUNDS).toBe(75);
  });
});

describe("decideTool after the nudge", () => {
  it("denies every tool, including the arm's own, and tells the agent to write the files", () => {
    const decision = decideTool({
      toolName: "mcp__dsds__dsds_get_agent_context",
      input: {},
      projectDir: "/tmp/proj",
      allowedMcpPrefixes: ["mcp__dsds__"],
      stage: "nudge",
    });
    expect(decision.behavior).toBe("deny");
    expect(decision.message).toMatch(/write every project file/);
  });
});
