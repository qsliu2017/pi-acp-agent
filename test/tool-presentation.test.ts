import assert from "node:assert/strict";
import { test } from "node:test";

import { toolCallPresentation } from "../src/pi-acp-agent.ts";

const cwd = "/virtual/project";

test("read tool calls use the path and line range as their visible summary", () => {
  assert.deepEqual(
    toolCallPresentation("read", { path: "src/index.ts", offset: 4, limit: 3 }, cwd),
    {
      title: "Read src/index.ts (4 - 6)",
      kind: "read",
      locations: [{ path: "/virtual/project/src/index.ts", line: 4 }],
    },
  );
});

test("bash tool calls use the command as their visible summary", () => {
  assert.deepEqual(toolCallPresentation("bash", { command: "  bun test  " }, cwd), {
    title: "bun test",
    kind: "execute",
  });
});

test("edit tool calls include locations and structured diffs", () => {
  assert.deepEqual(
    toolCallPresentation(
      "edit",
      {
        path: "src/tools.ts",
        edits: [{ oldText: "before", newText: "after" }],
      },
      cwd,
    ),
    {
      title: "Edit src/tools.ts",
      kind: "edit",
      locations: [{ path: "/virtual/project/src/tools.ts" }],
      content: [
        {
          type: "diff",
          path: "/virtual/project/src/tools.ts",
          oldText: "before",
          newText: "after",
        },
      ],
    },
  );
});
