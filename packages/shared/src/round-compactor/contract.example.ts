import { defaultRoundCompactorSettings, roundCompactorSettingsSchema } from "./contract.js";

export const example = roundCompactorSettingsSchema.parse({
  ...defaultRoundCompactorSettings,
  rules: [{ enabled: true, provider: "local", model: "*", trigger: 50, limit: 60 }],
});
