import { roundCompactorSettingsSchema, type RoundCompactorSettings } from "@zcode/shared";

export type RoundPolicy = Omit<RoundCompactorSettings, "enabled" | "rules"> & {
  trigger: number;
  limit: number;
};

export function resolveRoundPolicy(
  input: unknown,
  route: { providerId: string; modelId: string },
): RoundPolicy | undefined {
  if (input == null) return;
  const result = roundCompactorSettingsSchema.safeParse(input);
  if (!result.success || !result.data.enabled) return;
  const { rules, enabled: _enabled, ...defaults } = result.data;
  let best = -1;
  let policy: RoundPolicy | undefined;
  for (const rule of rules) {
    if (
      !rule.enabled ||
      (rule.provider !== "*" && rule.provider !== route.providerId) ||
      (rule.model !== "*" && rule.model !== route.modelId)
    )
      continue;
    const score = (rule.provider === "*" ? 0 : 2) + (rule.model === "*" ? 0 : 1);
    if (score <= best) continue;
    best = score;
    policy = {
      ...defaults,
      retain: rule.retain ?? defaults.retain,
      trigger: rule.trigger,
      limit: rule.limit,
    };
  }
  return policy;
}

type Messages = readonly { role: string }[];
function assistantCount(messages: Messages): number {
  return messages.reduce((n, message) => (message.role === "assistant" ? n + 1 : n), 0);
}

export function shouldCompactRounds(policy: RoundPolicy, messages: Messages): boolean {
  return assistantCount(messages) >= policy.trigger;
}

export function assertRoundLimit(policy: RoundPolicy | undefined, messages: Messages): void {
  if (!policy) return;
  const actual = assistantCount(messages);
  if (actual > policy.limit) {
    throw new Error(
      `轮次压缩：当前请求有 ${actual} 条 assistant 消息，超过硬限制 ${policy.limit}。请求未发送，请检查保护范围或调整规则。`,
    );
  }
}
