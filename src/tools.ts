import { AsyncLocalStorage } from "node:async_hooks";

import {
  methods,
  type AgentContext,
  type CreateTerminalRequest,
  type EnvVariable,
  type ReadTextFileRequest,
  type ReadTextFileResponse,
  type SessionId,
  type SessionNotification,
  type TerminalOutputResponse,
  type WaitForTerminalExitResponse,
  type WriteTextFileRequest,
  type WriteTextFileResponse,
} from "@agentclientprotocol/sdk";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  type BashOperations,
  type EditOperations,
  type ReadOperations,
  type WriteOperations,
} from "@earendil-works/pi-coding-agent";

const TERMINAL_POLL_INTERVAL_MS = 100;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface AcpTerminalHandle {
  readonly terminalId: string;
  currentOutput(): Promise<TerminalOutputResponse>;
  waitForExit(): Promise<WaitForTerminalExitResponse>;
  kill(): Promise<unknown>;
  release(): Promise<unknown>;
}

export interface AcpClient {
  readonly signal: AbortSignal;
  sessionUpdate(params: SessionNotification): Promise<void>;
  readTextFile(params: ReadTextFileRequest): Promise<ReadTextFileResponse>;
  writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse>;
  createTerminal(params: CreateTerminalRequest): Promise<AcpTerminalHandle>;
}

export function createAcpClient(context: AgentContext, signal: AbortSignal): AcpClient {
  return {
    signal,
    sessionUpdate: (params) => context.notify(methods.client.session.update, params),
    readTextFile: (params) => context.request(methods.client.fs.readTextFile, params),
    writeTextFile: (params) => context.request(methods.client.fs.writeTextFile, params),
    async createTerminal(params) {
      const { terminalId } = await context.request(methods.client.terminal.create, params);
      const terminalParams = { sessionId: params.sessionId, terminalId };
      return {
        terminalId,
        currentOutput: () => context.request(methods.client.terminal.output, terminalParams),
        waitForExit: () => context.request(methods.client.terminal.waitForExit, terminalParams),
        kill: () => context.request(methods.client.terminal.kill, terminalParams),
        release: () => context.request(methods.client.terminal.release, terminalParams),
      };
    },
  };
}

export interface AcpToolContext {
  connection: AcpClient;
  sessionId: SessionId;
  cwd: string;
  onTerminalCreated?: (
    toolCallId: string,
    terminalId: string,
    cwd: string,
  ) => void | Promise<void>;
}

interface AcpBashOperationsOptions {
  connection: AcpClient;
  sessionId: SessionId;
  pollIntervalMs?: number;
  getToolCallId?: () => string | undefined;
  onTerminalCreated?: (
    toolCallId: string,
    terminalId: string,
    cwd: string,
  ) => void | Promise<void>;
}

/**
 * Pi's bash backend implemented with ACP terminals.
 *
 * ACP terminal output is a snapshot, while Pi expects chunks. The implementation
 * therefore polls and forwards only the portion not present in the preceding
 * snapshot. It also copes with a client truncating the beginning of a snapshot
 * by finding the overlap between the old suffix and new prefix.
 */
export class AcpBashOperations implements BashOperations {
  readonly #connection: AcpClient;
  readonly #sessionId: SessionId;
  readonly #pollIntervalMs: number;
  readonly #getToolCallId: (() => string | undefined) | undefined;
  readonly #onTerminalCreated:
    | ((toolCallId: string, terminalId: string, cwd: string) => void | Promise<void>)
    | undefined;

  constructor({
    connection,
    sessionId,
    pollIntervalMs = TERMINAL_POLL_INTERVAL_MS,
    getToolCallId,
    onTerminalCreated,
  }: AcpBashOperationsOptions) {
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new Error("Terminal poll interval must be a positive finite number");
    }

