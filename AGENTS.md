# Project guidelines

- Target Node.js 22.19+ with strict ESM TypeScript.
- Keep the design simple: prefer a few substantial files over many small modules.
- Put ACP lifecycle and Pi session orchestration in `PiAcpAgent`; keep delegated tool operations in `tools.ts`.
- Use public exports from the ACP and Pi SDKs. Do not copy Pi tool schemas or behavior.
- Keep stdout exclusively for ACP JSON-RPC; write diagnostics to stderr.
- Never silently fall back from delegated tools to local filesystem or shell operations.
- Handle cancellation and dispose Pi sessions, subscriptions, and ACP terminals in `finally` paths.
- Add focused tests for protocol translation and delegated I/O.
- Run `bun run check` after changes. Release behavior must also work on real Node.js.
