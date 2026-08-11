# Pi ACP Agent

An [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) agent powered by the [Pi coding agent](https://github.com/earendil-works/pi) SDK. Zed is the primary client.

> Early implementation. ACP session lifecycle, commands, model/thinking configuration, prompts, cancellation, and delegated tools are present; MCP and full Zed compatibility are not complete.

```text
Zed ── ACP over stdio ──► pi-acp-agent
                            ├─ ACP TypeScript SDK
                            └─ Pi SDK
                                ├─ agent, models, settings, sessions
                                └─ ACP-backed coding tools
```

## Design

The package embeds Pi instead of spawning the `pi` CLI. Pi remains responsible for models, authentication, prompts, skills, extensions, sessions, compaction, retries, and the agent loop.

Most behavior should live in one `PiAcpAgent` class implementing the ACP agent interface. Keep the project small:

```text
src/
  index.ts          # stdio entry point
  pi-acp-agent.ts   # ACP lifecycle, Pi sessions, and event translation
  tools.ts          # ACP-backed Pi tool operations
test/
```

Add another file only when it makes the implementation materially clearer.

## ACP lifecycle

`PiAcpAgent` handles:

- initialization and capability negotiation;
- creating, loading, listing, resuming, forking, closing, and deleting persisted sessions;
- history replay, prompts, commands, reload, and cancellation;
- model and thinking-level configuration;
- Pi message and tool events translated to ACP session updates;
- per-session cleanup and connection-wide shutdown.

Each ACP session owns a Pi `AgentSession`, its event subscription, delegated terminal executions, cwd, and persistence metadata.

## Commands

The agent publishes Pi's complete built-in slash-command list alongside extension commands, prompt templates, and skills. Headless ACP implementations are provided for `/model`, `/export`, `/copy`, `/name`, `/session`, `/compact`, and `/reload`. Commands that fundamentally require Pi's interactive selectors or process lifecycle remain visible but return an explicit TUI-only explanation instead of being sent to the model.

## Delegated tools

Use Pi's built-in tool factories and replace only their operation backends:

| Pi tool | ACP client operation |
| --- | --- |
| `read` | `fs/read_text_file` |
| `write` | `fs/write_text_file` |
| `edit` | delegated read, Pi edit validation, delegated write |
| `bash` | `terminal/*` |

This preserves Pi's schemas, prompt guidance, validation, truncation, diffs, and result shapes.

Delegated tools must never silently fall back to the agent process's local filesystem or shell. If Zed does not advertise a required capability, disable the tool or fail clearly.

Pi's optional `grep`, `find`, and `ls` tools remain disabled initially because ACP has no matching APIs. The model can use delegated `bash` for search and listing.

Terminal execution must stream new output to Pi, honor cancellation and timeout, and always release the ACP terminal.

## Delegation boundary

Only model-invoked coding tools are delegated. Pi may still access local files for:

- `~/.pi/agent` settings and credentials;
- session persistence;
- extensions, skills, prompts, and context files;
- package assets and adapter metadata.

ACP v1 only delegates text files. Image reads, missing-parent behavior for writes, edit conflict detection, and Zed terminal semantics need integration tests before release.

## Runtime

Zed launches external agents as separate processes; it does not provide a TypeScript runtime. The published binary therefore targets Node.js `>=22.19.0`, as required by Pi.

Bun is convenient for development but must not be required at runtime. Stdout is reserved for ACP JSON-RPC; diagnostics go to stderr.

Runtime dependencies are intentionally limited to:

```json
{
  "@agentclientprotocol/sdk": "1.3.0",
  "@earendil-works/pi-coding-agent": "0.84.1"
}
```

Versions are pinned and should be upgraded deliberately.

## Development

```sh
bun install
bun test
bun run check
```

Build output:

```sh
bun run build
node dist/index.js
```

Local Zed configuration after building:

```json
{
  "agent_servers": {
    "pi-acp-agent": {
      "type": "custom",
      "command": "node",
      "args": ["/absolute/path/to/pi-acp-agent/dist/index.js"],
      "env": {}
    }
  }
}
```

Use `dev: open acp logs` in Zed when testing. Release checks must also run with real Node.js/npm.

## Current limitations

- Client-provided MCP servers and additional workspace directories are rejected.
- ACP v1 delegates text files only; image file reads are not available through delegated tools.
- Pi sessions are not discoverable across restarts until Pi has flushed their JSONL file.

## References

- [ACP documentation](https://agentclientprotocol.com/)
- [ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk)
- [Zed external agents](https://zed.dev/docs/ai/external-agents)
- [Pi SDK documentation](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)
