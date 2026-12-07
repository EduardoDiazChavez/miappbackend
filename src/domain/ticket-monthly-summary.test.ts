import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMonthlyTicketSummary, getCalendarYearRange } from "./ticket-monthly-summary.js";

test("calendar year range spans January through the next January", () => {
  const { start, end } = getCalendarYearRange(2026);

  assert.equal(start.toISOString(), "2026-01-01T00:00:00.000Z");
  assert.equal(end.toISOString(), "2027-01-01T00:00:00.000Z");
});

test("monthly ticket summary contains all twelve months and fills missing values with zero", () => {
  const summary = buildMonthlyTicketSummary(
    2026,
    new Map([["2026-02", 3]]),
    new Map([["2026-12", 24.5]]),
  );

  assert.equal(summary.length, 12);
  assert.deepEqual(
    summary.map(({ key }) => key),
    Array.from({ length: 12 }, (_value, index) => `2026-${String(index + 1).padStart(2, "0")}`),
  );
  assert.deepEqual(summary[0], {
    key: "2026-01",
    month: new Intl.DateTimeFormat("es", { month: "short", timeZone: "UTC" }).format(
      new Date(Date.UTC(2026, 0, 1)),
    ),
    tickets: 0,
    hours: 0,
  });
  assert.equal(summary[1]?.tickets, 3);
  assert.equal(summary[11]?.hours, 24.5);
});
