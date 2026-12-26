import { z } from "zod";

const count = z.int().min(1).max(100_000);
const id = z.string().trim().min(1);
const ruleSchema = z.object({
  enabled: z.boolean(),
  provider: id,
  model: id,
  limit: count,
  retain: count.optional(),
  trigger: count,
});
const options = z.object({
  strategy: z.enum(["hybrid", "merge", "summary"]),
  dynamicRetain: z.boolean(),
  summaryPercent: z.int().min(1).max(100),
  protectTask: z.boolean(),
  protectUsers: z.int().min(0).max(100),
  segmentHistory: z.boolean(),
  historySegments: z.int().min(1).max(100),
  retain: count,
});
export const roundCompactorSettingsSchema = options
  .extend({ enabled: z.boolean(), rules: z.array(ruleSchema) })
  .refine(({ retain, rules }) =>
    rules.every((rule) => (rule.retain ?? retain) < rule.trigger && rule.trigger <= rule.limit),
  );

export type RoundCompactorSettings = z.infer<typeof roundCompactorSettingsSchema>;
export const defaultRoundCompactorSettings: RoundCompactorSettings = {
  enabled: true,
  strategy: "hybrid",
  dynamicRetain: true,
  summaryPercent: 80,
  protectTask: true,
  protectUsers: 5,
  segmentHistory: true,
  historySegments: 5,
  retain: 20,
  rules: [],
};