    this.#connection = connection;
    this.#sessionId = sessionId;
    this.#pollIntervalMs = pollIntervalMs;
    this.#getToolCallId = getToolCallId;
    this.#onTerminalCreated = onTerminalCreated;
  }

  async exec(
    command: string,
    cwd: string,
    options: {
      onData: (data: Buffer) => void;
      signal?: AbortSignal;
      timeout?: number;
      env?: NodeJS.ProcessEnv;
    },
  ): Promise<{ exitCode: number | null }> {
    const { onData, signal, timeout, env } = options;
    const timeoutMs = resolveTimeoutMs(timeout);

    if (signal?.aborted) {
      throw new Error("aborted");
    }

    const terminal = await this.#connection.createTerminal({
      sessionId: this.#sessionId,
      command: "bash",
      args: ["-c", command],
      cwd,
      ...(env === undefined ? {} : { env: toAcpEnvironment(env) }),
    });

    let failure: unknown;
    try {
      const toolCallId = this.#getToolCallId?.();
      if (toolCallId !== undefined && this.#onTerminalCreated !== undefined) {
        // Publish the terminal reference before execution can finish and release
        // the terminal. ACP clients retain an already-attached terminal after release.
        await this.#onTerminalCreated(toolCallId, terminal.terminalId, cwd);
      }
      return await this.#runTerminal(terminal, onData, signal, timeout, timeoutMs);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      // Do not let a cleanup failure hide the reason command execution failed.
      try {
        await terminal.release();
      } catch (releaseError) {
        if (failure === undefined) {
          throw releaseError;
        }
      }
    }
  }

  async #runTerminal(
    terminal: AcpTerminalHandle,
    onData: (data: Buffer) => void,
    signal: AbortSignal | undefined,
    timeout: number | undefined,
    timeoutMs: number | undefined,
  ): Promise<{ exitCode: number | null }> {
    let previousOutput = "";
    let requestedStop: "aborted" | `timeout:${number}` | undefined;
    let resolveStop!: () => void;
    const stopRequested = new Promise<void>((resolve) => {
      resolveStop = resolve;
    });

    const requestStop = (reason: "aborted" | `timeout:${number}`): void => {
      if (requestedStop === undefined) {
        requestedStop = reason;
        resolveStop();
      }
    };
    const onAbort = (): void => requestStop("aborted");

    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
    }

    const timeoutHandle =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => requestStop(`timeout:${String(timeout)}` as `timeout:${number}`), timeoutMs);

    const emitSnapshot = (snapshot: TerminalOutputResponse): void => {
      const output = snapshot.output;
      if (output === previousOutput) {
        return;
      }

      const overlap = output.startsWith(previousOutput)
        ? previousOutput.length
        : longestSuffixPrefixOverlap(previousOutput, output);
      const newOutput = output.slice(overlap);
      previousOutput = output;
      if (newOutput.length > 0) {
        onData(Buffer.from(newOutput, "utf8"));
      }
    };

    const poll = async (): Promise<void> => {
      emitSnapshot(await terminal.currentOutput());
    };

    // Convert rejection to a value immediately so a wait request that fails
    // while an output poll or cancellation is in progress cannot become an
    // unhandled rejection.
    const exit = terminal.waitForExit().then(
      (status) => ({ kind: "exit" as const, status }),
      (error: unknown) => ({ kind: "exit_error" as const, error }),
    );
    const stop = stopRequested.then(() => ({ kind: "stop" as const }));

    try {
      for (;;) {
        if (requestedStop !== undefined) {
          await terminal.kill();
          // A post-kill snapshot normally contains the last output produced by
          // the process. If the client cannot provide it, cancellation remains
          // the primary result and release still runs in the caller's finally.
          try {
            await poll();
          } catch {
            // Best effort only after cancellation/timeout.
          }
          throw new Error(requestedStop);
        }

        await poll();

        const result = await Promise.race([
          exit,
          stop,
          delay(this.#pollIntervalMs).then(() => ({ kind: "poll" as const })),
        ]);

        if (result.kind === "poll") {
          continue;
        }
        if (result.kind === "stop") {
          continue;
        }
        if (result.kind === "exit_error") {
          throw result.error;
        }

        // Fetch once more after observing exit so output written between the
        // last poll and process termination is not lost.
        await poll();
        if (requestedStop !== undefined) {
          continue;
        }
        return { exitCode: result.status.exitCode ?? null };
      }
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Create Pi's standard read/bash/edit/write tools with every model-invoked I/O
 * operation delegated to the ACP client.
 */
export function createDelegatedTools({
  connection,
  sessionId,
  cwd,
  onTerminalCreated,
}: AcpToolContext) {
  const readFile = async (absolutePath: string): Promise<Buffer> => {
    const response = await connection.readTextFile({
      sessionId,
      path: absolutePath,
    });
    return Buffer.from(response.content, "utf8");
  };

  const access = async (absolutePath: string): Promise<void> => {
    // ACP has no access/stat request. A one-line read performs the existence and
    // readability check without touching the agent process's local filesystem.
    await connection.readTextFile({
      sessionId,
      path: absolutePath,
      line: 1,
      limit: 1,
    });
  };

  const writeFile = async (absolutePath: string, content: string): Promise<void> => {
    await connection.writeTextFile({
      sessionId,
      path: absolutePath,
      content,
    });
  };

  const readOperations: ReadOperations = { readFile, access };
  const editOperations: EditOperations = { readFile, writeFile, access };
  const writeOperations: WriteOperations = {
    writeFile,
    // ACP v1 has no mkdir operation. The write itself remains delegated; the
    // client decides whether it can create missing parent directories.
    mkdir: async () => {},
  };
  // Pi passes the tool-call id to the tool definition but not to BashOperations.
  // Keep it scoped to the current async execution so the ACP terminal created by
  // the backend can be attached to the correct (possibly parallel) tool call.
  const activeBashToolCall = new AsyncLocalStorage<string>();
  const bashOperations = new AcpBashOperations({
    connection,
    sessionId,
    getToolCallId: () => activeBashToolCall.getStore(),
    ...(onTerminalCreated === undefined ? {} : { onTerminalCreated }),
  });
  const bashDefinition = createBashToolDefinition(cwd, { operations: bashOperations });
  const delegatedBashDefinition = {
    ...bashDefinition,
    execute: (...args: Parameters<typeof bashDefinition.execute>) =>
      activeBashToolCall.run(args[0], () => bashDefinition.execute(...args)),
  };

  return [
    defineTool(
      createReadToolDefinition(cwd, {
        operations: readOperations,
        // ACP v1 exposes text reads only, so never interpret their UTF-8 payload
        // as locally detected image bytes.
        autoResizeImages: false,
      }),
    ),
    defineTool(delegatedBashDefinition),
    defineTool(createEditToolDefinition(cwd, { operations: editOperations })),
    defineTool(createWriteToolDefinition(cwd, { operations: writeOperations })),
  ];
}

/** Descriptive alias for callers that prefer ACP naming. */
export const createAcpTools = createDelegatedTools;

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
  if (timeout === undefined) {
    return undefined;
  }
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("Invalid timeout: must be a finite number of seconds");
  }

  const timeoutMs = timeout * 1_000;
  if (timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMER_DELAY_MS / 1_000} seconds`);
  }
  return timeoutMs;
}

function toAcpEnvironment(environment: NodeJS.ProcessEnv): EnvVariable[] {
  const result: EnvVariable[] = [];
  for (const [name, value] of Object.entries(environment)) {
    if (value !== undefined) {
      result.push({ name, value });
    }
  }
  return result;
}

/** Return the UTF-16 length shared by the old suffix and new prefix. */
function longestSuffixPrefixOverlap(previous: string, current: string): number {
  if (previous.length === 0 || current.length === 0) {
    return 0;
  }

  // KMP prefix table for `current`, then feed only the longest relevant suffix
  // of `previous`. This stays linear even for highly repetitive terminal output.
  const prefix = new Array<number>(current.length).fill(0);
  for (let index = 1, matched = 0; index < current.length; index += 1) {
    const character = current[index];
    while (matched > 0 && character !== current[matched]) {
      matched = prefix[matched - 1] ?? 0;
    }
    if (character === current[matched]) {
      matched += 1;
    }
    prefix[index] = matched;
  }

  let matched = 0;
  const start = Math.max(0, previous.length - current.length);
  for (let index = start; index < previous.length; index += 1) {
    const character = previous[index];
    while (matched > 0 && character !== current[matched]) {
      matched = prefix[matched - 1] ?? 0;
    }
    if (character === current[matched]) {
      matched += 1;
    }
    if (matched === current.length && index < previous.length - 1) {
      matched = prefix[matched - 1] ?? 0;
    }
  }
  return matched;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
