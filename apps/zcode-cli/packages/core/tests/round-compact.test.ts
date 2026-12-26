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
    expect(
      f.generate.mock.calls.some(([req]) => JSON.stringify(req.messages).includes("short summary")),
    ).toBe(true);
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
    expect(await f.run(usage, { trigger: 9, limit: 10, dynamicRetain: true })).toBe(true);
    expect(assistants(f.context.turnRequestState.entries)).toHaveLength(count);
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

  it("bounds repeated passes even when every other message is pinned", async () => {
    const f = fixture(replies(12).flatMap((entry, i) => [user(`[keep] ${i}`), entry]));
    expect(await f.run(20, { strategy: "merge" })).toBe(true);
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
    expect(await f.run(95)).toBe(true);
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
