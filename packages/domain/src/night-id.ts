import type { NightId } from '@laodou/contracts';

const shanghaiFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hour12: false,
});

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Compute business night identifier (`YYYY-MM-DD`) in `Asia/Shanghai`,
 * splitting each business night at 12:00 noon (`[12:00, next 12:00)`).
 */
export function computeNightId(epochMs: number): NightId {
  // TODO(P2): Validate epochMs within ECMAScript Date range [-8.64e15, 8.64e15] at event ingestion boundary.
  if (!Number.isFinite(epochMs)) {
    throw new RangeError(`computeNightId expected finite epochMs, got ${epochMs}`);
  }

  const parts = shanghaiFormatter.formatToParts(new Date(epochMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;

  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value);
  }

  // Some JS/ICU builds format 00:xx with hour12:false as "24"
  if (hour === 24) {
    hour = 0;
  }

  if (hour < 12) {
    const prevDate = new Date(Date.UTC(year, month - 1, day - 1));
    const y = prevDate.getUTCFullYear();
    const m = prevDate.getUTCMonth() + 1;
    const d = prevDate.getUTCDate();
    return `${y}-${pad2(m)}-${pad2(d)}`;
  }

  return `${year}-${pad2(month)}-${pad2(day)}`;
}
