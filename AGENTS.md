# Project guidelines

- Target Node.js 22.19+ with strict ESM TypeScript.
- Keep the design simple: prefer a few substantial files over many small modules.
- Put ACP lifecycle and Pi session orchestration in `PiAcpAgent`; keep delegated tool operations in `tools.ts`.
- Use public exports from the ACP and Pi SDKs. Do not copy Pi tool schemas or behavior.
- Import the ACP and Pi SDKs only as namespace imports named `Acp` and `Pi`, respectively (for example, `import * as Acp from "@agentclientprotocol/sdk"`). Use these qualifiers for both values and types to make ownership explicit and avoid naming collisions. Limit this convention to these two dependencies for now.
- Treat the official [`agentclientprotocol/claude-agent-acp`](https://github.com/agentclientprotocol/claude-agent-acp) and [`agentclientprotocol/codex-acp`](https://github.com/agentclientprotocol/codex-acp) adapters as the primary behavioral references for ACP presentation and client compatibility. Check their current implementations before inventing adapter-specific conventions.
- Align tool-call presentation with those adapters: derive concise human-readable titles from tool input, report the correct `kind` and `status`, include affected file `locations`, use structured diff content for edits, and attach ACP terminal references to command calls. Do not rely on `rawInput` or `rawOutput` for user-visible summaries.
- Prefer stable ACP fields. Capability-gate any client-specific or unstable metadata, and do not copy metadata conventions that are unnecessary when standard ACP operations provide the same behavior.
- Keep stdout exclusively for ACP JSON-RPC; write diagnostics to stderr.
- Never silently fall back from delegated tools to local filesystem or shell operations.
- Handle cancellation and dispose Pi sessions, subscriptions, and ACP terminals in `finally` paths.
- Add focused tests for protocol translation and delegated I/O.
- Run `bun run check` after changes. Release behavior must also work on real Node.js.
