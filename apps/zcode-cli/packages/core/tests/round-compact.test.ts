import { describe, expect, it, vi } from "vitest";
import {
  CompactPhase,
  CompactReason,
  SessionEventType,
  createMessageId,
  createPartId,
  createRootTraceContext,
  createSessionId,
  createTurnId,
  type ModelRequest,
  type SessionEvent,
} from "@zcode/contracts";
import { MessageHistoryImpl, type RuntimeMessageEntry } from "../src/agent/message-history.js";
import { hydrateMessageHistoryFromSession } from "../src/agent/session-history-hydrator.js";
import type { RoundPolicy } from "../src/compact/round-policy.js";
import { executeRoundCompact } from "../src/runtime/helpers/round-compact.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { AutoCompactLoopContext } from "../src/runtime/methods/turn-loop-state.js";
import { createRecordingSubagentSessionStore } from "./subagent-test-store.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestRuntimeModel, createTestModelFactory } from "./test-runtime-model.js";

const policy: RoundPolicy = {
  strategy: "hybrid",
  dynamicRetain: false,
  compressionPercent: 75,
  summaryPercent: 80,
  protectTask: true,
  protectUsers: 1,
  segmentHistory: true,
  historySegments: 3,
  retain: 1,
  trigger: 3,
  limit: 5,
};
const user = (content: string): RuntimeMessageEntry => ({
  message: { role: "user", content },
  metadata: { source: "real_user" },
});
const reply = (content: string): RuntimeMessageEntry => ({
  message: { role: "assistant", content },
});
const replies = (n: number) => Array.from({ length: n }, (_, i) => reply(`reply_${i}`));
const assistants = (entries: readonly RuntimeMessageEntry[]) =>
  entries.filter((entry) => entry.kind !== "attachment" && entry.message.role === "assistant");
const conversation = (entries: readonly RuntimeMessageEntry[]) =>
  entries.flatMap((entry) =>
    entry.kind !== "attachment" && ["user", "assistant"].includes(entry.message.role)
      ? [entry.message.content]
      : [],
  );

function fixture(entries: RuntimeMessageEntry[], persisted = false) {
  const sessionId = createSessionId();
  const trace = createRootTraceContext({ sessionId, turnId: createTurnId() });
  const store = createRecordingSubagentSessionStore();
  const runtime = createTestAgentRuntime(
    sessionId,
    { systemPrompt: "System instructions" },
    {
      eventStore: createTestSessionEventStore(),
      sessionStore: persisted ? store : undefined,
    },
  ) as unknown as AgentRuntimeInternal;
  runtime.messageHistory.init(entries);
  const generate = vi.fn(async (_request: ModelRequest) => ({
    finishReason: "stop" as const,
    text: "<summary>short summary</summary>",
    usage: { inputTokens: 24, outputTokens: 4, totalTokens: 28 },
  }));
  const context: AutoCompactLoopContext = {
    model: createTestRuntimeModel({ generateText: generate }),
    modelStepIndex: 4,
    phase: CompactPhase.PreRequest,
    compactReason: CompactReason.ContextLimit,
    rapidRefill: { shouldBlock: false, toolTurnsSinceCompact: 3, consecutiveRapidRefills: 0 },
    turnRequestState: {
      entries: runtime.messageHistory.toRuntimeEntries(),
      outputTokenContinuationCount: 0,
    },
  };
  const events: SessionEvent[] = [];
  const run = (usage?: number, changes?: Partial<RoundPolicy>, signal?: AbortSignal) =>
    executeRoundCompact(runtime, trace, events, signal, context, { ...policy, ...changes }, usage);
  return { context, events, generate, trace, run, runtime, sessionId, store };
}

