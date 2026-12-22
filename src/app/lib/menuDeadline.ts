import type { MenuDay } from '@/app/types';

const TIME_ZONE = 'Europe/Prague';

// Výjimky z běžné uzávěrky: den rozvozu (YYYY-MM-DD) → uzávěrka v pražském
// čase (YYYY-MM-DDTHH:mm). Např. vánoční rozvoz má uzávěrku podle letáku.
const DEADLINE_OVERRIDES: Record<string, string> = {
  '2026-12-23': '2026-12-22T14:00',
};

// Převede pražský místní čas (YYYY-MM-DDTHH:mm) na okamžik nezávisle na časové
// zóně běhového prostředí — server běží v UTC, prohlížeč v zóně zákazníka.
function pragueTime(localDateTime: string): Date {
  const asUtc = new Date(`${localDateTime}:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(asUtc);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value);
  const pragueWallClockAsUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second')
  );
  const offsetMs = pragueWallClockAsUtc - asUtc.getTime();
  return new Date(asUtc.getTime() - offsetMs);
}

export function getOrderDeadline(date: string): Date {
  const override = DEADLINE_OVERRIDES[date];
  if (override) return pragueTime(override);

  // Běžně do 10:00 (pražského času) předchozího dne.
  const previousDay = new Date(`${date}T00:00:00Z`);
  previousDay.setUTCDate(previousDay.getUTCDate() - 1);
  return pragueTime(`${previousDay.toISOString().slice(0, 10)}T10:00`);
}

export function isDateOrderable(date: string, now: Date = new Date()): boolean {
  return now < getOrderDeadline(date);
}

export function getOrderableDays(days: MenuDay[], now: Date = new Date()): MenuDay[] {
  return days.filter((d) => isDateOrderable(d.date, now));
}
