const DHAKA_UTC_OFFSET_MS = 6 * 60 * 60 * 1000;

/** Returns the current Bangladesh calendar day as UTC instants. */
export function getDhakaTodayRange(now: Date = new Date()): {
  start: Date;
  end: Date;
} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Dhaka',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  const startMs =
    Date.UTC(value('year'), value('month') - 1, value('day')) -
    DHAKA_UTC_OFFSET_MS;

  return {
    start: new Date(startMs),
    end: new Date(startMs + 24 * 60 * 60 * 1000 - 1),
  };
}

/** Returns the current Bangladesh calendar month-to-date as UTC instants. */
export function getDhakaMonthToDateRange(now: Date = new Date()): {
  start: Date;
  end: Date;
} {
  const today = getDhakaTodayRange(now);
  const dayOfMonth = Number(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Dhaka',
      day: '2-digit',
    }).format(now),
  );

  return {
    start: new Date(
      today.start.getTime() - (dayOfMonth - 1) * 24 * 60 * 60 * 1000,
    ),
    end: today.end,
  };
}

/**
 * Share of the current Bangladesh month covered by someone who started at
 * `startedAt`: 1 for a full month, or the days from the start date (inclusive)
 * to the end of the month over the days in the month.
 */
export function getDhakaMonthShareSince(
  startedAt: Date,
  now: Date = new Date(),
): number {
  const monthStart = getDhakaMonthToDateRange(now).start.getTime();
  const nextMonthStart = getDhakaMonthToDateRange(
    new Date(monthStart + 32 * 24 * 60 * 60 * 1000),
  ).start.getTime();
  const firstDay = Math.max(
    monthStart,
    getDhakaTodayRange(startedAt).start.getTime(),
  );
  return (
    Math.max(0, nextMonthStart - firstDay) / (nextMonthStart - monthStart)
  );
}

/** Same share, but 0 until the last day of the month. */
export function getDhakaCompletedMonthShare(
  startedAt: Date,
  now: Date = new Date(),
): number {
  const tomorrow = new Date(getDhakaTodayRange(now).end.getTime() + 1);
  const isLastDay =
    getDhakaMonthToDateRange(tomorrow).start.getTime() === tomorrow.getTime();
  return isLastDay ? getDhakaMonthShareSince(startedAt, now) : 0;
}