describe("native round compaction", () => {
  it("compacts on the configured turn before the model request while still below token pressure", async () => {
    const requests: ModelRequest[] = [];
    const runtime = createTestAgentRuntime(
      createSessionId(),
      { systemPrompt: "round test" },
      {
        eventStore: createTestSessionEventStore(),
        readRoundCompactorConfig: async () => ({
          ...policy,
          enabled: true,
          strategy: "merge",
          rules: [{ enabled: true, provider: "*", model: "*", trigger: 3, limit: 3 }],
        }),
        modelFactory: createTestModelFactory({
          async generateText(request) {
            requests.push(request);
            return {
              text: `answer ${requests.length}`,
              finishReason: "stop",
              usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
            };
          },
        }),
      },
    );
    for (const text of ["[keep] original", "second", "third"]) {
      const result = await runtime.executeTurn(text);
      expect(result.events.some((event) => event.type === SessionEventType.CompactBoundary)).toBe(
        false,
      );
    }
    const result = await runtime.executeTurn("fourth");
    expect(result.events.some((event) => event.type === SessionEventType.CompactBoundary)).toBe(
      true,
    );
    expect(requests).toHaveLength(4);
    const messages = requests.at(-1)!.messages;
    expect(messages.filter((message) => message.role === "assistant").length).toBeLessThan(3);
    expect(JSON.stringify(messages)).toContain("Archived conversation");
    expect(JSON.stringify(messages)).toContain("[keep] original");
  });
  it("archives explicit text and tool pairs without a model call or private provider data", async () => {
    const f = fixture([
      user("task"),
      {
        message: {
          role: "assistant",
          content: "read file",
          toolCalls: [
            {
              id: "a",
              name: "Read",
              input: { path: "file" },
              providerReplay: { internal: "private" },
            },
            { id: "b", name: "Read", input: {} },
          ],
        },
      },
      { message: { role: "tool", content: "second", toolCallId: "b" } },
      { message: { role: "tool", content: "first", toolCallId: "a" } },
      ...replies(2),
    ]);
    expect(await f.run(20)).toBe(true);
    const kept = f.context.turnRequestState.entries;
    expect(assistants(kept)).toHaveLength(1);
    const archive = conversation(kept)[1];
    expect(archive).toContain("read file");
    expect(archive).toContain("second");
    expect(archive).toContain("first");
    expect(archive).not.toContain("private");
    expect(f.generate).not.toHaveBeenCalled();
    expect(f.events.map((event) => event.type)).toEqual([
      SessionEventType.CompactStarted,
      SessionEventType.CompactBoundary,
      SessionEventType.CompactCompleted,
    ]);
  });

  it("keeps pinned, system, active-task and recent messages across successive boundaries", async () => {
    const f = fixture([
      user("old"),
      reply("a"),
      user(" [KeEp] pinned"),
      reply("b"),
      { message: { role: "system", content: "system" } },
      user("task"),
      reply("c"),
      user("recent"),
      reply("d"),
      reply("e"),
    ]);
    f.events.push(f.runtime.createEvent(SessionEventType.TurnStarted, { input: "task" }, f.trace));
    expect(await f.run(90, { trigger: 2 })).toBe(true);
    const kept = f.context.turnRequestState.entries;
    expect(conversation(kept)).toEqual(
      expect.arrayContaining([" [KeEp] pinned", "task", "recent", "e"]),
    );
    expect(
      kept.some((entry) => entry.kind !== "attachment" && entry.message.content === "system"),
    ).toBe(true);
    expect(assistants(kept)).toHaveLength(1);
    expect(f.generate).toHaveBeenCalledOnce();
    expect(JSON.stringify(f.generate.mock.calls[0]![0].messages)).not.toContain("[KeEp] pinned");
  });

  it.each([undefined, 80, 93])("uses a bounded summary at usage %s", async (usage) => {
    const f = fixture([user("task"), ...replies(9)]);
    expect(await f.run(usage)).toBe(true);
    expect(f.generate).toHaveBeenCalled();
    for (const [request] of f.generate.mock.calls) {
      expect(
        request.messages.filter((message) => message.role === "assistant").length,
      ).toBeLessThan(policy.limit);
    }
    expect(conversation(f.context.turnRequestState.entries)).toContain("reply_8");
  });

  it.each([
    [20, 6],
    [50, 4],
    [70, 3],
    [85, 1],
  ])("retains dynamically at %s%%", async (usage, count) => {
    const f = fixture([user("task"), ...replies(9)]);
    expect(await f.run(usage, { trigger: 9, limit: 10, dynamicRetain: true, compressionPercent: 25 })).toBe(true);
    expect(assistants(f.context.turnRequestState.entries)).toHaveLength(count);
  });

  it.each([[75, 20], [50, 40], [100, 20]])("reduces fragmented history at %i%% in one batch", async (compressionPercent, remaining) => {
    const entries = replies(80).flatMap((entry, i) => [user(`[keep] input_${i}`), entry]);
    const f = fixture(entries);
    const config = { trigger: 80, limit: 100, dynamicRetain: true, retain: 20, compressionPercent };
    expect(await f.run(15, config)).toBe(true);
    const kept = f.context.turnRequestState.entries;
    expect(assistants(kept)).toHaveLength(remaining);
    expect(conversation(kept).filter(text => String(text).startsWith("[keep]"))).toHaveLength(80);
    expect(conversation(kept).at(-1)).toBe("reply_79");
    expect(f.events.filter(e => e.type === SessionEventType.CompactBoundary)).toHaveLength(1);
    expect(f.generate).not.toHaveBeenCalled();
    expect(await f.run(15, config)).toBe(false);
  });

  it("finishes the original target even when the first 80-message batch falls below trigger", async () => {
    const f = fixture([user("task"), ...replies(120)]);
    expect(await f.run(15, { trigger: 120, limit: 150, retain: 20 })).toBe(true);
    expect(assistants(f.context.turnRequestState.entries)).toHaveLength(30);
  });

  it("applies the parent's config reader to child model steps", async () => {
    const requests: ModelRequest[] = [];
    let mainCalls = 0;
    const runtime = createTestAgentRuntime(createSessionId(), {
      subagents: { alwaysBackground: false, maxTurns: 6 },
    }, {
      eventStore: createTestSessionEventStore(),
      readRoundCompactorConfig: async () => ({
        ...policy, enabled: true, strategy: "merge",
        rules: [{ enabled: true, provider: "*", model: "*", trigger: 3, limit: 5 }],
      }),
      modelFactory: createTestModelFactory({
        async generateText(request, observation) {
          const usage = { inputTokens: 5, outputTokens: 1, totalTokens: 6 };
          const child = (observation.invocationContext?.metadata as { querySource?: string })?.querySource === "subagent";
          if (child) {
            requests.push(request);
            if (requests.length <= 3) return { finishReason: "tool-calls", text: "", usage,
              toolCalls: [{ id: `child_${requests.length}`, name: "Read", input: {} }] };
          } else if (++mainCalls === 1) {
            return { finishReason: "tool-calls", text: "", usage,
              toolCalls: [{ id: "agent_probe", name: "Agent", input: { description: "probe", prompt: "probe", subagent_type: "Explore" } }] };
          }
          return { finishReason: "stop", text: "done", usage };
        },
      }),
    });
    await runtime.executeTurn("probe");
    expect(requests.map(r => r.messages.filter(m => m.role === "assistant").length)).toEqual([0, 1, 2, 1]);
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain("Archived conversation");
  });

  it("does not split a provider group or an incomplete tool call", async () => {
    const f = fixture([
      user("task"),
      ...replies(3).map((entry) => ({ ...entry, compactGroupKey: "group" })),
    ]);
    expect(await f.run(30)).toBe(false);
    const open = fixture([
      user("task"),
      {
        message: {
          role: "assistant",
          content: "tool",
          toolCalls: [{ id: "open", name: "Read", input: {} }],
        },
      },
      ...replies(2),
    ]);
    expect(await open.run(30)).toBe(false);
    expect(open.events).toEqual([]);
  });

  it("refuses a lossy merge but allows hybrid to summarize the same span", async () => {
    const f = fixture([
      user("task"),
      {
        message: {
          role: "assistant",
          content: [
            { type: "reasoning", text: "private" },
            { type: "text", text: "visible" },
          ],
        },
      },
      ...replies(2),
    ]);
    expect(await f.run(30, { strategy: "merge" })).toBe(false);
    expect(await f.run(30)).toBe(true);
    expect(f.generate).toHaveBeenCalledOnce();
    expect(JSON.stringify(conversation(f.context.turnRequestState.entries))).not.toContain(
      "private",
    );
  });

  it("commits a safe merge interval before a later lossy interval", async () => {
    const f = fixture([
      user("task"),
      reply("safe"),
      user("[keep] pinned"),
      {
        message: {
          role: "assistant",
          content: [
            { type: "reasoning", text: "private" },
            { type: "text", text: "lossy" },
          ],
        },
      },
      reply("safe_2"),
      reply("safe_3"),
    ]);
    expect(
      await f.run(15, {
        strategy: "merge",
        trigger: 3,
        limit: 4,
        retain: 1,
        compressionPercent: 75,
      }),
    ).toBe(true);
    expect(assistants(f.context.turnRequestState.entries).length).toBeLessThan(4);
    expect(f.generate).not.toHaveBeenCalled();
    expect(f.events.some((event) => event.type === SessionEventType.CompactBoundary)).toBe(true);
  });

  it("bounds repeated passes even when every other message is pinned", async () => {
    const f = fixture(replies(36).flatMap((entry, i) => [user(`[keep] ${i}`), entry]));
    expect(await f.run(20, { strategy: "merge", compressionPercent: 100 })).toBe(true);
    expect(
      f.events.filter((event) => event.type === SessionEventType.CompactBoundary),
    ).toHaveLength(8);
    expect(assistants(f.context.turnRequestState.entries)).toHaveLength(4);
    expect(f.generate).not.toHaveBeenCalled();
  });

  it("does not overwrite newer history after awaiting the summary", async () => {
    const f = fixture([user("task"), ...replies(3)]);
    const before = f.context.turnRequestState.entries;
    f.generate.mockImplementationOnce(async () => {
      f.runtime.messageHistory.addUser("newer input");
      return {
        finishReason: "stop",
        text: "<summary>stale</summary>",
        usage: { inputTokens: 24, outputTokens: 4, totalTokens: 28 },
      };
    });
    expect(await f.run(90)).toBe(false);
    expect(f.context.turnRequestState.entries).toBe(before);
    expect(conversation(f.runtime.messageHistory.toRuntimeEntries()).at(-1)).toBe("newer input");
    expect(f.events.map((event) => event.type)).not.toContain(SessionEventType.CompactBoundary);
  });

  it("does not publish a boundary or replace live history if the bundle fails", async () => {
    const f = fixture([user("task"), ...replies(3)]);
    const before = f.context.turnRequestState.entries;
    const persist = vi
      .spyOn(f.runtime, "persistCompactSummary")
      .mockRejectedValue(new Error("write failed"));
    expect(await f.run(20)).toBe(false);
    expect(persist).toHaveBeenCalledOnce();
    expect(f.context.turnRequestState.entries).toBe(before);
    expect(f.runtime.messageHistory.toRuntimeEntries()).toEqual(before);
    expect(f.events.map((event) => event.type)).toEqual([
      SessionEventType.CompactStarted,
      SessionEventType.CompactFailed,
    ]);
  });

  it("leaves both histories untouched on failure or cancellation during summary", async () => {
    const f = fixture([user("task"), ...replies(3)]);
    const before = f.context.turnRequestState.entries;
    f.generate.mockRejectedValue(new Error("unavailable"));
    expect(await f.run(95)).toBe(false);
    expect(f.runtime.autoCompactConsecutiveFailures).toBe(1);
    const controller = new AbortController();
    f.generate.mockImplementation(async () => {
      controller.abort();
      throw new DOMException("cancelled", "AbortError");
    });
    await expect(f.run(95, {}, controller.signal)).rejects.toThrow();
    expect(f.runtime.autoCompactConsecutiveFailures).toBe(1);
    expect(f.context.turnRequestState.entries).toBe(before);
    expect(f.runtime.messageHistory.toRuntimeEntries()).toEqual(before);
    expect(f.events.some((event) => event.type === SessionEventType.CompactBoundary)).toBe(false);
  });

  it("recovers protected messages and prior segments in live order, without resurrecting old replies", async () => {
    const entries = [
      user("task"),
      reply("a"),
      reply("b"),
      user("[keep] pin"),
      reply("c"),
      reply("d"),
      reply("e"),
    ];
    const f = fixture(entries, true);
    const sessionID = f.sessionId;
    await f.runtime.ensureSessionPersisted("task", f.trace);
    let parentID = createMessageId();
    for (const entry of entries) {
      if (entry.kind === "attachment") continue;
      const messageID = createMessageId();
      if (entry.message.role === "user") {
        parentID = messageID;
        await f.runtime.persistUserPrompt(
          messageID,
          String(entry.message.content),
          undefined,
          f.trace,
        );
      } else {
        await f.store.saveMessage({
          id: messageID,
          sessionID,
          role: "assistant",
          time: { created: 1 },
          agent: "test",
          parentID,
          mode: "test",
          path: { cwd: ".", root: "." },
          cost: 0,
          tokens: { input: 2, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        });
        await f.store.savePart({
          id: createPartId(),
          sessionID,
          messageID,
          type: "text",
          text: String(entry.message.content),
        });
      }
    }
    expect(await f.run(10, { trigger: 4 })).toBe(true);
    expect(await f.run(95)).toBe(false);
    const cold = new MessageHistoryImpl();
    await hydrateMessageHistoryFromSession({
      history: cold,
      messages: await f.store.messages({ sessionID }),
    });
    expect(conversation(cold.toRuntimeEntries())).toEqual(
      conversation(f.context.turnRequestState.entries),
    );
    expect(assistants(cold.toRuntimeEntries())).toHaveLength(1);
  });
});
