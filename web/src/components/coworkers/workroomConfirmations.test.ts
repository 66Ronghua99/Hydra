import { describe, expect, it } from "vitest";
import { translate, type Locale, type TranslateFn } from "../../i18n/index.js";
import { EN_COWORKERS } from "../../i18n/locales/en/coworkers.js";
import { ZH_CN_COWORKERS } from "../../i18n/locales/zh-CN/coworkers.js";
import {
  buildWorkroomConfirmation,
  type WorkroomConfirmAction,
} from "./workroomConfirmations.js";

function makeTranslator(locale: Locale): TranslateFn {
  return (key, params) => translate(locale, key, params);
}

const ALL_CASES: Array<{
  label: string;
  action: WorkroomConfirmAction;
  expectedTone: "warning" | "danger";
  expectedTokens: string[];
}> = [
  {
    label: "refresh_all",
    action: { kind: "refresh_all", workroomTitle: "Release War Room" },
    expectedTone: "warning",
    expectedTokens: ["Release War Room"],
  },
  {
    label: "refresh_member",
    action: { kind: "refresh_member", memberName: "Swarm", memberId: "swarm" },
    expectedTone: "warning",
    expectedTokens: ["Swarm", "@swarm"],
  },
  {
    label: "force_reset",
    action: { kind: "force_reset", memberName: "Swarm", memberId: "swarm" },
    expectedTone: "danger",
    expectedTokens: ["Swarm", "@swarm"],
  },
  {
    label: "abort_member",
    action: { kind: "abort_member", memberName: "Aegis", memberId: "aegis" },
    expectedTone: "danger",
    expectedTokens: ["Aegis", "@aegis"],
  },
  {
    label: "remove_member",
    action: {
      kind: "remove_member",
      memberName: "Buzzkill",
      memberId: "buzzkill",
      workroomTitle: "Release War Room",
    },
    expectedTone: "danger",
    expectedTokens: ["Buzzkill", "@buzzkill", "Release War Room"],
  },
  {
    label: "pause",
    action: { kind: "pause", workroomTitle: "Release War Room" },
    expectedTone: "warning",
    expectedTokens: ["Release War Room"],
  },
  {
    label: "archive",
    action: { kind: "archive", workroomTitle: "Release War Room" },
    expectedTone: "danger",
    expectedTokens: ["Release War Room"],
  },
  {
    label: "rollback_room_memory",
    action: { kind: "rollback_room_memory", revisionId: 7 },
    expectedTone: "warning",
    expectedTokens: ["#7", "ROOM_MEMORY.md"],
  },
  {
    label: "rollback_coworker_memory",
    action: { kind: "rollback_coworker_memory", revisionId: 12, coworkerId: "swarm" },
    expectedTone: "warning",
    expectedTokens: ["#12", "@swarm", "MEMORY.md"],
  },
  {
    label: "delete_schedule",
    action: { kind: "delete_schedule", scheduleName: "Daily Standup" },
    expectedTone: "danger",
    expectedTokens: ["Daily Standup"],
  },
];

describe("workroomConfirmations", () => {
  it("builds localized, interpolated specs with exact severity tones across all 8 action classes in en & zh-CN", () => {
    const locales: Locale[] = ["en", "zh-CN"];
    for (const locale of locales) {
      const t = makeTranslator(locale);
      for (const tc of ALL_CASES) {
        const spec = buildWorkroomConfirmation(tc.action, t);
        expect(spec.tone, `${locale}:${tc.label}`).toBe(tc.expectedTone);
        expect(spec.title).not.toContain("workroom.confirm.");
        expect(spec.description).not.toContain("workroom.confirm.");
        expect(spec.confirmLabel).not.toContain("workroom.confirm.");
        expect(spec.title).not.toMatch(/\{\{.+?\}\}/);
        expect(spec.description).not.toMatch(/\{\{.+?\}\}/);
        expect(spec.confirmLabel).not.toMatch(/\{\{.+?\}\}/);
        const combined = `${spec.title} ${spec.description}`;
        for (const token of tc.expectedTokens) {
          expect(combined, `${locale}:${tc.label} missing ${token}`).toContain(token);
        }
      }
    }
  });

  it("keeps en and zh-CN workroom.confirm.* keys in exact 1:1 parity", () => {
    const enKeys = Object.keys(EN_COWORKERS)
      .filter((k) => k.startsWith("workroom.confirm."))
      .sort();
    const zhKeys = Object.keys(ZH_CN_COWORKERS)
      .filter((k) => k.startsWith("workroom.confirm."))
      .sort();
    expect(enKeys.length).toBeGreaterThanOrEqual(25);
    expect(zhKeys).toEqual(enKeys);
  });

  it("falls back to memberId when memberName is empty", () => {
    const t = makeTranslator("en");
    const spec = buildWorkroomConfirmation(
      { kind: "force_reset", memberName: "", memberId: "gr-dev" },
      t
    );
    expect(spec.title).toContain("gr-dev");
    expect(spec.title).toContain("@gr-dev");
    expect(spec.tone).toBe("danger");
  });
});
