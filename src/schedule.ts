// Job schedules, all UTC: an interval ('5m', '2h', '1d'; at least one minute) or a 5-field cron expression
// (minute hour day-of-month month day-of-week). Fields take *, lists (1,15), ranges (1-5) and steps (*/10, 0-30/10).
export type Schedule =
  | { kind: 'interval'; ms: number }
  | { kind: 'cron'; minutes: Set<number>; hours: Set<number>; days: Set<number>; months: Set<number>; weekdays: Set<number>; anyDay: boolean; anyWeekday: boolean };

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of week', min: 0, max: 7 }
] as const;
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const MAX_INTERVAL_MS = 30 * UNIT_MS.d;

function parseField(text: string, min: number, max: number, name: string): Set<number> | string {
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) return `"${part}" is not valid for ${name}`;
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1) return `step in "${part}" must be at least 1`;
    let from = min;
    let to = max;
    if (m[1] !== '*') {
      const [a, b] = (m[1] as string).split('-');
      from = Number(a);
      to = b === undefined ? (m[2] ? max : from) : Number(b);
    }
    if (from < min || to > max || from > to) return `${name} must be between ${min} and ${max} ("${part}")`;
    for (let v = from; v <= to; v += step) out.add(name === 'day of week' && v === 7 ? 0 : v);
  }
  return out;
}

export function parseSchedule(text: string): { schedule?: Schedule; error?: string } {
  const trimmed = text.trim();
  const interval = /^(\d+)([mhd])$/.exec(trimmed);
  if (interval) {
    const ms = Number(interval[1]) * UNIT_MS[interval[2] as 'm' | 'h' | 'd'];
    if (ms < UNIT_MS.m) return { error: 'The shortest interval is 1m' };
    if (ms > MAX_INTERVAL_MS) return { error: 'The longest interval is 30d; use a cron expression for rarer jobs' };
    return { schedule: { kind: 'interval', ms } };
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return { error: `"${text}" is neither an interval like 5m, 2h, 1d nor a 5-field cron expression like "0 3 * * *"` };
  const sets: Set<number>[] = [];
  for (const [i, part] of parts.entries()) {
    const f = FIELDS[i] as (typeof FIELDS)[number];
    const parsed = parseField(part, f.min, f.max, f.name);
    if (typeof parsed === 'string') return { error: parsed };
    sets.push(parsed);
  }
  const [minutes, hours, days, months, weekdays] = sets as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  return { schedule: { kind: 'cron', minutes, hours, days, months, weekdays, anyDay: parts[2] === '*', anyWeekday: parts[4] === '*' } };
}

// The first run strictly after `after`.
export function nextRun(schedule: Schedule, after: Date): Date {
  if (schedule.kind === 'interval') return new Date(after.getTime() + schedule.ms);
  const t = new Date(after.getTime());
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(t.getUTCMinutes() + 1);
  // Skips ahead a day or an hour when those cannot match, so rare schedules stay cheap.
  for (let guard = 0; guard < 2_000_000; guard++) {
    const dayOk = schedule.anyDay && schedule.anyWeekday ? true
      : schedule.anyDay ? schedule.weekdays.has(t.getUTCDay())
        : schedule.anyWeekday ? schedule.days.has(t.getUTCDate())
          : schedule.days.has(t.getUTCDate()) || schedule.weekdays.has(t.getUTCDay());
    if (!schedule.months.has(t.getUTCMonth() + 1) || !dayOk) { t.setUTCHours(0, 0, 0, 0); t.setUTCDate(t.getUTCDate() + 1); continue; }
    if (!schedule.hours.has(t.getUTCHours())) { t.setUTCMinutes(0, 0, 0); t.setUTCHours(t.getUTCHours() + 1); continue; }
    if (!schedule.minutes.has(t.getUTCMinutes())) { t.setUTCMinutes(t.getUTCMinutes() + 1); continue; }
    return t;
  }
  throw new Error('The cron expression never matches (for example 31 February)');
}
