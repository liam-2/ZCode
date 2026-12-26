import type {
  CompactPreservedSegment,
  MessageId,
  SessionId,
  SessionStorePort,
} from "@zcode/contracts";
import {
  compactBoundaryFromMessage,
  isCompactPreservableSessionMessage,
} from "../../agent/compact-session.js";
import type { RoundCompactPlan } from "../../compact/round-selection.js";
import { activeSessionMessages } from "../../agent/session-history-hydrator.js";
import { isRuntimeAttachmentEntry, type RuntimeMessageEntry } from "../../agent/message-history.js";
import { groupByAssistantStartedRounds } from "../../compact/rounds.js";
import { SYSTEM_REMINDER_PERSISTED_SOURCES } from "../../system-reminder/source.js";

export async function selectPersistedCompactTail(input: {
  sessionStore: SessionStorePort;
  sessionId: SessionId;
  summaryMessageId: MessageId;
  groupsPreserved: number;
  round?: RoundCompactPlan;
}): Promise<{
  preservedSegment?: CompactPreservedSegment;
  keptMessageCount: number;
  roundMessageIds?: MessageId[];
}> {
  if (!input.round && input.groupsPreserved <= 0) return { keptMessageCount: 0 };
  const [messages, session] = await Promise.all([
    input.sessionStore.messages({ sessionID: input.sessionId }),
    input.sessionStore.getSession(input.sessionId),
  ]);
  const revert = session?.revert;
  const active = activeSessionMessages(messages, {
    branchCutAfterMessageId: revert?.branchCutAfterMessageID,
    rewindCreatedMessageId: revert?.createdMessageID,
    rewindKeptMessageIds: revert?.keptMessageIDs,
    rewindTargetMessageId: revert?.targetMessageID,
  });
  if (input.round) {
    // 一个连续 head/tail 不能表达保护项前后的区间。只记录活跃分支上的 ID 顺序，
    // 不复制对话正文；上次的 checkpoint 也是一条可单独保留或合并的记录。
    const { firstGroup, lastGroup, totalGroups, consolidated } = input.round;
    const replaced = new Set(consolidated);
    const kept = active.filter((message) => {
      const boundary = compactBoundaryFromMessage(message);
      if (boundary) return !replaced.delete(boundary.boundaryId);
      return isCompactPreservableSessionMessage(message);
    });
    const positions = kept.flatMap((message, index) =>
      message.info.role === "assistant" ? [index] : [],
    );
    const start = positions[firstGroup];
    const end = positions[lastGroup];
    if (
      positions.length !== totalGroups ||
      replaced.size ||
      start === undefined ||
      end === undefined
    ) {
      throw new Error("Round compact history changed before persistence");
    }
    const roundMessageIds = kept.map((message) => message.info.id);
    roundMessageIds.splice(start, end - start + 1, input.summaryMessageId);
    return { roundMessageIds, keptMessageCount: roundMessageIds.length - 1 };
  }
  // 原因：runtime 与数据库的 user/attachment 数量不是一一对应，尤其 synthetic
  // 来源改变后会错位。复用 compact 的 assistant 分组，数量只统计选定结果。
  const kept = groupByAssistantStartedRounds(
    active.filter(isCompactPreservableSessionMessage),
    (message) => message.info.role,
  )
    .slice(-input.groupsPreserved)
    .flat();
  if (kept.length === 0) return { keptMessageCount: 0 };
  return {
    keptMessageCount: kept.length,
    preservedSegment: {
      anchorMessageId: input.summaryMessageId,
      headMessageId: kept[0]!.info.id,
      tailMessageId: kept.at(-1)!.info.id,
    },
  };
}

/** 无 SessionStore 时仅用于统计，不能用此数量选择持久化区间。 */
export function countCompactPreservedRuntimeMessages(
  entries: readonly RuntimeMessageEntry[],
): number {
  return entries.filter((entry) => {
    if (isRuntimeAttachmentEntry(entry)) {
      return SYSTEM_REMINDER_PERSISTED_SOURCES.some((source) => source === entry.metadata.source);
    }
    return entry.message.role === "assistant" || entry.message.role === "user";
  }).length;
}
