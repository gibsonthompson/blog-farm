/**
 * Per-business autopilot schedule.
 *
 * Each business has run_hours (0-23, in its own time zone), run_days (0 = Sunday)
 * and a timezone. One cron fires every hour (/api/cron/tick) and starts the
 * autopilot for every business whose schedule includes that hour. Changing the
 * schedule is a dashboard setting; no code or vercel.json change needed.
 */

export const TIMEZONES = [
  { value: 'America/Los_Angeles', label: 'Pacific' },
  { value: 'America/Denver', label: 'Mountain' },
  { value: 'America/Chicago', label: 'Central' },
  { value: 'America/New_York', label: 'Eastern' },
];

// Hour (0-23) and weekday (0-6) right now in a time zone.
export function localNow(timezone, date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone || 'America/New_York', hour: 'numeric', hourCycle: 'h23', weekday: 'short' }).formatToParts(date);
  const hour = Number(parts.find(p => p.type === 'hour')?.value) % 24;
  const wd = parts.find(p => p.type === 'weekday')?.value;
  return { hour, day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wd) };
}

export function isDue(biz, date = new Date()) {
  const hours = biz.run_hours || [];
  const days = biz.run_days?.length ? biz.run_days : [0, 1, 2, 3, 4, 5, 6];
  if (!hours.length) return false;
  const { hour, day } = localNow(biz.timezone, date);
  return hours.includes(hour) && days.includes(day);
}

// The next scheduled run, as a Date, within the next 8 days (null if none).
export function nextRun(biz, from = new Date()) {
  const start = new Date(from);
  start.setMinutes(5, 0, 0);
  if (start <= from) start.setHours(start.getHours() + 1);
  for (let i = 0; i < 24 * 8; i++) {
    const t = new Date(start.getTime() + i * 3600 * 1000);
    if (isDue(biz, t)) return t;
  }
  return null;
}

export function hourLabel(h) {
  const n = ((h + 11) % 12) + 1;
  return `${n} ${h < 12 ? 'AM' : 'PM'}`;
}
