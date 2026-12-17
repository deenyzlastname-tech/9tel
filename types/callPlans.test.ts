import { describe, expect, it } from "@jest/globals";
import { resolveCallPlan } from "./callPlans";

describe("resolveCallPlan", () => {
  it("applies Airbundle to an Airbundle account calling another 9tel user", () => {
    expect(resolveCallPlan("9tel", true)).toBe("airbundle");
  });

  it("treats a 9tel destination without an Airbundle as a credits-billed call, not a free one", () => {
    expect(resolveCallPlan("9tel", false)).toBe("prepaid");
  });

  it("uses Airbundle minutes for carrier calls before falling back to Prepaid", () => {
    expect(resolveCallPlan("carrier", true)).toBe("airbundle");
    expect(resolveCallPlan("carrier", false)).toBe("prepaid");
  });

  it("fails open to unmetered when the destination can't be classified", () => {
    expect(resolveCallPlan("unknown", false)).toBe("unmetered");
    expect(resolveCallPlan("unknown", true)).toBe("unmetered");
  });
});
