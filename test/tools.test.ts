import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ReadTextFileRequest,
  SessionId,
  TerminalOutputResponse,
  WaitForTerminalExitResponse,
  WriteTextFileRequest,
} from "@agentclientprotocol/sdk";
import {
  AcpBashOperations,
  createDelegatedTools,
  type AcpClient,
  type AcpTerminalHandle,
} from "../src/tools.ts";

const sessionId = "session-1" as SessionId;

interface ExecutableTool {
  name: string;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    context: never,
  ): Promise<unknown>;
}

async function executeTool(
  tools: readonly { name: string }[],
  name: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const tool = tools.find((candidate) => candidate.name === name) as ExecutableTool | undefined;
  assert.ok(tool, `missing ${name} tool`);
  return tool.execute("tool-call", params, undefined, undefined, undefined as never);
}

function asConnection(fake: object): AcpClient {
  return fake as AcpClient;
}

function asTerminal(fake: object): AcpTerminalHandle {
  return fake as AcpTerminalHandle;
}

test("delegated file tools route reads, access checks, edits, and writes through ACP", async () => {
  const readRequests: ReadTextFileRequest[] = [];
  const writeRequests: WriteTextFileRequest[] = [];
  const connection = asConnection({
    async readTextFile(params: ReadTextFileRequest) {
      readRequests.push(params);
      return { content: "alpha\nbeta" };
    },
    async writeTextFile(params: WriteTextFileRequest) {
      writeRequests.push(params);
      return {};
    },
  });
  const cwd = "/virtual/project";
  const tools = createDelegatedTools({ connection, sessionId, cwd });

  await executeTool(tools, "read", { path: "note.txt" });
  await executeTool(tools, "edit", {
    path: "note.txt",
    edits: [{ oldText: "beta", newText: "gamma" }],
  });
  await executeTool(tools, "write", { path: "new.txt", content: "fresh" });

  const path = "/virtual/project/note.txt";
  assert.deepEqual(readRequests, [
    { sessionId, path, line: 1, limit: 1 },
    { sessionId, path },
    { sessionId, path, line: 1, limit: 1 },
    { sessionId, path },
  ]);
  assert.deepEqual(writeRequests, [
    { sessionId, path, content: "alpha\ngamma" },
    { sessionId, path: "/virtual/project/new.txt", content: "fresh" },
  ]);
});

test("AcpBashOperations emits only new snapshot output and returns the normal exit", async () => {
  const snapshots = ["a", "a", "abc", "bcde", "bcde"];
  let polls = 0;
  let releases = 0;
  let kills = 0;
  let resolveExit!: (status: WaitForTerminalExitResponse) => void;
  const exit = new Promise<WaitForTerminalExitResponse>((resolve) => {
    resolveExit = resolve;
  });
  const terminal = asTerminal({
    terminalId: "terminal-normal",
    async currentOutput(): Promise<TerminalOutputResponse> {
      const output = snapshots[Math.min(polls, snapshots.length - 1)] ?? "";
      polls += 1;
      if (polls === 4) {
        resolveExit({ exitCode: 7 });
      }
      return { output, truncated: false };
    },
    waitForExit: () => exit,
    async kill() {
      kills += 1;
      return {};
    },
    async release() {
      releases += 1;
    },
  });
  const createRequests: unknown[] = [];
  const connection = asConnection({
    async createTerminal(params: unknown) {
      createRequests.push(params);
      return terminal;
    },
  });
  const chunks: string[] = [];
  const operations = new AcpBashOperations({ connection, sessionId, pollIntervalMs: 1 });

  const result = await operations.exec("printf test", "/remote/work", {
    onData: (data) => chunks.push(data.toString("utf8")),
    env: { ALPHA: "one", OMITTED: undefined },
  });

  assert.deepEqual(createRequests, [
    {
      sessionId,
      command: "bash",
      args: ["-c", "printf test"],
      cwd: "/remote/work",
      env: [{ name: "ALPHA", value: "one" }],
    },
  ]);
  assert.deepEqual(chunks, ["a", "bc", "de"]);
  assert.deepEqual(result, { exitCode: 7 });
  assert.equal(kills, 0);
  assert.equal(releases, 1);
});

test("AcpBashOperations kills an aborted terminal, polls final output, and releases it", async () => {
  const controller = new AbortController();
  let outputCalls = 0;
  let kills = 0;
  let releases = 0;
  const terminal = asTerminal({
    terminalId: "terminal-aborted",
    async currentOutput(): Promise<TerminalOutputResponse> {
      outputCalls += 1;
      if (outputCalls === 1) {
        queueMicrotask(() => controller.abort());
      }
      return { output: outputCalls === 1 ? "partial" : "partial!", truncated: false };
    },
    waitForExit: () => new Promise<WaitForTerminalExitResponse>(() => {}),
    async kill() {
      kills += 1;
      return {};
    },
    async release() {
      releases += 1;
    },
  });
  const connection = asConnection({
    async createTerminal() {
      return terminal;
    },
  });
  const chunks: string[] = [];
  const operations = new AcpBashOperations({ connection, sessionId, pollIntervalMs: 1 });

  await assert.rejects(
    operations.exec("long-running", "/remote/work", {
      onData: (data) => chunks.push(data.toString("utf8")),
      signal: controller.signal,
    }),
    /aborted/,
  );

  assert.deepEqual(chunks, ["partial", "!"]);
  assert.equal(kills, 1);
  assert.equal(outputCalls, 2);
  assert.equal(releases, 1);
});

test("delegated bash attaches the created ACP terminal to its Pi tool call", async () => {
  const attached: Array<{ toolCallId: string; terminalId: string; cwd: string }> = [];
  let releases = 0;
  const terminal = asTerminal({
    terminalId: "terminal-delegated",
    async currentOutput(): Promise<TerminalOutputResponse> {
      return { output: "", truncated: false };
    },
    async waitForExit(): Promise<WaitForTerminalExitResponse> {
      return { exitCode: 0 };
    },
    async kill() {
      return {};
    },
    async release() {
      releases += 1;
    },
  });
  const connection = asConnection({
    async createTerminal() {
      return terminal;
    },
  });
  const tools = createDelegatedTools({
    connection,
    sessionId,
    cwd: "/virtual/project",
    onTerminalCreated(toolCallId, terminalId, cwd) {
      attached.push({ toolCallId, terminalId, cwd });
    },
  });

  await executeTool(tools, "bash", { command: "pwd" });

  assert.deepEqual(attached, [
    {
      toolCallId: "tool-call",
      terminalId: "terminal-delegated",
      cwd: "/virtual/project",
    },
  ]);
  assert.equal(releases, 1);
});
