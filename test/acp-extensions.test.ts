import assert from "node:assert/strict";
import { test } from "node:test";

import * as Acp from "@agentclientprotocol/sdk";
import * as Pi from "@earendil-works/pi-coding-agent";

import {
  PiAcpAgent,
  clientPlan,
  usageUpdate,
  type AcpBackedPiExtension,
} from "../src/pi-acp-agent.ts";
import type { AcpClient } from "../src/tools.ts";

const capabilities: Acp.ClientCapabilities = {};
const signal = new AbortController().signal;

function extensionFactory(extension: Pi.InlineExtension): Pi.ExtensionFactory {
  return typeof extension === "function" ? extension : extension.factory;
}

test("with is chainable and locks ACP-backed registration at initialize", () => {
  const agent = new PiAcpAgent({ signal } as AcpClient);
  const extension: AcpBackedPiExtension = () => () => undefined;

  assert.equal(agent.with(extension), agent);
  agent.initialize({
    protocolVersion: Acp.PROTOCOL_VERSION,
    clientCapabilities: capabilities,
  });
  assert.throws(
    () => agent.with(extension),
    /must be registered before initialization/,
  );
});

test("usageUpdate emits stable context usage and deduplicates unchanged values", async () => {
  const updates: Acp.SessionUpdate[] = [];
  const handlers = new Map<string, (event: unknown, ctx: Pi.ExtensionContext) => unknown>();
  const extension = usageUpdate()({
    sessionId: "usage-session",
    clientCapabilities: capabilities,
    signal,
    update: async (update) => {
      updates.push(update);
    },
  });
  assert.equal(typeof extension, "object");
  assert.equal(typeof extension === "object" && extension.hidden, true);

  await extensionFactory(extension)({
    on(event: string, handler: (event: unknown, ctx: Pi.ExtensionContext) => unknown) {
      handlers.set(event, handler);
    },
  } as unknown as Pi.ExtensionAPI);

  const ctx = {
    getContextUsage: () => ({ tokens: 120, contextWindow: 4_096, percent: 2.9 }),
  } as unknown as Pi.ExtensionContext;
  await handlers.get("session_start")?.({}, ctx);
  await handlers.get("turn_end")?.({}, ctx);

  assert.deepEqual(updates, [
    { sessionUpdate: "usage_update", used: 120, size: 4_096 },
  ]);
});

test("clientPlan registers a full-replacement stable plan tool and replays persisted state", async () => {
  const updates: Acp.SessionUpdate[] = [];
  const appended: Array<{ customType: string; data: unknown }> = [];
  const handlers = new Map<string, (event: unknown, ctx: Pi.ExtensionContext) => unknown>();
  let tool: Pi.ToolDefinition | undefined;
  const extension = clientPlan()({
    sessionId: "plan-session",
    clientCapabilities: capabilities,
    signal,
    update: async (update) => {
      updates.push(update);
    },
  });

  await extensionFactory(extension)({
    on(event: string, handler: (event: unknown, ctx: Pi.ExtensionContext) => unknown) {
      handlers.set(event, handler);
    },
    registerTool(definition: Pi.ToolDefinition) {
      tool = definition;
    },
    appendEntry(customType: string, data: unknown) {
      appended.push({ customType, data });
    },
  } as unknown as Pi.ExtensionAPI);

  assert.equal(typeof extension, "object");
  assert.equal(typeof extension === "object" && extension.hidden, true);
  assert.equal(tool?.name, "client_plan");

  const persisted = [
    { content: "Inspect APIs", priority: "high", status: "completed" },
  ] satisfies Acp.PlanEntry[];
  const ctx = {
    sessionManager: {
      getBranch: () => [
        {
          type: "custom",
          customType: "pi-acp-client-plan",
          data: persisted,
        },
      ],
    },
  } as unknown as Pi.ExtensionContext;
  await handlers.get("session_start")?.({}, ctx);

  const replacement = [
    { content: "Implement extension", priority: "high", status: "in_progress" },
    { content: "Run checks", priority: "medium", status: "pending" },
  ] satisfies Acp.PlanEntry[];
  await tool?.execute("call-1", { entries: replacement }, signal, undefined, ctx);

  assert.deepEqual(updates, [
    { sessionUpdate: "plan", entries: persisted },
    { sessionUpdate: "plan", entries: replacement },
  ]);
  assert.deepEqual(appended, [
    { customType: "pi-acp-client-plan", data: replacement },
  ]);
  assert.equal(updates.some((update) => update.sessionUpdate === "plan_update"), false);
  assert.equal(updates.some((update) => update.sessionUpdate === "plan_removed"), false);
});
