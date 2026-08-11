import * as Acp from "@agentclientprotocol/sdk";
import * as Pi from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** A Pi extension with access to one owning ACP session. */
export type AcpBackedPiExtension = ({
  sessionId,
  clientCapabilities,
  signal,
  update,
}: {
  readonly sessionId: Acp.SessionId;
  readonly clientCapabilities: Acp.ClientCapabilities;
  readonly signal: AbortSignal;
  readonly update: (update: Acp.SessionUpdate) => Promise<void>;
}) => Pi.InlineExtension;

/** Publish Pi's context-window usage through ACP's stable usage update. */
export function usageUpdate(): AcpBackedPiExtension {
  return ({ update }) => ({
    name: "acp-usage-update",
    hidden: true,
    factory(pi) {
      let previous = "";
      const publish = async (ctx: Pi.ExtensionContext): Promise<void> => {
        const usage = ctx.getContextUsage();
        if (usage?.tokens === null || usage === undefined) return;
        const signature = `${usage.tokens}/${usage.contextWindow}`;
        if (signature === previous) return;
        previous = signature;
        await update({
          sessionUpdate: "usage_update",
          used: usage.tokens,
          size: usage.contextWindow,
        });
      };

      pi.on("session_start", (_event, ctx) => publish(ctx));
      pi.on("session_tree", (_event, ctx) => publish(ctx));
      pi.on("turn_end", (_event, ctx) => publish(ctx));
      pi.on("session_compact", (_event, ctx) => publish(ctx));
      pi.on("model_select", (_event, ctx) => publish(ctx));
    },
  });
}

const PLAN_ENTRY_TYPE = "pi-acp-client-plan";
const PlanEntry = Type.Object(
  {
    content: Type.String({ description: "Concise task description" }),
    priority: Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")]),
    status: Type.Union([
      Type.Literal("pending"),
      Type.Literal("in_progress"),
      Type.Literal("completed"),
    ]),
  },
  { additionalProperties: false },
);
const PlanParameters = Type.Object(
  {
    entries: Type.Array(PlanEntry, {
      description: "The complete replacement plan, including completed entries",
    }),
  },
  { additionalProperties: false },
);

/** Register a hidden Pi extension whose tool publishes a stable ACP plan. */
export function clientPlan(): AcpBackedPiExtension {
  return ({ update }) => ({
    name: "acp-client-plan",
    hidden: true,
    factory(pi) {
      let entries: Acp.PlanEntry[] = [];

      const publish = (): Promise<void> =>
        update({ sessionUpdate: "plan", entries: entries.map((entry) => ({ ...entry })) });

      const restore = async (ctx: Pi.ExtensionContext): Promise<void> => {
        entries = [];
        for (const entry of ctx.sessionManager.getBranch()) {
          if (entry.type !== "custom" || entry.customType !== PLAN_ENTRY_TYPE) continue;
          const restored = planEntries(entry.data);
          if (restored !== undefined) entries = restored;
        }
        await publish();
      };

      pi.on("session_start", (_event, ctx) => restore(ctx));
      pi.on("session_tree", (_event, ctx) => restore(ctx));
      pi.registerTool({
        name: "client_plan",
        label: "Plan",
        description: "Replace the client-visible plan. Send the complete concise plan every time.",
        promptSnippet: "Publish or replace the client-visible execution plan",
        parameters: PlanParameters,
        async execute(_toolCallId, params) {
          entries = params.entries.map((entry) => ({ ...entry }));
          pi.appendEntry(PLAN_ENTRY_TYPE, entries);
          await publish();
          return {
            content: [
              {
                type: "text",
                text: entries.length === 0 ? "Plan cleared." : `Plan updated (${entries.length} entries).`,
              },
            ],
            details: undefined,
          };
        },
      });
    },
  });
}

function planEntries(value: unknown): Acp.PlanEntry[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: Acp.PlanEntry[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return undefined;
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.content !== "string" ||
      !isPlanPriority(candidate.priority) ||
      !isPlanStatus(candidate.status)
    ) {
      return undefined;
    }
    entries.push({
      content: candidate.content,
      priority: candidate.priority,
      status: candidate.status,
    });
  }
  return entries;
}

function isPlanPriority(value: unknown): value is Acp.PlanEntryPriority {
  return value === "high" || value === "medium" || value === "low";
}

function isPlanStatus(value: unknown): value is Acp.PlanEntryStatus {
  return value === "pending" || value === "in_progress" || value === "completed";
}
