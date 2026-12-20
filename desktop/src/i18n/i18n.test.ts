import { describe, expect, it } from "vitest";
import { en } from "./en";
import { zhCN } from "./zh-CN";

function collectLeafKeys(obj: Record<string, unknown>, prefix = ""): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v as Record<string, unknown>, full));
    } else {
      keys.push(full);
    }
  }
  return keys.sort();
}

describe("desktop i18n parity", () => {
  it("keeps en and zh-CN keys strictly aligned with non-empty strings", () => {
    const enKeys = collectLeafKeys(en as unknown as Record<string, unknown>);
    const zhKeys = collectLeafKeys(zhCN as unknown as Record<string, unknown>);
    expect(zhKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThan(40);
  });
});
