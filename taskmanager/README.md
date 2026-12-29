# Daybreak

An AI task manager for iPhone (and any browser) that syncs both ways with Apple Calendar. Your tasks live in your own private cloud copy, so every device shows the same thing.

- **Type it how you'd say it.** "Email Sam by Friday, gym tomorrow at 7am, and move the report to Monday" adds and changes several tasks at once. Everything can be undone.
- **Plan this day.** Claude picks and orders what to work on. The app fits it into the gaps between your events, and nothing moves until you accept.
- **Break it down.** Turns a big task into steps.
- **Day timeline.** Drag tasks onto the day, move them, or stretch them.
- Without an API key it still works: dates are read by simpler rules, and planning goes by due date and priority.

## Put it in the cloud and on your iPhone

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/THATCODERGUY404/Claude/tree/claude/busy-clarke-841618)

1. **Deploy.** Press the button and sign up for or into Render, a hosting company. When it asks for `APP_PASSWORD`, make up a long one (at least 10 characters) that you use nowhere else. Render's Starter plan plus a 1 GB disk was about $7.25 a month when this was written; check the price it shows before you confirm. The free plan can't store data, so it won't work.
2. **Open it on your iPhone.** In Safari, go to the `https://….onrender.com` address Render gives you.
3. **Install it.** Tap Share, then *Add to Home Screen*. Open Daybreak from its icon and sign in with your password.
4. **Connect** Apple Calendar and AI in Settings, as below. You do this once, not on each device.

On an iPad, Mac or PC, open the same address and sign in. Changes show up on other open devices within about 5 seconds.

**Offline:** the app still opens with your last saved tasks. You can add, edit, complete and delete; changes are sent when you reconnect. AI planning needs a connection.

**Lost a device?** Change `APP_PASSWORD` in Render under Environment. That signs every device out.

## Connect your accounts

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

## Run it on your own computer instead

Needs [Node.js](https://nodejs.org) 22.9 or later.

```bash
cd taskmanager
npm install
npm start        # open http://localhost:4321
```

This copy has its own separate task list. To run it on another host, set `HOST=0.0.0.0`, `APP_PASSWORD` and a `DATA_DIR` on storage that survives restarts, and serve it over HTTPS. Run only one instance.

## Your data

In the cloud, everything is on your Render disk; on your own computer it's in `data/`. `credentials.json` there holds your app-specific password and API key without encryption of its own, so anyone with access to your Render account could read them. Each signed-in device also keeps a copy of your tasks for offline use; *Sign out* in Settings removes it. Using an AI feature sends Claude your tasks and your events' titles and times.

## Tests

`npm test` runs the unit tests. `tests/live-caldav.mjs` checks sync against a real CalDAV server; its header says how.
