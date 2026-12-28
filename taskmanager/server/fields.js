// Validation for task fields, whoever they come from: the browser or Claude.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { localDate } from './ics.js';

const date = z.string().regex(/^\d{4}-\d\d-\d\d$/).refine((s) => { const d = new Date(`${s}T12:00:00`); return !isNaN(d) && localDate(d) === s; }, 'Not a real date');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

export const TaskPatch = z.object({
  title: z.string().trim().min(1).max(500),
  notes: z.string().max(20000),
  priority: z.number().int().min(0).max(3),
  estimate: z.number().int().min(5).max(1440).nullable(),
  due: date.nullable(),
  start: z.iso.datetime({ offset: true }).transform((s) => new Date(s).toISOString()).nullable(),
  done: z.boolean(),
  list: z.string().trim().max(60),
  subtasks: z.array(z.object({ id: z.string().max(60), title: z.string().trim().min(1).max(500), done: z.boolean() })).max(100),
}).partial().strict();

export const SettingsPatch = z.object({
  dayStart: time, dayEnd: time,
  alertMinutes: z.number().int().min(0).max(1440).nullable(),
  timezone: z.string().refine((tz) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } }),
}).partial().strict();

export const PlanItems = z.array(z.object({ taskId: z.string(), start: z.iso.datetime(), minutes: z.number().int().min(5).max(1440) })).max(50);
export const PlanDate = date;

export const steps = (titles) => titles.map((title) => ({ id: randomUUID(), title, done: false }));
const minutes = (n) => Math.min(1440, Math.max(5, Math.round(n)));

/** Turns one of Claude's actions into validated task fields. */
export function actionFields(a) {
  const out = {};
  if (a.title) out.title = a.title;
  if (a.notes) out.notes = a.notes;
  if (a.due) out.due = a.due;
  if (a.start) { const d = new Date(a.start); if (isNaN(d)) throw new Error('bad start time'); out.start = d.toISOString(); }
  if (a.estimate_minutes) out.estimate = minutes(a.estimate_minutes);
  if (a.priority) out.priority = ['none', 'low', 'medium', 'high'].indexOf(a.priority);
  if (a.list) out.list = a.list;
  if (a.subtasks?.length) out.subtasks = steps(a.subtasks);
  for (const f of a.clear) out[f] = f === 'due' || f === 'start' ? null : '';
  return TaskPatch.parse(out);
}

/** Applies Claude's actions; ones that name an unknown task or hold bad values are counted and skipped. */
export function applyActions(store, actions) {
  let skipped = 0;
  for (const a of actions) {
    try {
      if (a.type === 'create') {
        const fields = actionFields(a);
        if (!fields.title) throw new Error('no title');
        store.create(fields);
        continue;
      }
      const task = store.find(a.task_id);
      if (!task) throw new Error('unknown task');
      if (a.type === 'delete') store.remove(task.id);
      else if (a.type === 'complete') store.update(task, { done: true });
      else {
        const fields = actionFields(a);
        if (fields.subtasks) fields.subtasks = [...task.subtasks, ...fields.subtasks];
        store.update(task, a.type === 'reopen' ? { ...fields, done: false } : fields);
      }
    } catch (e) { skipped++; console.error('Skipped a suggested change:', e.message); }
  }
  return skipped;
}
