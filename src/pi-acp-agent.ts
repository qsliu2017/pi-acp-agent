import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";

import {
  PROTOCOL_VERSION,
  type Agent,
  type AgentSideConnection,
  type AuthenticateRequest,
  type AuthenticateResponse,
  type CancelNotification,
  type ClientCapabilities,
  type ContentBlock,
  type InitializeRequest,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type SessionUpdate,
  type ToolCallContent,
  type ToolKind,
} from "@agentclientprotocol/sdk";
import {
  createAgentSession,
  SessionManager,
  type AgentSession,
  type AgentSessionEvent,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import { createDelegatedTools } from "./tools.js";

interface ActivePrompt {
  cancelled: boolean;
  error?: Error;
  stopReason: PromptResponse["stopReason"];
}

interface ManagedSession {
  readonly cwd: string;
  readonly runtime: AgentSession;
  unsubscribe: () => void;
  activePrompt: ActivePrompt | undefined;
  notifications: Promise<void>;
  disposed: boolean;
}

/**
 * ACP v1 lifecycle and protocol translation for an embedded Pi session.
 *
 * Each ACP session owns an independently persisted Pi session. Pi's built-in
 * filesystem and shell tools are disabled: all workspace access is provided by
 * the delegated ACP tools from tools.ts.
 */
export class PiAcpAgent implements Agent {
  private readonly sessions = new Map<string, ManagedSession>();
  private clientCapabilities: ClientCapabilities | undefined;
  private disposePromise?: Promise<void>;

  constructor(private readonly connection: AgentSideConnection) {}

  initialize(params: InitializeRequest): InitializeResponse {
    this.clientCapabilities = params.clientCapabilities ?? {};
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: {
          image: true,
          embeddedContext: true,
        },
      },
      agentInfo: {
        name: "pi-acp-agent",
        version: "0.0.0",
      },
    };
  }

  authenticate(_params: AuthenticateRequest): AuthenticateResponse {
    return {};
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    this.throwIfDisposed();

    if (!isAbsolute(params.cwd)) {
      throw new Error(`Session cwd must be absolute: ${params.cwd}`);
    }
    this.requireDelegationCapabilities();
    if (params.mcpServers.length > 0) {
      throw new Error("MCP servers are not supported by this agent yet");
    }
    if ((params.additionalDirectories?.length ?? 0) > 0) {
      throw new Error("Additional workspace directories are not supported yet");
    }

    const sessionId = randomUUID();
    // Pi's createCodingTools preserves each tool's concrete schema, while the
    // session option currently exposes a homogeneous ToolDefinition array.
    const delegatedTools = createDelegatedTools({
      connection: this.connection,
      sessionId,
      cwd: params.cwd,
    }) as ToolDefinition<any, any, any>[];
    const sessionManager = SessionManager.create(params.cwd);
    const { session: runtime } = await createAgentSession({
      cwd: params.cwd,
      sessionManager,
      customTools: delegatedTools,
      // Suppress Pi's local read/bash/edit/write implementations. The explicit
      // allowlist also prevents optional extension tools from being activated.
      noTools: "builtin",
      tools: delegatedTools.map((tool) => tool.name),
    });

    // The connection can close while Pi is asynchronously discovering its
    // configuration. Do not leak a runtime created after disposal began.
    if (this.disposePromise !== undefined || this.connection.signal.aborted) {
      runtime.dispose();
      throw new Error("The ACP connection closed while creating the session");
    }

    const managed: ManagedSession = {
      cwd: params.cwd,
      runtime,
      unsubscribe: () => undefined,
      activePrompt: undefined,
      notifications: Promise.resolve(),
      disposed: false,
    };
    try {
      await runtime.bindExtensions({
        mode: "print",
        onError: (error) => {
          process.stderr.write(
            `pi-acp-agent: extension error (${error.extensionPath}): ${error.error}\n`,
          );
        },
      });
    } catch (error) {
      runtime.dispose();
      throw error;
    }
    if (this.disposePromise !== undefined || this.connection.signal.aborted) {
      runtime.dispose();
      throw new Error("The ACP connection closed while binding the session");
    }
    managed.unsubscribe = runtime.subscribe((event) => {
      this.translateEvent(sessionId, managed, event);
    });
    this.sessions.set(sessionId, managed);

    return { sessionId };
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const managed = this.getSession(params.sessionId);
    if (managed.activePrompt !== undefined || managed.runtime.isStreaming) {
      throw new Error(`Session ${params.sessionId} is already processing a prompt`);
    }

    const { text, images } = convertPrompt(params.prompt);
    const active: ActivePrompt = {
      cancelled: false,
      stopReason: "end_turn",
    };
    managed.activePrompt = active;

    try {
      await managed.runtime.prompt(text, {
        images,
        source: "rpc",
      });
      await managed.notifications;

      if (active.cancelled || active.stopReason === "cancelled") {
        return { stopReason: "cancelled" };
      }
      if (active.error !== undefined) {
        throw active.error;
      }
      return { stopReason: active.stopReason };
    } catch (error) {
      if (active.cancelled || this.connection.signal.aborted) {
        return { stopReason: "cancelled" };
      }
      throw error;
    } finally {
      // Flush updates emitted immediately before completion/cancellation before
      // the prompt response is allowed onto the wire.
      await managed.notifications;
      if (managed.activePrompt === active) {
        managed.activePrompt = undefined;
      }
    }
  }

  async cancel(params: CancelNotification): Promise<void> {
    const managed = this.sessions.get(params.sessionId);
    if (managed === undefined || managed.disposed) return;

    if (managed.activePrompt !== undefined) {
      managed.activePrompt.cancelled = true;
      managed.activePrompt.stopReason = "cancelled";
    }
    await managed.runtime.abort();
  }

  /** Abort and release every embedded Pi runtime owned by this connection. */
  dispose(): Promise<void> {
    this.disposePromise ??= Promise.all(
      [...this.sessions.values()].map(async (managed) => {
        if (managed.disposed) return;
        managed.disposed = true;
        if (managed.activePrompt !== undefined) {
          managed.activePrompt.cancelled = true;
          managed.activePrompt.stopReason = "cancelled";
        }
        try {
          await managed.runtime.abort();
        } finally {
          managed.unsubscribe();
          managed.runtime.dispose();
        }
      }),
    ).then(() => {
      this.sessions.clear();
    });
    return this.disposePromise;
  }

  private translateEvent(
    sessionId: string,
    managed: ManagedSession,
    event: AgentSessionEvent,
  ): void {
    switch (event.type) {
      case "message_update": {
        const delta = event.assistantMessageEvent;
        const messageId = getMessageId(sessionId, event.message);
        if (delta.type === "text_delta") {
          this.enqueueUpdate(managed, sessionId, {
            sessionUpdate: "agent_message_chunk",
            messageId,
            content: { type: "text", text: delta.delta },
          });
        } else if (delta.type === "thinking_delta") {
          this.enqueueUpdate(managed, sessionId, {
            sessionUpdate: "agent_thought_chunk",
            messageId,
            content: { type: "text", text: delta.delta },
          });
        } else if (delta.type === "done" && delta.reason === "length") {
          if (managed.activePrompt !== undefined) {
            managed.activePrompt.stopReason = "max_tokens";
          }
        } else if (delta.type === "error") {
          const active = managed.activePrompt;
          if (active !== undefined) {
            if (delta.reason === "aborted") {
              active.stopReason = "cancelled";
            } else {
              active.error = new Error(
                delta.error.errorMessage ?? "The model request failed",
              );
            }
          }
        }
        break;
      }
      case "tool_execution_start":
        this.enqueueUpdate(managed, sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: event.toolCallId,
          title: toolTitle(event.toolName),
          kind: toolKind(event.toolName),
          status: "in_progress",
          rawInput: event.args,
        });
        break;
      case "tool_execution_update": {
        const content = toolResultContent(event.partialResult);
        this.enqueueUpdate(managed, sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: event.toolCallId,
          status: "in_progress",
          ...(content === undefined ? {} : { content }),
          rawOutput: event.partialResult,
        });
        break;
      }
      case "tool_execution_end": {
        const content = toolResultContent(event.result);
        this.enqueueUpdate(managed, sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: event.toolCallId,
          status: event.isError ? "failed" : "completed",
          ...(content === undefined ? {} : { content }),
          rawOutput: event.result,
        });
        break;
      }
    }
  }

  private enqueueUpdate(
    managed: ManagedSession,
    sessionId: string,
    update: SessionUpdate,
  ): void {
    managed.notifications = managed.notifications
      .then(async () => {
        if (!managed.disposed && !this.connection.signal.aborted) {
          await this.connection.sessionUpdate({ sessionId, update });
        }
      })
      .catch((error: unknown) => {
        if (!this.connection.signal.aborted) {
          process.stderr.write(
            `pi-acp-agent: failed to send session update: ${errorMessage(error)}\n`,
          );
        }
      });
  }

  private requireDelegationCapabilities(): void {
    const capabilities = this.clientCapabilities;
    if (capabilities === undefined) {
      throw new Error("ACP initialize must complete before creating a session");
    }

    const missing: string[] = [];
    if (capabilities.fs?.readTextFile !== true) missing.push("fs.readTextFile");
    if (capabilities.fs?.writeTextFile !== true) missing.push("fs.writeTextFile");
    if (capabilities.terminal !== true) missing.push("terminal");
    if (missing.length > 0) {
      throw new Error(`ACP client is missing required capabilities: ${missing.join(", ")}`);
    }
  }

  private getSession(sessionId: string): ManagedSession {
    this.throwIfDisposed();
    const managed = this.sessions.get(sessionId);
    if (managed === undefined || managed.disposed) {
      throw new Error(`Session ${sessionId} not found`);
    }
    return managed;
  }

  private throwIfDisposed(): void {
    if (this.disposePromise !== undefined || this.connection.signal.aborted) {
      throw new Error("The ACP connection is closed");
    }
  }
}

