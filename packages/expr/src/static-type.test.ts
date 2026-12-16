import { describe, expect, it } from "vitest";
import { templateStaticType } from "./static-type.js";

const t = (text: string) => templateStaticType(text).type;

describe("templateStaticType", () => {
  it("knows literals, arithmetic, comparisons, calls and concatenation", () => {
    expect(t("{{ len(state.x ?? []) }}")).toBe("number");
    expect(t("{{ 1 + 2 }}")).toBe("number");
    expect(t("{{ -state.a }}")).toBe("number");
    expect(t("{{ state.a * 2 }}")).toBe("number");
    expect(t("{{ state.a >= 2 }}")).toBe("boolean");
    expect(t("{{ true }}")).toBe("boolean");
    expect(t("{{ 'a' }}")).toBe("string");
    expect(t("{{ 'a' + state.x }}")).toBe("string");
    expect(t("{{ state.x + 'a' }}")).toBe("string");
    expect(t("plain")).toBe("string");
    expect(t("a {{ state.x }}")).toBe("string");
    expect(templateStaticType("{{ len(x) }}").expr).toBe("len(x)");
  });

  it("is silent about anything value-dependent", () => {
    for (const text of ["{{ state.a }}", "{{ state.a + 1 }}", "{{ state.a ?? 1 }}", "{{ state.a || 1 }}", "{{ c ? 1 : 'x' }}", "{{ nope(1) }}", "{{ null }}", "{{ ( }}", "{{ [1] }}"]) {
      expect(t(text), text).toBeUndefined();
    }
    expect(t("{{ state.a ?? 1 }}")).toBeUndefined();
    expect(t("{{ 1 ?? 2 }}")).toBe("number");
  });
});
