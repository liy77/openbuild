/** Five-field cron expressions and daily times, in local time. */
export type Cron = { minute: Set<number>; hour: Set<number>; day: Set<number>; month: Set<number>; weekday: Set<number>; anyDay: boolean; anyWeekday: boolean };

function field(text: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const step = m[4] ? Number(m[4]) : 1;
    const from = m[1] === "*" ? min : Number(m[2]);
    // "5/10" counts from 5 to the end.
    const to = m[1] === "*" ? max : m[3] !== undefined ? Number(m[3]) : m[4] ? max : from;
    if (!step || from < min || to > max || from > to) return null;
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
}

/** null when the expression is not understood. Weekday 0 and 7 are Sunday. */
export function parseCron(text: string): Cron | null {
  const p = String(text).trim().split(/\s+/);
  if (p.length !== 5) return null;
  const minute = field(p[0], 0, 59), hour = field(p[1], 0, 23), day = field(p[2], 1, 31), month = field(p[3], 1, 12), weekday = field(p[4], 0, 7);
  if (!minute || !hour || !day || !month || !weekday) return null;
  if (weekday.delete(7)) weekday.add(0);
  return { minute, hour, day, month, weekday, anyDay: p[2].startsWith("*"), anyWeekday: p[4].startsWith("*") };
}

/** "09:30" as a cron that runs once a day. */
export function parseDaily(text: string): Cron | null {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(text).trim());
  return m ? parseCron(`${Number(m[2])} ${Number(m[1])} * * *`) : null;
}

/** The first matching minute after `after`, or null if there is none (such as 30 February). */
export function nextRun(cron: Cron, after: Date): Date | null {
  const hours = [...cron.hour].sort((a, b) => a - b);
  const minutes = [...cron.minute].sort((a, b) => a - b);
  // Five years covers 29 February.
  for (let i = 0; i < 366 * 5; i++) {
    const date = new Date(after.getFullYear(), after.getMonth(), after.getDate() + i);
    if (!cron.month.has(date.getMonth() + 1)) continue;
    const byDay = cron.day.has(date.getDate()), byWeekday = cron.weekday.has(date.getDay());
    // As in cron: when both are restricted, either one is enough.
    if (!(cron.anyDay || cron.anyWeekday ? byDay && byWeekday : byDay || byWeekday)) continue;
    for (const h of hours) {
      for (const m of minutes) {
        const at = new Date(date.getFullYear(), date.getMonth(), date.getDate(), h, m);
        if (at > after) return at;
      }
    }
  }
  return null;
}