function convertPrompt(prompt: ContentBlock[]): {
  text: string;
  images: Array<{ type: "image"; data: string; mimeType: string }>;
} {
  const text: string[] = [];
  const images: Array<{ type: "image"; data: string; mimeType: string }> = [];

  for (const block of prompt) {
    switch (block.type) {
      case "text":
        text.push(block.text);
        break;
      case "image":
        images.push({ type: "image", data: block.data, mimeType: block.mimeType });
        break;
      case "resource_link":
        text.push(`[Resource: ${block.name}](${block.uri})`);
        break;
      case "resource":
        if ("text" in block.resource) {
          text.push(
            `<resource uri="${block.resource.uri}">\n${block.resource.text}\n</resource>`,
          );
        } else {
          text.push(`[Binary resource: ${block.resource.uri}]`);
        }
        break;
      case "audio":
        throw new Error("Audio prompt content is not supported");
    }
  }

  return {
    text: text.join("\n\n") || (images.length > 0 ? "Please analyze the attached image." : ""),
    images,
  };
}

function getMessageId(
  sessionId: string,
  message: { timestamp?: number; responseId?: string },
): string {
  return `${sessionId}:${message.responseId ?? message.timestamp ?? "assistant"}`;
}

function toolKind(name: string): ToolKind {
  switch (name.toLowerCase()) {
    case "read":
    case "read_file":
      return "read";
    case "edit":
    case "write":
    case "write_file":
      return "edit";
    case "delete":
    case "delete_file":
      return "delete";
    case "move":
    case "move_file":
      return "move";
    case "grep":
    case "find":
    case "ls":
    case "search":
      return "search";
    case "bash":
    case "terminal":
    case "execute":
      return "execute";
    case "fetch":
      return "fetch";
    default:
      return "other";
  }
}

function toolTitle(name: string): string {
  const words = name.replaceAll(/[_-]+/g, " ").trim();
  return words.length === 0
    ? "Running tool"
    : `${words[0]?.toUpperCase()}${words.slice(1)}`;
}

function toolResultContent(value: unknown): ToolCallContent[] | undefined {
  if (typeof value !== "object" || value === null || !("content" in value)) {
    return undefined;
  }
  const content = (value as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;

  const result: ToolCallContent[] = [];
  for (const item of content) {
    if (typeof item !== "object" || item === null || !("type" in item)) continue;
    const candidate = item as Record<string, unknown>;
    if (candidate.type === "text" && typeof candidate.text === "string") {
      result.push({
        type: "content",
        content: { type: "text", text: candidate.text },
      });
    } else if (
      candidate.type === "image" &&
      typeof candidate.data === "string" &&
      typeof candidate.mimeType === "string"
    ) {
      result.push({
        type: "content",
        content: {
          type: "image",
          data: candidate.data,
          mimeType: candidate.mimeType,
        },
      });
    }
  }
  return result.length > 0 ? result : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
