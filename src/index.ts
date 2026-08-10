import { Readable } from "node:stream";

import {
  agent as createAgentApp,
  methods,
  ndJsonStream,
} from "@agentclientprotocol/sdk";

// Capture the real stdout writer for ACP, then redirect every later stdout write
// (including writes from loaded Pi extensions) to stderr. Only protocolOutput can
// reach stdout after this point.
const writeProtocolBytes = process.stdout.write.bind(process.stdout);
const protocolOutput = new WritableStream<Uint8Array>({
  write(chunk) {
    return new Promise<void>((resolve, reject) => {
      writeProtocolBytes(chunk, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  },
});

process.stdout.write = ((
  chunk: string | Uint8Array,
  encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
  callback?: (error?: Error | null) => void,
): boolean => {
  const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : undefined;
  const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
  return process.stderr.write(chunk, encoding, done);
}) as typeof process.stdout.write;

// Load Pi only after stdout is guarded.
const [{ PiAcpAgent }, { createAcpClient }] = await Promise.all([
  import("./pi-acp-agent.js"),
  import("./tools.js"),
]);

const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const stream = ndJsonStream(protocolOutput, input);

let implementation: InstanceType<typeof PiAcpAgent> | undefined;
const app = createAgentApp({ name: "pi-acp-agent" })
  .onRequest(methods.agent.initialize, (context) => implementation!.initialize(context.params))
  .onRequest(methods.agent.authenticate, (context) => implementation!.authenticate(context.params))
  .onRequest(methods.agent.session.new, (context) => implementation!.newSession(context.params))
  .onRequest(methods.agent.session.prompt, (context) => implementation!.prompt(context.params))
  .onNotification(methods.agent.session.cancel, (context) => implementation!.cancel(context.params));

try {
  const connection = app.connect(stream);
  implementation = new PiAcpAgent(createAcpClient(connection.client, connection.signal));
  try {
    await connection.closed;
  } finally {
    await implementation.dispose();
  }
} catch (error) {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`pi-acp-agent: ${message}\n`);
  process.exitCode = 1;
}
