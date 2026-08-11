import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

import * as Acp from "@agentclientprotocol/sdk";
import * as Pi from "@earendil-works/pi-coding-agent";

import { createDelegatedTools, type AcpClient } from "./tools.js";

interface ActivePrompt {
  cancelled: boolean;
  error?: Error;
  stopReason: Acp.PromptResponse["stopReason"];
}

interface ManagedSession {
  readonly cwd: string;
  readonly runtime: Pi.AgentSession;
  unsubscribe: () => void;
  activePrompt: ActivePrompt | undefined;
  notifications: Promise<void>;
  configSignature: string;
  configMutation: boolean;
  disposed: boolean;
}

/**
 * ACP v1 lifecycle and protocol translation for an embedded Pi session.
 *
 * Each ACP session owns an independently persisted Pi session. Pi's built-in
 * filesystem and shell tools are disabled: all workspace access is provided by
 * the delegated ACP tools from tools.ts.
 */
export class PiAcpAgent implements Acp.Agent {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly sessionOpens = new Map<string, Promise<ManagedSession>>();
  private clientCapabilities: Acp.ClientCapabilities | undefined;
  private disposePromise?: Promise<void>;

  constructor(private readonly connection: AcpClient) {}

  initialize(params: Acp.InitializeRequest): Acp.InitializeResponse {
    this.clientCapabilities = params.clientCapabilities ?? {};
    return {
      protocolVersion: Acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: true,
          embeddedContext: true,
        },
        sessionCapabilities: {
          close: {},
          delete: {},
          fork: {},
          list: {},
          resume: {},
        },
      },
      agentInfo: {
        name: "pi-acp-agent",
        version: "0.0.0",
      },
    };
  }

  authenticate(_params: Acp.AuthenticateRequest): Acp.AuthenticateResponse {
    return {};
  }

  async newSession(params: Acp.NewSessionRequest): Promise<Acp.NewSessionResponse> {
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

    const sessionManager = Pi.SessionManager.create(params.cwd);
    const sessionId = sessionManager.getSessionId();
    const managed = await this.createManagedSession(sessionId, params.cwd, sessionManager);
    this.scheduleSessionReady(sessionId, managed);
    return { sessionId, configOptions: buildSessionConfigOptions(managed.runtime) };
  }

  async loadSession(params: Acp.LoadSessionRequest): Promise<Acp.LoadSessionResponse> {
    const managed = await this.openSession(params, true);
    return { configOptions: buildSessionConfigOptions(managed.runtime) };
  }

  async resumeSession(params: Acp.ResumeSessionRequest): Promise<Acp.ResumeSessionResponse> {
    const managed = await this.openSession(params, false);
    return { configOptions: buildSessionConfigOptions(managed.runtime) };
  }

  async listSessions(params: Acp.ListSessionsRequest): Promise<Acp.ListSessionsResponse> {
    this.throwIfDisposed();
    if (params.cursor != null) {
      throw new Error("This agent returned no session cursor; a cursor must not be supplied");
    }
    if (params.cwd != null && !isAbsolute(params.cwd)) {
      throw new Error(`Session cwd must be absolute: ${params.cwd}`);
    }
    const sessions = (params.cwd == null
      ? await Pi.SessionManager.listAll()
      : await Pi.SessionManager.list(params.cwd))
      .filter((session) => isAbsolute(session.cwd))
      .sort((left, right) => right.modified.getTime() - left.modified.getTime());
    return {
      sessions: sessions.map((session) => {
        const title = session.name || conciseTitle(session.firstMessage);
        return {
          sessionId: session.id,
          cwd: session.cwd || params.cwd || dirname(session.path),
          ...(title === undefined ? {} : { title }),
          updatedAt: session.modified.toISOString(),
        };
      }),
    };
  }

  async closeSession(params: Acp.CloseSessionRequest): Promise<Acp.CloseSessionResponse> {
    const opening = this.sessionOpens.get(params.sessionId);
    const managed = this.sessions.get(params.sessionId) ??
      (opening === undefined ? undefined : await opening.catch(() => undefined));
    if (managed !== undefined) await this.disposeSession(params.sessionId, managed);
    return {};
  }

  async deleteSession(params: Acp.DeleteSessionRequest): Promise<Acp.DeleteSessionResponse> {
    this.throwIfDisposed();
    const opening = this.sessionOpens.get(params.sessionId);
    const active = this.sessions.get(params.sessionId) ??
      (opening === undefined ? undefined : await opening.catch(() => undefined));
    const activePath = active?.runtime.sessionFile;
    if (active !== undefined) await this.disposeSession(params.sessionId, active);
    const info = activePath === undefined
      ? await this.findPersistedSession(params.sessionId)
      : undefined;
    const sessionPath = activePath ?? info?.path;
    if (sessionPath === undefined) return {};
    await rm(sessionPath, { force: true });
    return {};
  }

  async forkSession(params: Acp.ForkSessionRequest): Promise<Acp.ForkSessionResponse> {
    this.throwIfDisposed();
    this.validateSessionSetup(params.cwd, params.mcpServers ?? [], params.additionalDirectories);
    const source = await this.findPersistedSession(params.sessionId);
    if (source === undefined) throw Acp.RequestError.resourceNotFound(params.sessionId);
    const manager = Pi.SessionManager.forkFrom(source.path, params.cwd);
    const sessionId = manager.getSessionId();
    const managed = await this.createManagedSession(sessionId, params.cwd, manager);
    this.scheduleSessionReady(sessionId, managed);
    return { sessionId, configOptions: buildSessionConfigOptions(managed.runtime) };
  }

  async setSessionConfigOption(
    params: Acp.SetSessionConfigOptionRequest,
  ): Promise<Acp.SetSessionConfigOptionResponse> {
    const managed = this.getSession(params.sessionId);
    if (managed.activePrompt !== undefined || !managed.runtime.isIdle) {
      throw new Error("Session configuration cannot change while Pi is busy");
    }
    managed.configMutation = true;
    try {
      if (params.configId === MODEL_CONFIG_ID) {
        if (typeof params.value !== "string") throw new Error("Model must be a string");
        const currentValue = modelValue(managed.runtime.model);
        if (params.value !== currentValue) {
          const model = managed.runtime.modelRuntime
            .getAvailableSnapshot()
            .find((candidate) => modelValue(candidate) === params.value);
          if (model === undefined) throw new Error(`Unknown or unavailable model: ${params.value}`);
          await managed.runtime.setModel(model);
        }
      } else if (params.configId === THINKING_CONFIG_ID) {
        if (typeof params.value !== "string") throw new Error("Thinking level must be a string");
        const levels = managed.runtime.getAvailableThinkingLevels() as readonly string[];
        if (!levels.includes(params.value)) {
          throw new Error(`Unsupported thinking level: ${params.value}`);
        }
        managed.runtime.setThinkingLevel(
          params.value as Parameters<typeof managed.runtime.setThinkingLevel>[0],
        );
      } else {
        throw new Error(`Unknown session config option: ${params.configId}`);
      }
      const configOptions = buildSessionConfigOptions(managed.runtime);
      managed.configSignature = JSON.stringify(configOptions);
      return { configOptions };
    } finally {
      managed.configMutation = false;
    }
  }

  async prompt(params: Acp.PromptRequest): Promise<Acp.PromptResponse> {
    const managed = this.getSession(params.sessionId);
    if (managed.activePrompt !== undefined || !managed.runtime.isIdle) {
      throw new Error(`Session ${params.sessionId} is already processing a prompt`);
    }

    const command = adapterCommand(params.prompt);
    if (command !== undefined) {
      const active: ActivePrompt = { cancelled: false, stopReason: "end_turn" };
      managed.activePrompt = active;
      try {
        await this.executeAdapterCommand(params.sessionId, managed, command);
        return { stopReason: active.cancelled ? "cancelled" : "end_turn" };
      } catch (error) {
        if (active.cancelled || this.connection.signal.aborted) {
          return { stopReason: "cancelled" };
        }
        throw error;
      } finally {
        await managed.notifications;
        if (managed.activePrompt === active) managed.activePrompt = undefined;
      }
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
      await this.publishConfigOptionsIfChanged(params.sessionId, managed);
      if (text.trimStart().startsWith("/")) {
        await this.publishAvailableCommands(params.sessionId, managed);
      }
    }
  }

  async cancel(params: Acp.CancelNotification): Promise<void> {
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
      [...this.sessions].map(([sessionId, managed]) => this.disposeSession(sessionId, managed)),
    ).then(() => undefined);
    return this.disposePromise;
  }

  private async createManagedSession(
    sessionId: string,
    cwd: string,
    sessionManager: Pi.SessionManager,
  ): Promise<ManagedSession> {
    if (this.sessions.has(sessionId)) throw new Error(`Session ${sessionId} is already active`);
    const delegatedTools = createDelegatedTools({
      connection: this.connection,
      sessionId,
      cwd,
      onTerminalCreated: async (toolCallId, terminalId) => {
        const current = this.sessions.get(sessionId);
        if (current === undefined || current.disposed || this.connection.signal.aborted) {
          throw new Error("The ACP session closed before its terminal could be attached");
        }
        await this.enqueueUpdate(current, sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId,
          content: [{ type: "terminal", terminalId }],
        });
      },
    }) as Pi.ToolDefinition<any, any, any>[];
    const { session: runtime } = await Pi.createAgentSession({
      cwd,
      sessionManager,
      customTools: delegatedTools,
      noTools: "builtin",
      tools: delegatedTools.map((tool) => tool.name),
    });
    if (this.disposePromise !== undefined || this.connection.signal.aborted) {
      runtime.dispose();
      throw new Error("The ACP connection closed while creating the session");
    }
    const managed: ManagedSession = {
      cwd,
      runtime,
      unsubscribe: () => undefined,
      activePrompt: undefined,
      notifications: Promise.resolve(),
      configSignature: "",
      configMutation: false,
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
    managed.configSignature = JSON.stringify(buildSessionConfigOptions(runtime));
    managed.unsubscribe = runtime.subscribe((event) => this.translateEvent(sessionId, managed, event));
    this.sessions.set(sessionId, managed);
    return managed;
  }

  private async openSession(
    params: Acp.LoadSessionRequest | Acp.ResumeSessionRequest,
    replay: boolean,
  ): Promise<ManagedSession> {
    this.throwIfDisposed();
    this.requireDelegationCapabilities();
    this.validateSessionSetup(params.cwd, params.mcpServers ?? [], params.additionalDirectories);
    let managed = this.sessions.get(params.sessionId);
    if (managed !== undefined && managed.cwd !== params.cwd) {
      throw new Error(`Session ${params.sessionId} belongs to ${managed.cwd}, not ${params.cwd}`);
    }
    if (managed === undefined) {
      let opening = this.sessionOpens.get(params.sessionId);
      if (opening === undefined) {
        opening = this.openPersistedSession(params.sessionId, params.cwd);
        this.sessionOpens.set(params.sessionId, opening);
        void opening.finally(() => {
          if (this.sessionOpens.get(params.sessionId) === opening) {
            this.sessionOpens.delete(params.sessionId);
          }
        }).catch(() => undefined);
      }
      managed = await opening;
      if (managed.cwd !== params.cwd) {
        throw new Error(`Session ${params.sessionId} belongs to ${managed.cwd}, not ${params.cwd}`);
      }
    }
    if (replay) await this.replayHistory(params.sessionId, managed);
    this.scheduleSessionReady(params.sessionId, managed);
    return managed;
  }

  private async openPersistedSession(sessionId: string, cwd: string): Promise<ManagedSession> {
    const info = await this.findPersistedSession(sessionId);
    if (info === undefined) throw Acp.RequestError.resourceNotFound(sessionId);
    if (info.cwd && resolve(info.cwd) !== resolve(cwd)) {
      throw new Error(`Session ${sessionId} belongs to ${info.cwd}, not ${cwd}`);
    }
    const manager = Pi.SessionManager.open(info.path, undefined, cwd);
    if (manager.getSessionId() !== sessionId) {
      throw new Error(`Persisted session ${sessionId} has an inconsistent ID`);
    }
    return this.createManagedSession(sessionId, cwd, manager);
  }

  private validateSessionSetup(
    cwd: string,
    mcpServers: readonly Acp.McpServer[],
    additionalDirectories: readonly string[] | null | undefined,
  ): void {
    if (!isAbsolute(cwd)) throw new Error(`Session cwd must be absolute: ${cwd}`);
    if (mcpServers.length > 0) throw new Error("MCP servers are not supported by this agent yet");
    if ((additionalDirectories?.length ?? 0) > 0) {
      throw new Error("Additional workspace directories are not supported yet");
    }
  }

  private async findPersistedSession(sessionId: string): Promise<Pi.SessionInfo | undefined> {
    const sessions = await Pi.SessionManager.listAll();
    return sessions.find((session) => session.id === sessionId);
  }

  private async disposeSession(sessionId: string, managed: ManagedSession): Promise<void> {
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
      if (this.sessions.get(sessionId) === managed) this.sessions.delete(sessionId);
    }
  }

  private async executeAdapterCommand(
    sessionId: string,
    managed: ManagedSession,
    command: { name: string; args: string },
  ): Promise<void> {
    switch (command.name) {
      case "model": {
        if (!command.args) {
          const choices = managed.runtime.modelRuntime
            .getAvailableSnapshot()
            .map((model) => modelValue(model));
          await this.publishCommandOutput(
            sessionId,
            managed,
            `Current model: ${modelValue(managed.runtime.model) || "none"}\nAvailable models: ${choices.join(", ") || "none"}`,
          );
          break;
        }
        const resolved = Pi.resolveCliModel({
          cliModel: command.args,
          modelRuntime: managed.runtime.modelRuntime,
        });
        if (resolved.error !== undefined) throw new Error(resolved.error);
        if (resolved.model === undefined) throw new Error(`No model matched: ${command.args}`);
        await managed.runtime.setModel(resolved.model);
        if (resolved.thinkingLevel !== undefined) {
          managed.runtime.setThinkingLevel(resolved.thinkingLevel);
        }
        await this.publishCommandOutput(
          sessionId,
          managed,
          `Model set to ${modelValue(resolved.model)}.${resolved.warning === undefined ? "" : `\n${resolved.warning}`}`,
        );
        break;
      }
      case "export": {
        const outputPath = quotedCommandArgument(command.args);
        const path = outputPath?.endsWith(".jsonl")
          ? managed.runtime.exportToJsonl(outputPath)
          : await managed.runtime.exportToHtml(outputPath);
        await this.publishCommandOutput(sessionId, managed, `Session exported to: ${path}`);
        break;
      }
      case "copy": {
        if (command.args) throw new Error("Usage: /copy");
        const text = managed.runtime.getLastAssistantText();
        if (!text) throw new Error("No agent messages to copy yet");
        await this.publishCommandOutput(sessionId, managed, text);
        break;
      }
      case "reload":
        if (command.args) throw new Error("Usage: /reload");
        await managed.runtime.reload();
        await this.publishStartupSummary(sessionId, managed);
        break;
      case "compact":
        await managed.runtime.compact(command.args || undefined);
        await this.publishCommandOutput(sessionId, managed, "Compaction complete.");
        break;
      case "name":
        if (!command.args) {
          await this.publishCommandOutput(
            sessionId,
            managed,
            `Session name: ${managed.runtime.sessionName ?? "(unnamed)"}`,
          );
          break;
        }
        managed.runtime.setSessionName(command.args);
        await this.publishCommandOutput(
          sessionId,
          managed,
          `Session name set: ${managed.runtime.sessionName ?? command.args}`,
        );
        break;
      case "session": {
        if (command.args) throw new Error("Usage: /session");
        const stats = managed.runtime.getSessionStats();
        const model = managed.runtime.model;
        await this.publishCommandOutput(
          sessionId,
          managed,
          [
            `Session: ${stats.sessionId}`,
            `Model: ${model === undefined ? "none" : modelValue(model)}`,
            `Thinking: ${managed.runtime.thinkingLevel}`,
            `Messages: ${stats.totalMessages}`,
            `Tokens: ${stats.tokens.total}`,
          ].join("\n"),
        );
        break;
      }
      default:
        await this.publishCommandOutput(
          sessionId,
          managed,
          `/${command.name} requires Pi's interactive TUI and cannot run inside an ACP session.`,
        );
        break;
    }
    await this.publishAvailableCommands(sessionId, managed);
    await this.publishConfigOptionsIfChanged(sessionId, managed);
  }

  private publishCommandOutput(
    sessionId: string,
    managed: ManagedSession,
    text: string,
  ): Promise<void> {
    return this.enqueueUpdate(managed, sessionId, {
      sessionUpdate: "agent_message_chunk",
      messageId: `${sessionId}:command:${Date.now()}`,
      content: { type: "text", text },
    });
  }

  private scheduleSessionReady(sessionId: string, managed: ManagedSession): void {
    setTimeout(() => {
      void (async () => {
        await this.publishAvailableCommands(sessionId, managed);
        await this.publishStartupSummary(sessionId, managed);
      })().catch((error: unknown) => {
        process.stderr.write(`pi-acp-agent: failed to publish session resources: ${errorMessage(error)}\n`);
      });
    }, 0);
  }

  private publishAvailableCommands(sessionId: string, managed: ManagedSession): Promise<void> {
    return this.enqueueUpdate(managed, sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: availableCommands(managed.runtime),
    });
  }

  private publishStartupSummary(sessionId: string, managed: ManagedSession): Promise<void> {
    return this.enqueueUpdate(managed, sessionId, {
      sessionUpdate: "agent_message_chunk",
      messageId: `${sessionId}:startup:${Date.now()}`,
      content: { type: "text", text: startupSummary(managed.runtime, managed.cwd) },
    });
  }

  private publishConfigOptionsIfChanged(sessionId: string, managed: ManagedSession): Promise<void> {
    if (managed.configMutation) return Promise.resolve();
    const configOptions = buildSessionConfigOptions(managed.runtime);
    const signature = JSON.stringify(configOptions);
    if (signature === managed.configSignature) return Promise.resolve();
    managed.configSignature = signature;
    return this.enqueueUpdate(managed, sessionId, {
      sessionUpdate: "config_option_update",
      configOptions,
    });
  }

  private async replayHistory(sessionId: string, managed: ManagedSession): Promise<void> {
    for (const entry of managed.runtime.sessionManager.getBranch()) {
      if (entry.type === "session_info") {
        await this.enqueueUpdate(managed, sessionId, {
          sessionUpdate: "session_info_update",
          title: entry.name ?? null,
        });
      } else if (entry.type === "message") {
        for (const update of replayMessage(entry.message, managed.cwd, sessionId, entry.id)) {
          await this.enqueueUpdate(managed, sessionId, update);
        }
      } else if (entry.type === "custom_message" && entry.display) {
        for (const update of replayContent(entry.content, "agent_message_chunk", entry.id)) {
          await this.enqueueUpdate(managed, sessionId, update);
        }
      }
    }
  }

  private translateEvent(
    sessionId: string,
    managed: ManagedSession,
    event: Pi.AgentSessionEvent,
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
      case "thinking_level_changed": {
        void this.publishConfigOptionsIfChanged(sessionId, managed);
        break;
      }
      case "session_info_changed": {
        this.enqueueUpdate(managed, sessionId, {
          sessionUpdate: "session_info_update",
          title: event.name ?? null,
        });
        break;
      }
      case "tool_execution_start": {
        const presentation = toolCallPresentation(event.toolName, event.args, managed.cwd);
        this.enqueueUpdate(managed, sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: event.toolCallId,
          ...presentation,
          status: "in_progress",
          rawInput: event.args,
        });
        break;
      }
      case "tool_execution_update": {
        const content = toolResultContent(event.toolName, event.partialResult);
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
        const content = toolResultContent(event.toolName, event.result);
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
    update: Acp.SessionUpdate,
  ): Promise<void> {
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
    return managed.notifications;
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

const MODEL_CONFIG_ID = "model";
const THINKING_CONFIG_ID = "thinking_level";
const STARTUP_HELP =
  "Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.";

// Pi's TUI owns these commands rather than AgentSession.prompt(). Keep the ACP
// presentation synchronized with Pi's pinned BUILTIN_SLASH_COMMANDS list, while
// executeAdapterCommand provides headless behavior or an explicit TUI-only result.
const BUILTIN_COMMANDS = [
  { name: "settings", description: "Open settings menu" },
  { name: "model", description: "Select model", input: { hint: "<provider/model>" } },
  { name: "scoped-models", description: "Configure models used for model cycling" },
  { name: "export", description: "Export session as HTML or JSONL", input: { hint: "[path.html|path.jsonl]" } },
  { name: "import", description: "Import and resume a JSONL session", input: { hint: "<path.jsonl>" } },
  { name: "share", description: "Share session as a secret GitHub gist" },
  { name: "copy", description: "Show the last agent message for copying" },
  { name: "name", description: "Set or show the session display name", input: { hint: "[session name]" } },
  { name: "session", description: "Show session information and statistics" },
  { name: "changelog", description: "Show changelog entries" },
  { name: "hotkeys", description: "Show Pi TUI keyboard shortcuts" },
  { name: "fork", description: "Create a new fork from a previous user message" },
  { name: "clone", description: "Duplicate the current session at its current position" },
  { name: "tree", description: "Navigate the session tree" },
  { name: "trust", description: "Save the project trust decision" },
  { name: "login", description: "Configure provider authentication", input: { hint: "[provider]" } },
  { name: "logout", description: "Remove provider authentication" },
  { name: "new", description: "Start a new session" },
  { name: "compact", description: "Manually compact the session context", input: { hint: "[instructions]" } },
  { name: "resume", description: "Resume a different session" },
  { name: "reload", description: "Reload extensions, skills, prompts, themes, and context files" },
  { name: "quit", description: "Quit Pi" },
] satisfies Acp.AvailableCommand[];

const BUILTIN_COMMAND_NAMES = new Set(BUILTIN_COMMANDS.map((command) => command.name));

export function buildSessionConfigOptions(runtime: Pi.AgentSession): Acp.SessionConfigOption[] {
  const result: Acp.SessionConfigOption[] = [];
  const currentModel = runtime.model;
  if (currentModel !== undefined) {
    const models = [...runtime.modelRuntime.getAvailableSnapshot()];
    if (!models.some((model) => modelValue(model) === modelValue(currentModel))) {
      models.unshift(currentModel);
    }
    result.push({
      id: MODEL_CONFIG_ID,
      name: "Model",
      description: "Model used for subsequent Pi turns",
      category: "model",
      type: "select",
      currentValue: modelValue(currentModel),
      options: models.map((model) => ({
        value: modelValue(model),
        name: `${model.provider}/${model.id}`,
        ...(model.name === model.id ? {} : { description: model.name }),
      })),
    });
  }
  const levels = currentModel === undefined
    ? [runtime.thinkingLevel]
    : runtime.getAvailableThinkingLevels();
  result.push({
    id: THINKING_CONFIG_ID,
    name: "Thinking level",
    description: "Reasoning effort used for subsequent Pi turns",
    category: "thought_level",
    type: "select",
    currentValue: runtime.thinkingLevel,
    options: [...new Set(levels)].map((level) => ({
      value: level,
      name: thinkingLevelName(level),
    })),
  });
  return result;
}

export function availableCommands(runtime: Pi.AgentSession): Acp.AvailableCommand[] {
  const commands = new Map<string, Acp.AvailableCommand>();
  for (const command of runtime.extensionRunner.getRegisteredCommands()) {
    commands.set(command.invocationName, {
      name: command.invocationName,
      description: command.description ?? `Run the ${command.invocationName} extension command`,
    });
  }
  for (const prompt of runtime.promptTemplates) {
    commands.set(prompt.name, {
      name: prompt.name,
      description: prompt.description,
      ...(prompt.argumentHint === undefined ? {} : { input: { hint: prompt.argumentHint } }),
    });
  }
  for (const skill of runtime.resourceLoader.getSkills().skills) {
    const name = `skill:${skill.name}`;
    commands.set(name, { name, description: skill.description });
  }
  // Built-ins take precedence over identically named resources because
  // prompt() intercepts them before Pi's resource expansion.
  for (const command of BUILTIN_COMMANDS) {
    commands.set(command.name, command);
  }
  return [...commands.values()];
}

export function startupSummary(runtime: Pi.AgentSession, cwd: string): string {
  const loader = runtime.resourceLoader;
  const contextPaths = [
    ...(loader.getSystemPromptSource() === undefined ? [] : [loader.getSystemPromptSource()!.path]),
    ...loader.getAppendSystemPromptSources().map((source) => source.path),
    ...loader.getAgentsFiles().agentsFiles.map((file) => file.path),
  ];
  const sections: Array<[string, string[]]> = [
    ["Context", contextPaths.map((path) => displayResourcePath(path, cwd))],
    ["Skills", loader.getSkills().skills.map((skill) => skill.name).sort()],
    ["Prompts", runtime.promptTemplates.map((prompt) => `/${prompt.name}`).sort()],
    [
      "Extensions",
      loader.getExtensions().extensions
        .filter((extension) => !extension.hidden)
        .map((extension) => compactExtensionLabel(extension.path))
        .sort(),
    ],
    [
      "Themes",
      loader.getThemes().themes
        .filter((theme) => theme.sourcePath !== undefined)
        .map((theme) => theme.name ?? basename(theme.sourcePath!))
        .sort(),
    ],
  ];
  return [
    STARTUP_HELP,
    ...sections
      .filter(([, items]) => items.length > 0)
      .map(([name, items]) => `[${name}]\n  ${items.join(", ")}`),
  ].join("\n\n");
}

function adapterCommand(
  prompt: Acp.ContentBlock[],
): { name: string; args: string } | undefined {
  if (prompt.length !== 1 || prompt[0]?.type !== "text") return undefined;
  const match = prompt[0].text.trim().match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
  if (match?.[1] === undefined || !BUILTIN_COMMAND_NAMES.has(match[1])) return undefined;
  return { name: match[1], args: match[2]?.trim() ?? "" };
}

function quotedCommandArgument(value: string): string | undefined {
  if (!value) return undefined;
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1);
    if (end < 0) throw new Error("Unterminated quoted path");
    return value.slice(1, end);
  }
  return value.split(/\s/, 1)[0];
}

