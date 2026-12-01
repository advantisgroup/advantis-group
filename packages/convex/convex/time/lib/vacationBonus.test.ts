import { describe, expect, it } from "vitest";

import { defaultVacationDays, nextYearVacationDays } from "./vacation";

describe("one-off vacation bonus", () => {
  it("adds the 2027 day only in 2027", () => {
    expect(defaultVacationDays(2026)).toBe(24);
    expect(defaultVacationDays(2027)).toBe(25);
    expect(defaultVacationDays(2028)).toBe(24);
  });

  it("takes last year's bonus off when opening the next year", () => {
    expect(nextYearVacationDays(24, 2027)).toBe(25);
    expect(nextYearVacationDays(28, 2027)).toBe(29);
    expect(nextYearVacationDays(25, 2028)).toBe(24);
    expect(nextYearVacationDays(29, 2028)).toBe(28);
    expect(nextYearVacationDays(undefined, 2027)).toBe(25);
  });
});
