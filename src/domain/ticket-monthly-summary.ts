export type MonthlyTicketSummary = {
  key: string;
  month: string;
  tickets: number;
  hours: number;
};

export function getCalendarYearRange(year: number) {
  return {
    start: new Date(Date.UTC(year, 0, 1)),
    end: new Date(Date.UTC(year + 1, 0, 1)),
  };
}

export function buildMonthlyTicketSummary(
  year: number,
  monthlyCountsByKey: ReadonlyMap<string, number>,
  monthlyHoursByKey: ReadonlyMap<string, number>,
): MonthlyTicketSummary[] {
  return Array.from({ length: 12 }, (_value, index) => {
    const date = new Date(Date.UTC(year, index, 1));
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    return {
      key,
      month: new Intl.DateTimeFormat("es", { month: "short", timeZone: "UTC" }).format(date),
      tickets: monthlyCountsByKey.get(key) ?? 0,
      hours: monthlyHoursByKey.get(key) ?? 0,
    };
  });
}
