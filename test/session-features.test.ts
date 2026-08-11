import assert from "node:assert/strict";
import { test } from "node:test";

import * as Acp from "@agentclientprotocol/sdk";
import * as Pi from "@earendil-works/pi-coding-agent";

import {
  PiAcpAgent,
  availableCommands,
  buildSessionConfigOptions,
  startupSummary,
} from "../src/pi-acp-agent.ts";
import type { AcpClient } from "../src/tools.ts";

function fakeRuntime(): Pi.AgentSession {
  const model = { provider: "provider", id: "model", name: "Friendly Model" };
  return {
    model,
    thinkingLevel: "high",
    modelRuntime: {
      getAvailableSnapshot: () => [model],
    },
    getAvailableThinkingLevels: () => ["off", "low", "high"],
    extensionRunner: {
      getRegisteredCommands: () => [
        { invocationName: "hello", description: "Say hello" },
      ],
    },
    promptTemplates: [
      { name: "review", description: "Review changes", argumentHint: "[path]" },
    ],
    resourceLoader: {
      getSystemPromptSource: () => undefined,
      getAppendSystemPromptSources: () => [],
      getAgentsFiles: () => ({
        agentsFiles: [{ path: "/work/project/AGENTS.md", content: "instructions" }],
      }),
      getSkills: () => ({
        skills: [{ name: "testing", description: "Test code" }],
        diagnostics: [],
      }),
      getExtensions: () => ({
        extensions: [
          { path: "/work/project/.pi/extensions/subagent/index.ts", hidden: false },
          { path: "/work/project/.pi/extensions/tps.ts", hidden: false },
          { path: "/work/project/.pi/extensions/hidden.ts", hidden: true },
        ],
        errors: [],
      }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
    },
  } as unknown as Pi.AgentSession;
}

test("initialize advertises the implemented session lifecycle", () => {
  const signal = new AbortController().signal;
  const client = { signal } as AcpClient;
  const agent = new PiAcpAgent(client);
  const response = agent.initialize({
    protocolVersion: Acp.PROTOCOL_VERSION,
    clientCapabilities: {},
  });

  assert.equal(response.agentCapabilities?.loadSession, true);
  assert.deepEqual(response.agentCapabilities?.sessionCapabilities, {
    close: {},
    delete: {},
    fork: {},
    list: {},
    resume: {},
  });
});

test("session config options expose model and Pi-supported thinking levels", () => {
  assert.deepEqual(buildSessionConfigOptions(fakeRuntime()), [
    {
      id: "model",
      name: "Model",
      description: "Model used for subsequent Pi turns",
      category: "model",
      type: "select",
      currentValue: "provider/model",
      options: [
        {
          value: "provider/model",
          name: "provider/model",
          description: "Friendly Model",
        },
      ],
    },
    {
      id: "thinking_level",
      name: "Thinking level",
      description: "Reasoning effort used for subsequent Pi turns",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: [
        { value: "off", name: "Off" },
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
  ]);
});

test("commands include adapter commands, extensions, prompts, and skills", () => {
  assert.deepEqual(
    availableCommands(fakeRuntime()).map((command) => command.name),
    [
      "hello",
      "review",
      "skill:testing",
      "settings",
      "model",
      "scoped-models",
      "export",
      "import",
      "share",
      "copy",
      "name",
      "session",
      "changelog",
      "hotkeys",
      "fork",
      "clone",
      "tree",
      "trust",
      "login",
      "logout",
      "new",
      "compact",
      "resume",
      "reload",
      "quit",
    ],
  );
  assert.deepEqual(
    availableCommands(fakeRuntime()).find((command) => command.name === "review")?.input,
    { hint: "[path]" },
  );
});

test("startup summary mirrors Pi's compact resource presentation", () => {
  assert.equal(
    startupSummary(fakeRuntime(), "/work/project"),
    [
      "Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.",
      "[Context]\n  AGENTS.md",
      "[Skills]\n  testing",
      "[Prompts]\n  /review",
      "[Extensions]\n  subagent, tps.ts",
    ].join("\n\n"),
  );
});
