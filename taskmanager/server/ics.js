// Converts between tasks and iCalendar events, and expands other calendars' events for display.
import ICAL from 'ical.js';

const DONE = '✓ ';
const pad = (n) => String(n).padStart(2, '0');
export const localDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const clean = (s) => (s ?? '').replace(/\r\n?/g, '\n').trim();
const icalDate = (s) => new ICAL.Time({ ...Object.fromEntries(['year', 'month', 'day'].map((k, i) => [k, Number(s.split('-')[i])])), isDate: true });
const utc = (iso) => ICAL.Time.fromJSDate(new Date(iso), true);

/** What a task looks like on the calendar. `when` is null if it should have no event. */
export function project(task) {
  let when = null;
  if (task.onCalendar && task.start) when = `T|${new Date(Math.floor(Date.parse(task.start) / 1000) * 1000).toISOString()}|${task.estimate || 30}`;
  else if (task.onCalendar && task.due) when = `D|${task.due}`;
  return { title: clean(task.title) || 'Untitled', notes: clean(task.notes), done: !!task.done, when };
}

/** The reverse: calendar fields to task fields. */
export function unproject(fields) {
  const out = {};
  for (const k of ['title', 'notes', 'done']) if (k in fields) out[k] = fields[k];
  if (fields.when) {
    const [kind, value, minutes] = fields.when.split('|');
    if (kind === 'T') Object.assign(out, { start: value, estimate: Number(minutes) });
    else Object.assign(out, { start: null, due: value });
  }
  return out;
}

function parse(ics) {
  const root = new ICAL.Component(ICAL.parse(ics));
  for (const tz of root.getAllSubcomponents('vtimezone')) {
    const tzid = tz.getFirstPropertyValue('tzid');
    if (tzid && !ICAL.TimezoneService.has(tzid)) ICAL.TimezoneService.register(new ICAL.Timezone(tz), tzid);
  }
  return root;
}

/** Reads a task event. Returns null for repeating events, which are shown but not turned into tasks. */
export function readTaskEvent(ics) {
  const vevents = parse(ics).getAllSubcomponents('vevent');
  if (vevents.length !== 1 || !vevents[0].getFirstPropertyValue('dtstart')) return null;
  const ev = new ICAL.Event(vevents[0]);
  if (ev.isRecurring() || ev.isRecurrenceException()) return null;
  let title = clean(ev.summary);
  const done = /^[✓✔✅]/u.test(title);
  if (done) title = title.replace(/^[✓✔✅]\uFE0F?\s*/u, '');
  let when;
  if (ev.startDate.isDate) when = `D|${ev.startDate.toString()}`;
  else {
    const start = ev.startDate.toJSDate();
    const minutes = Math.max(5, Math.round((ev.endDate.toJSDate() - start) / 60000));
    when = `T|${start.toISOString()}|${minutes}`;
  }
  return { uid: ev.uid, title: title || 'Untitled', notes: clean(ev.description), done, when };
}

/** Writes task fields into an event, keeping everything else already in it (location, invitees, alerts…). */
export function writeTaskEvent(raw, uid, fields, alertMinutes) {
  let root, vevent;
  if (raw) {
    root = parse(raw);
    vevent = root.getFirstSubcomponent('vevent');
  } else {
    root = new ICAL.Component('vcalendar');
    root.updatePropertyWithValue('version', '2.0');
    root.updatePropertyWithValue('prodid', '-//Daybreak//Tasks//EN');
    vevent = new ICAL.Component('vevent');
    root.addSubcomponent(vevent);
    vevent.updatePropertyWithValue('uid', uid);
  }
  vevent.updatePropertyWithValue('summary', (fields.done ? DONE : '') + fields.title);
  if (fields.notes) vevent.updatePropertyWithValue('description', fields.notes);
  else vevent.removeAllProperties('description');

  if (!raw || readTaskEvent(raw)?.when !== fields.when) {
    const [kind, value, minutes] = fields.when.split('|');
    for (const p of ['dtstart', 'dtend', 'duration']) vevent.removeAllProperties(p);
    if (kind === 'T') {
      vevent.addPropertyWithValue('dtstart', utc(value));
      vevent.addPropertyWithValue('dtend', utc(Date.parse(value) + minutes * 60000));
      if (alertMinutes != null && !vevent.getFirstSubcomponent('valarm')) {
        const alarm = new ICAL.Component('valarm');
        alarm.addPropertyWithValue('action', 'DISPLAY');
        alarm.addPropertyWithValue('description', 'Reminder');
        alarm.addPropertyWithValue('trigger', ICAL.Duration.fromSeconds(-alertMinutes * 60));
        vevent.addSubcomponent(alarm);
      }
    } else {
      const day = icalDate(value);
      const next = day.clone();
      next.adjust(1, 0, 0, 0);
      vevent.addPropertyWithValue('dtstart', day);
      vevent.addPropertyWithValue('dtend', next);
      vevent.removeAllSubcomponents('valarm'); // "10 minutes before" an all-day event would ring at 23:50
    }
  }
  const now = utc(Math.floor(Date.now() / 1000) * 1000);
  vevent.updatePropertyWithValue('dtstamp', now);
  vevent.updatePropertyWithValue('last-modified', now);
  vevent.updatePropertyWithValue('sequence', (Number(vevent.getFirstPropertyValue('sequence')) || 0) + 1);
  return root.toString();
}

/** Every occurrence of the events in one calendar object that touches [from, to). */
export function expandEvents(ics, from, to, extra = {}) {
  const vevents = parse(ics).getAllSubcomponents('vevent').filter((v) => v.getFirstPropertyValue('dtstart'));
  const out = [];
  const add = (item, startDate, endDate) => {
    const comp = item.component;
    if (comp.getFirstPropertyValue('status') === 'CANCELLED') return;
    const start = startDate.toJSDate(), end = endDate.toJSDate();
    if (start >= to || end < from || (+end === +from && end > start)) return;
    const allDay = startDate.isDate;
    out.push({
      id: `${item.uid}/${startDate}`, title: item.summary || 'Untitled', allDay,
      start: allDay ? startDate.toString() : start.toISOString(),
      end: allDay ? endDate.toString() : end.toISOString(),
      busy: !allDay && comp.getFirstPropertyValue('transp') !== 'TRANSPARENT', ...extra,
    });
  };
  const masters = vevents.filter((v) => !v.hasProperty('recurrence-id'));
  const exceptions = vevents.filter((v) => v.hasProperty('recurrence-id'));
  if (!masters.length) for (const v of exceptions) { const e = new ICAL.Event(v); add(e, e.startDate, e.endDate); }
  for (const v of masters) {
    const ev = new ICAL.Event(v, { exceptions: exceptions.filter((x) => x.getFirstPropertyValue('uid') === v.getFirstPropertyValue('uid')) });
    if (!ev.isRecurring()) { add(ev, ev.startDate, ev.endDate); continue; }
    const it = ev.iterator();
    for (let n = 0, next; n < 20000 && (next = it.next()) && next.toJSDate() < to; n++) {
      const o = ev.getOccurrenceDetails(next);
      add(o.item, o.startDate, o.endDate);
    }
  }
  return out;
}
