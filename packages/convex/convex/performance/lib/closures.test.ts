import { describe, expect, it } from "vitest";

import { isWorkday, monthWorkdays, parseISODate } from "./workdays";

describe("office closures", () => {
  it("December 2026 ends on the 23rd", () => {
    expect(isWorkday(parseISODate("2026-12-23"))).toBe(true);
    for (const d of ["2026-12-24", "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31"]) {
      expect(isWorkday(parseISODate(d))).toBe(false);
    }
    expect(monthWorkdays("2026-12")).toBe(17);
  });

  it("leaves other years alone", () => {
    expect(isWorkday(parseISODate("2027-12-29"))).toBe(true);
  });
});
