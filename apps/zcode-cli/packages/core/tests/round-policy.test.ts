import { describe, expect, it } from "vitest";
import {
  assertRoundLimit,
  resolveRoundPolicy,
  shouldCompactRounds,
} from "../src/compact/round-policy.js";

const rule = { enabled: true, provider: "sub2api", model: "gpt-6.1-sol", trigger: 90, limit: 100 };
const config = {
  enabled: true,
  strategy: "hybrid",
  dynamicRetain: true,
  summaryPercent: 80,
  protectTask: true,
  protectUsers: 5,
  segmentHistory: true,
  historySegments: 5,
  retain: 20,
  rules: [rule],
};
const route = { providerId: rule.provider, modelId: rule.model };
const messages = (n: number) => [
  ...Array.from({ length: n }, () => ({ role: "assistant" })),
  { role: "user" },
  { role: "tool" },
];

describe("round compactor", () => {
  it("defaults legacy rules to 75% and respects a valid custom target", () => {
    expect(resolveRoundPolicy(config, route)?.compressionPercent).toBe(75);
    expect(resolveRoundPolicy({ ...config, compressionPercent: 50 }, route)?.compressionPercent).toBe(50);
    for (const compressionPercent of [0, 10.5, 101]) {
      expect(resolveRoundPolicy({ ...config, compressionPercent }, route)).toBeUndefined();
    }
  });
  it("counts projected assistant messages and allows exactly the hard limit", () => {
    const policy = resolveRoundPolicy(config, route)!;
    expect(shouldCompactRounds(policy, messages(89))).toBe(false);
    expect(shouldCompactRounds(policy, messages(90))).toBe(true);
    expect(() => assertRoundLimit(policy, messages(100))).not.toThrow();
    expect(() => assertRoundLimit(policy, messages(101))).toThrow(/101.*100/);
    expect(() => assertRoundLimit(undefined, messages(101))).not.toThrow();
  });
  it("isolates providers and prefers exact routes over wildcard defaults", () => {
    expect(resolveRoundPolicy(config, { ...route, providerId: "other" })).toBeUndefined();
    const rules = [
      { ...rule, provider: "*", model: "*", trigger: 60 },
      { ...rule, model: "*", trigger: 70 },
      { ...rule, retain: 30 },
    ];
    expect(resolveRoundPolicy({ ...config, rules }, route)).toMatchObject({
      trigger: 90,
      retain: 30,
    });
    expect(resolveRoundPolicy({ ...config, rules }, { ...route, modelId: "other" })).toMatchObject({
      trigger: 70,
      retain: 20,
    });
  });
  it.each([
    undefined,
    {},
    { ...config, enabled: false },
    { ...config, rules: [{ ...rule, enabled: false }] },
    { ...config, retain: 90 },
    { ...config, rules: [{ ...rule, limit: 89 }] },
    { ...config, summaryPercent: 101 },
  ])("ignores invalid or inactive settings %#", (input) => {
    expect(resolveRoundPolicy(input, route)).toBeUndefined();
  });
});
