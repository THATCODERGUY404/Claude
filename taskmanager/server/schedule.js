// Finds room for tasks between calendar events. Claude picks and orders; this code does the arithmetic,
// so a plan can never overlap a meeting or fall outside working hours.
import { localDate } from './ics.js';

const STEP = 15 * 60000;
export const at = (date, time) => new Date(`${date}T${time}:00`);

export function busyBlocks(date, events, tasks, ignore = new Set()) {
  const from = +at(date, '00:00');
  const to = new Date(from); to.setDate(to.getDate() + 1);
  return [
    ...events.filter((e) => e.busy).map((e) => [Date.parse(e.start), Date.parse(e.end)]),
    ...tasks.filter((t) => t.start && !t.done && !ignore.has(t.id)).map((t) => [Date.parse(t.start), Date.parse(t.start) + (t.estimate || 30) * 60000]),
  ].filter(([s, e]) => e > from && s < +to).sort((a, b) => a[0] - b[0]);
}

/** items: [{taskId, minutes, notBefore?: 'HH:MM', reason?}] in order of importance. */
export function place({ date, items, busy, settings, now = new Date() }) {
  let open = +at(date, settings.dayStart);
  const close = +at(date, settings.dayEnd);
  if (localDate(now) === date) open = Math.max(open, Math.ceil(+now / STEP) * STEP);
  const blocks = [...busy];
  const placed = [], unplaced = [];
  for (const item of items) {
    const length = item.minutes * 60000;
    let start = Math.max(open, item.notBefore ? +at(date, item.notBefore) : 0);
    for (const [s, e] of blocks.sort((a, b) => a[0] - b[0])) {
      if (s < start + length && e > start) start = Math.ceil(e / STEP) * STEP;
    }
    if (start + length > close) { unplaced.push(item); continue; }
    blocks.push([start, start + length]);
    placed.push({ ...item, start: new Date(start).toISOString() });
  }
  return { placed: placed.sort((a, b) => (a.start < b.start ? -1 : 1)), unplaced };
}

/** Tasks worth considering for a plan: open, and either unscheduled or left over from the past. */
export const candidates = (tasks, now = new Date()) =>
  tasks.filter((t) => !t.done && (!t.start || Date.parse(t.start) + (t.estimate || 30) * 60000 < +now));

/** Ordering used when no AI key is set up: due soonest first, then priority. */
export function simplePlan(tasks, date) {
  const rank = (t) => [!t.due ? 1e9 : Math.max(0, Date.parse(t.due) - Date.parse(date)), -t.priority];
  return tasks.map((t) => ({ t, r: rank(t) })).sort((a, b) => a.r[0] - b.r[0] || a.r[1] - b.r[1])
    .slice(0, 8).map(({ t }) => ({ taskId: t.id, minutes: t.estimate || 30, notBefore: null, reason: '' }));
}
