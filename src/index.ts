// The ACP stdio entry point will be implemented in a later session.
// Keep stdout reserved for ACP JSON-RPC; diagnostics must go to stderr.

process.stderr.write("pi-acp-agent: starter package only; see README.md.\n");
process.exitCode = 1;
