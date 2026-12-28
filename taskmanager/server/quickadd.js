// Adds a task without AI: chrono finds the date, the rest is the title.
import * as chrono from 'chrono-node';
import { localDate } from './ics.js';

export function quickAdd(text, now = new Date()) {
  const [hit] = chrono.parse(text, now, { forwardDate: true });
  if (!hit) return { title: text };
  const before = text.slice(0, hit.index).replace(/\b(by|due|on|at|before)\s*$/i, '');
  const title = `${before} ${text.slice(hit.index + hit.text.length)}`.replace(/\s+/g, ' ').trim() || text;
  const when = hit.start.date();
  const deadline = /\b(by|due|before)\s*$/i.test(text.slice(0, hit.index));
  if (deadline || !hit.start.isCertain('hour')) return { title, due: localDate(when) };
  const estimate = hit.end ? Math.round((hit.end.date() - when) / 60000) : null;
  return { title, start: when.toISOString(), ...(estimate >= 5 && estimate <= 1440 && { estimate }) };
}
