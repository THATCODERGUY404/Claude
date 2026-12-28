// Thin CalDAV adapter over tsdav. Every failure becomes an Error with a message a person can act on.
import { DAVClient } from 'tsdav';
import { randomUUID } from 'node:crypto';

export const ICLOUD = 'https://caldav.icloud.com';
export const CALENDAR_NAME = 'Daybreak';

const check = (res, what, okStatuses = []) => {
  if (res.ok || okStatuses.includes(res.status)) return res;
  throw Object.assign(new Error(`Calendar server refused to ${what} (HTTP ${res.status})`), { status: res.status });
};

export async function connectDav({ username, password, serverUrl = ICLOUD }) {
  let client;
  try {
    client = new DAVClient({
      serverUrl, credentials: { username, password }, authMethod: 'Basic', defaultAccountType: 'caldav',
    });
    await client.login();
  } catch (e) {
    if (/invalid credentials|401/i.test(e.message)) {
      throw new Error('Sign-in was refused. Use an app-specific password from account.apple.com, not your normal Apple Account password.');
    }
    throw new Error(`Could not reach the calendar server: ${e.cause?.message ?? e.message}`);
  }
  const name = (c) => (typeof c.displayName === 'string' ? c.displayName : 'Calendar');
  return {
    async calendars() {
      const all = await client.fetchCalendars();
      return all.filter((c) => !c.components || c.components.includes('VEVENT')).map((c) => ({
        url: c.url, name: name(c), color: /^#[0-9a-f]{6}/i.exec(c.calendarColor ?? '')?.[0] ?? null, ctag: c.ctag ?? null, raw: c,
      }));
    },
    async list(calendar, range) {
      const objects = await client.fetchCalendarObjects({
        calendar: calendar.raw,
        ...(range && { timeRange: { start: range.from.toISOString(), end: range.to.toISOString() } }),
      });
      return objects.filter((o) => o.data).map((o) => ({ href: o.url, etag: o.etag, ics: String(o.data) }));
    },
    async exists(href) {
      const auth = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
      const res = await fetch(href, { headers: { authorization: auth } });
      if (res.status === 404 || res.status === 410) return false;
      check(res, 'read an event');
      return true;
    },
    async create(calendar, uid, ics) {
      const filename = `${uid.replace(/[^\w-]/g, '')}.ics`;
      const res = check(await client.createCalendarObject({ calendar: calendar.raw, filename, iCalString: ics }), 'add an event');
      return { href: new URL(filename, calendar.url.replace(/\/?$/, '/')).href, etag: res.headers.get('etag') };
    },
    async update(href, etag, ics) {
      const res = check(await client.updateCalendarObject({ calendarObject: { url: href, etag, data: ics } }), 'change an event');
      return { href, etag: res.headers.get('etag') };
    },
    async remove(href, etag) {
      check(await client.deleteCalendarObject({ calendarObject: { url: href, etag } }), 'delete an event', [404, 410]);
    },
    async makeCalendar() {
      const url = new URL(`${randomUUID()}/`, client.account.homeUrl).href;
      await client.makeCalendar({ url, props: { 'd:displayname': CALENDAR_NAME } });
      return url;
    },
  };
}
