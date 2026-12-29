import { describe, expect, it } from "vitest";
import { en } from "./en";
import { zhCN } from "./zh-CN";

function collectLeafEntries(
  obj: Record<string, unknown>,
  prefix = ""
): Array<[string, unknown]> {
  const entries: Array<[string, unknown]> = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      entries.push(...collectLeafEntries(v as Record<string, unknown>, full));
    } else {
      entries.push([full, v]);
    }
  }
  return entries.sort((a, b) => a[0].localeCompare(b[0]));
}

describe("desktop i18n parity", () => {
  it("keeps en and zh-CN keys strictly aligned with non-empty strings", () => {
    const enEntries = collectLeafEntries(en as unknown as Record<string, unknown>);
    const zhEntries = collectLeafEntries(zhCN as unknown as Record<string, unknown>);
    expect(zhEntries.map(([k]) => k)).toEqual(enEntries.map(([k]) => k));
    expect(enEntries.length).toBeGreaterThan(80);
    for (const [k, v] of [...enEntries, ...zhEntries]) {
      expect(typeof v, `key ${k} must be string`).toBe("string");
      expect((v as string).trim().length, `key ${k} must be non-empty`).toBeGreaterThan(0);
    }
  });
});
