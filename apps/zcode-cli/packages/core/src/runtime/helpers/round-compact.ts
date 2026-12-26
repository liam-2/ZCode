import {
  CompactTrigger,
  SessionEventType,
  estimateMessageTokens,
  traceContextToLogContext,
} from "../deps.js";
import type { SessionEvent, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { AutoCompactLoopContext } from "../methods/turn-loop-state.js";
import { latestContextTokens } from "../methods/turn-model-step-usage.js";
import { shouldCompactRounds, type RoundPolicy } from "../../compact/round-policy.js";
import { planRoundCompact } from "../../compact/round-selection.js";
import { buildRuntimeProviderRequestMessages } from "./runtime-provider-request-messages.js";
import { rollOverTotalTokensBudget } from "./total-tokens-budget.js";
import { isTurnCancellationError, throwIfTurnAborted } from "./turn-errors.js";

const MAX_PASSES = 8;

/** One native commit per interval. Earlier successful commits survive a later failed pass. */
export async function executeRoundCompact(
  runtime: AgentRuntimeInternal,
  turnTraceContext: TraceContext,
  events: SessionEvent[],
  abortSignal: AbortSignal | undefined,
  context: AutoCompactLoopContext,
  policy: RoundPolicy,
  usagePercent: number | undefined,
): Promise<boolean> {
  const start =
    turnTraceContext.turnId &&
    events.find(
      (event) =>
        event.turnId === turnTraceContext.turnId && event.type === SessionEventType.TurnStarted,
    );
  const payload = start ? start.payload : undefined;
  const taskInput =
    payload &&
    typeof payload === "object" &&
    "input" in payload &&
    typeof payload.input === "string"
      ? payload.input
      : undefined;
  const project = () =>
    buildRuntimeProviderRequestMessages(runtime, {
      entries: context.turnRequestState.entries,
      model: context.model,
      applyCacheControl: false,
    });
  throwIfTurnAborted(abortSignal);
  let projection = project();
  let committed = false;
  const window = context.model.properties.contextWindow;
  for (
    let pass = 0;
    pass < MAX_PASSES && shouldCompactRounds(policy, projection.messages);
    pass++
  ) {
    throwIfTurnAborted(abortSignal);
    const activeEntries = context.turnRequestState.entries;
    const visible = new Set(
      projection.sourceEntries.flatMap((entry, i) =>
        entry && projection.messages[i]?.role === "assistant" ? [entry] : [],
      ),
    );
    try {
      const round = planRoundCompact({
        entries: activeEntries,
        visible,
        policy,
        usagePercent,
        taskInput,
      });
      if (!round) break;
      if (round.transcript && window && usagePercent !== undefined) {
        const removed = buildRuntimeProviderRequestMessages(runtime, {
          model: context.model,
          entries: round.entriesForSummary.filter(
            (entry) => entry.kind !== "attachment" && entry.message.role !== "system",
          ),
          applyCacheControl: false,
        });
        const delta =
          estimateMessageTokens([{ role: "user", content: round.transcript }]) -
          estimateMessageTokens(removed.messages);
        const projected = usagePercent + (100 * delta) / window;
        if (policy.strategy === "merge" && projected >= 100) break;
        if (policy.strategy === "hybrid" && projected >= policy.summaryPercent)
          round.transcript = undefined;
      }
      const result = await runtime.compactActiveConversation(undefined, turnTraceContext, events, {
        abortSignal,
        activeEntries,
        round,
        model: context.model,
        trigger: CompactTrigger.Auto,
        compactReason: context.compactReason,
        phase: context.phase,
        agentListingTools: context.getAgentListingTools?.(),
        getContinuationTools: context.getContinuationTools,
      });
      if (result.outcome !== "compacted") break;
      context.turnRequestState.entries = result.entries;
      runtime.totalTokensBudget = rollOverTotalTokensBudget(
        runtime.totalTokensBudget,
        latestContextTokens(activeEntries),
      );
      committed = true;
      projection = project();
      const after = projection.messages.filter((message) => message.role === "assistant").length;
      runtime.logger?.info("Round compact completed", {
        ...traceContextToLogContext(turnTraceContext),
        event: "compact.round.completed",
        module: "core.runtime",
        pass: pass + 1,
        action: round.transcript ? "merge" : "summary",
        before: visible.size,
        after,
      });
      if (after >= visible.size) break;
      usagePercent = window
        ? (100 * estimateMessageTokens(projection.messages)) / window
        : undefined;
    } catch (error) {
      if (isTurnCancellationError(error, abortSignal)) throw error;
      if (!committed) runtime.autoCompactConsecutiveFailures++;
      runtime.logger?.warn("Round compact failed", {
        ...traceContextToLogContext(turnTraceContext),
        event: "compact.round.failed",
        module: "core.runtime",
        pass: pass + 1,
        errorType: error instanceof Error ? error.name : "unknown",
      });
      break;
    }
  }
  return committed;
}