function modelValue(model: { provider: string; id: string } | undefined): string {
  return model === undefined ? "" : `${model.provider}/${model.id}`;
}

function thinkingLevelName(level: string): string {
  const names: Record<string, string> = {
    off: "Off",
    minimal: "Minimal",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "Extra high",
    max: "Max",
  };
  return names[level] ?? level;
}

function displayResourcePath(path: string, cwd: string): string {
  const absolute = resolve(path);
  const fromCwd = relative(resolve(cwd), absolute);
  if (fromCwd !== ".." && !fromCwd.startsWith(`..${sep}`) && !isAbsolute(fromCwd)) {
    return fromCwd || ".";
  }
  const home = homedir();
  return absolute === home || absolute.startsWith(`${home}${sep}`)
    ? `~${absolute.slice(home.length)}`
    : absolute;
}

function compactExtensionLabel(path: string): string {
  const file = basename(path);
  return file === "index.ts" || file === "index.js" ? basename(dirname(path)) : file;
}

function conciseTitle(value: string): string | undefined {
  const title = value.replaceAll(/\s+/g, " ").trim();
  if (title.length === 0) return undefined;
  return title.length <= 80 ? title : `${title.slice(0, 77)}…`;
}

function replayMessage(
  message: unknown,
  cwd: string,
  sessionId: string,
  persistedId?: string,
): Acp.SessionUpdate[] {
  const candidate = asRecord(message);
  if (candidate === undefined || typeof candidate.role !== "string") return [];
  const timestamp = typeof candidate.timestamp === "number" ? candidate.timestamp : 0;
  const messageId = persistedId ?? `${sessionId}:history:${timestamp}:${candidate.role}`;
  if (candidate.role === "user") {
    return replayContent(candidate.content, "user_message_chunk", messageId);
  }
  if (candidate.role === "assistant" && Array.isArray(candidate.content)) {
    const updates: Acp.SessionUpdate[] = [];
    for (const part of candidate.content) {
      const item = asRecord(part);
      if (item?.type === "text" && typeof item.text === "string") {
        updates.push({
          sessionUpdate: "agent_message_chunk",
          messageId,
          content: { type: "text", text: item.text },
        });
      } else if (item?.type === "thinking" && typeof item.thinking === "string") {
        updates.push({
          sessionUpdate: "agent_thought_chunk",
          messageId,
          content: { type: "text", text: item.thinking },
        });
      } else if (
        item?.type === "toolCall" &&
        typeof item.id === "string" &&
        typeof item.name === "string"
      ) {
        updates.push({
          sessionUpdate: "tool_call",
          toolCallId: item.id,
          ...toolCallPresentation(item.name, item.arguments, cwd),
          status: "in_progress",
          rawInput: item.arguments,
        });
      }
    }
    return updates;
  }
  if (candidate.role === "custom" && candidate.display === true) {
    return replayContent(candidate.content, "agent_message_chunk", messageId);
  }
  if (
    candidate.role === "bashExecution" &&
    typeof candidate.command === "string" &&
    typeof candidate.output === "string"
  ) {
    const toolCallId = `${messageId}:bash`;
    return [
      {
        sessionUpdate: "tool_call",
        toolCallId,
        title: candidate.command,
        kind: "execute",
        status: "in_progress",
        rawInput: { command: candidate.command },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status:
          candidate.cancelled === true ||
          (typeof candidate.exitCode === "number" && candidate.exitCode !== 0)
            ? "failed"
            : "completed",
        content: [{ type: "content", content: { type: "text", text: candidate.output } }],
        rawOutput: candidate,
      },
    ];
  }
  if (
    candidate.role === "toolResult" &&
    typeof candidate.toolCallId === "string" &&
    typeof candidate.toolName === "string"
  ) {
    const content = toolResultContent(candidate.toolName, { content: candidate.content });
    return [{
      sessionUpdate: "tool_call_update",
      toolCallId: candidate.toolCallId,
      status: candidate.isError === true ? "failed" : "completed",
      ...(content === undefined ? {} : { content }),
      rawOutput: candidate,
    }];
  }
  return [];
}

