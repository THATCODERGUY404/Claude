# Daybreak

An AI task manager that syncs both ways with Apple Calendar. It runs on your own computer, and you use it in a browser.

- **Type it how you'd say it.** "Email Sam by Friday, gym tomorrow at 7am, and move the report to Monday" adds and changes several tasks at once. Everything can be undone.
- **Plan this day.** Claude picks and orders what to work on. The app fits it into the gaps between your events, and nothing moves until you accept.
- **Break it down.** Turns a big task into steps.
- **Day timeline.** Drag tasks onto the day, move them, or stretch them.
- Without an API key it still works: dates are read by simpler rules, and planning goes by due date and priority.

## Start

Needs [Node.js](https://nodejs.org) 22.9 or later.

```bash
cd taskmanager
npm install
npm start        # open http://localhost:4321
```

**Apple Calendar:** choose *Connect Apple Calendar* and sign in with your Apple Account email and an **app-specific password** (account.apple.com → Sign-In and Security → App-Specific Passwords). Your normal password won't work.

**AI:** paste an Anthropic API key in Settings. Or sign in from a terminal: `ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart`. Usage is billed to your Anthropic account. The app uses Claude Opus 5.6, which requires 30-day data retention.

## How sync works

Daybreak makes an iCloud calendar called **Daybreak** and only ever writes to that one. Your other calendars are read, never changed. It syncs a few seconds after you change something and every two minutes.

| In Daybreak | In Apple Calendar |
|---|---|
| Task with a scheduled time | Timed event, with an alert |
| Task with only a due date | All-day event |
| Completed task | Title starts with ✓ |

It works in reverse too. Rename, move or resize the event and the task follows. Add an event to the Daybreak calendar and it becomes a task. Put ✓ at the start of a title to complete it. Deleting an event unschedules the task but keeps it. If both sides change the same field between syncs, Daybreak's version wins.

Limits: repeating events in the Daybreak calendar are shown but don't become tasks. Priority, lists and steps stay in Daybreak. Apple Reminders isn't included, because Apple gives other apps no access to it over the internet.

## Use it on your phone

The app listens only on your computer by default. To reach it from other devices, set a password:

```bash
echo 'APP_PASSWORD=choose-a-long-one' >> .env
echo 'HOST=0.0.0.0' >> .env
npm start
```

Open `http://<your-computer>:4321` on your phone (any username, that password). This is plain HTTP, so use it only on a network you trust or through a private network such as Tailscale. Don't expose it to the internet directly. Even without this, tasks still reach your phone through Apple Calendar.

## Your data

Everything is in `data/` (set `DATA_DIR` to move it). `credentials.json` holds your app-specific password and API key unencrypted, readable only by your user account. Using an AI feature sends Claude your tasks and your events' titles and times.

## Tests

`npm test` runs the unit tests. `tests/live-caldav.mjs` checks sync against a real CalDAV server; its header says how.