function replayContent(
  value: unknown,
  sessionUpdate: "user_message_chunk" | "agent_message_chunk",
  messageId: string,
): Acp.SessionUpdate[] {
  const content = typeof value === "string" ? [{ type: "text", text: value }] : value;
  if (!Array.isArray(content)) return [];
  const updates: Acp.SessionUpdate[] = [];
  for (const part of content) {
    const item = asRecord(part);
    if (item?.type === "text" && typeof item.text === "string") {
      updates.push({ sessionUpdate, messageId, content: { type: "text", text: item.text } });
    } else if (
      item?.type === "image" &&
      typeof item.data === "string" &&
      typeof item.mimeType === "string"
    ) {
      updates.push({
        sessionUpdate,
        messageId,
        content: { type: "image", data: item.data, mimeType: item.mimeType },
      });
    }
  }
  return updates;
}

function convertPrompt(prompt: Acp.ContentBlock[]): {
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

function toolKind(name: string): Acp.ToolKind {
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

interface ToolCallPresentation {
  title: string;
  kind: Acp.ToolKind;
  content?: Acp.ToolCallContent[];
  locations?: Acp.ToolCallLocation[];
}

/** Build the user-visible ACP tool card from Pi's validated tool input. */
export function toolCallPresentation(
  name: string,
  value: unknown,
  cwd: string,
): ToolCallPresentation {
  const args = asRecord(value);
  const normalizedName = name.toLowerCase();
  const inputPath = typeof args?.path === "string" ? args.path : undefined;
  const absolutePath = inputPath === undefined ? undefined : resolve(cwd, inputPath);
  const displayPath = absolutePath === undefined ? undefined : displayToolPath(absolutePath, cwd);
  const locations = absolutePath === undefined ? undefined : [{ path: absolutePath }];

  switch (normalizedName) {
    case "read":
    case "read_file": {
      const offset = positiveNumber(args?.offset) ?? 1;
      const limit = positiveNumber(args?.limit);
      const range =
        limit !== undefined
          ? ` (${offset} - ${offset + limit - 1})`
          : args?.offset !== undefined
            ? ` (from line ${offset})`
            : "";
      return {
        title: `Read ${displayPath ?? "file"}${range}`,
        kind: "read",
        ...(locations === undefined
          ? {}
          : { locations: [{ ...locations[0]!, line: offset }] }),
      };
    }
    case "edit": {
      const edits = Array.isArray(args?.edits) ? args.edits : [];
      const content: Acp.ToolCallContent[] = [];
      if (absolutePath !== undefined) {
        for (const edit of edits) {
          const candidate = asRecord(edit);
          if (
            typeof candidate?.oldText === "string" &&
            typeof candidate.newText === "string"
          ) {
            content.push({
              type: "diff",
              path: absolutePath,
              oldText: candidate.oldText || null,
              newText: candidate.newText,
            });
          }
        }
      }
      return {
        title: displayPath === undefined ? "Edit file" : `Edit ${displayPath}`,
        kind: "edit",
        ...(locations === undefined ? {} : { locations }),
        ...(content.length === 0 ? {} : { content }),
      };
    }
    case "write":
    case "write_file": {
      const content =
        absolutePath !== undefined && typeof args?.content === "string"
          ? [{ type: "diff" as const, path: absolutePath, oldText: null, newText: args.content }]
          : undefined;
      return {
        title: displayPath === undefined ? "Write file" : `Write ${displayPath}`,
        kind: "edit",
        ...(locations === undefined ? {} : { locations }),
        ...(content === undefined ? {} : { content }),
      };
    }
    case "bash":
    case "terminal":
    case "execute": {
      const command = typeof args?.command === "string" ? args.command.trim() : "";
      return {
        title: command || "Terminal",
        kind: "execute",
      };
    }
    default:
      return {
        title: fallbackToolTitle(name),
        kind: toolKind(name),
      };
  }
}

function fallbackToolTitle(name: string): string {
  const words = name.replaceAll(/[_-]+/g, " ").trim();
  return words.length === 0
    ? "Running tool"
    : `${words[0]?.toUpperCase()}${words.slice(1)}`;
}

function displayToolPath(absolutePath: string, cwd: string): string {
  const display = relative(cwd, absolutePath);
  const outsideCwd = display === ".." || display.startsWith(`..${sep}`);
  return display === "" ? "." : outsideCwd ? absolutePath : display;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function toolResultContent(name: string, value: unknown): Acp.ToolCallContent[] | undefined {
  // Preserve structured edit/diff and terminal content sent with the initial
  // call. ACP tool updates replace the content collection rather than append.
  switch (name.toLowerCase()) {
    case "bash":
    case "terminal":
    case "execute":
    case "edit":
    case "write":
    case "write_file":
      return undefined;
  }
  if (typeof value !== "object" || value === null || !("content" in value)) {
    return undefined;
  }
  const content = (value as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;

  const result: Acp.ToolCallContent[] = [];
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
