// Tasks for the "Reminders" tab: plain-date helpers and grouping. Shared by the iPhone app and
// (later) the Windows app. Copied into web/ and desktop/src/ by scripts/sync-config.mjs.
//
// A due date is a plain calendar date ("2026-12-23"), never a time: it is compared as text with
// today's date on this device, so it never moves when the clocks change for summer time.
(function (root) {
  'use strict';

  const pad = (n) => String(n).padStart(2, '0');

  /** This device's calendar date, YYYY-MM-DD. */
  function localDate(d = new Date()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /** Calendar arithmetic on a plain date (local noon, so summer-time changes can't shift the day). */
  function addDays(date, n) {
    const [y, m, d] = date.split('-').map(Number);
    return localDate(new Date(y, m - 1, d + n, 12));
  }

  function toDate(date) {
    const [y, m, d] = date.split('-').map(Number);
    return new Date(y, m - 1, d, 12);
  }

  /** "Today", "Tomorrow", "Yesterday", "Mon 21 Dec" (plus the year when it isn't this year). */
  function dueLabel(due, today) {
    if (!due) return '';
    if (due === today) return 'Today';
    if (due === addDays(today, 1)) return 'Tomorrow';
    if (due === addDays(today, -1)) return 'Yesterday';
    const opts = { weekday: 'short', day: 'numeric', month: 'short' };
    if (due.slice(0, 4) !== today.slice(0, 4)) opts.year = 'numeric';
    return toDate(due).toLocaleDateString('en-GB', opts).replace(',', '');
  }

  /** "Wednesday, 23 December" */
  function longDate(date) {
    return toDate(date).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })
      .replace(/^(\w+) /, '$1, ');
  }

  const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const byDue = (a, b) => byText(a.due_date, b.due_date) || byText(a.created_at, b.created_at);
  const byCreated = (a, b) => byText(a.created_at, b.created_at);

  /**
   * Splits tasks (Trash left out) into the Reminders groups:
   *   late, today (open), doneToday, upcoming, noDate, done (before today, latest first).
   * `open` = late + today: the number shown on the tab.
   */
  function groupTasks(tasks, today) {
    const g = { late: [], today: [], doneToday: [], upcoming: [], noDate: [], done: [] };
    for (const t of tasks) {
      if (t.deleted_at) continue;
      if (t.done_at) {
        (localDate(new Date(t.done_at)) === today ? g.doneToday : g.done).push(t);
      } else if (!t.due_date) g.noDate.push(t);
      else if (t.due_date < today) g.late.push(t);
      else if (t.due_date === today) g.today.push(t);
      else g.upcoming.push(t);
    }
    g.late.sort(byDue);
    g.today.sort(byCreated);
    g.upcoming.sort(byDue);
    g.noDate.sort(byCreated);
    g.doneToday.sort((a, b) => byText(a.done_at, b.done_at));
    g.done.sort((a, b) => byText(b.done_at, a.done_at));
    g.open = g.late.length + g.today.length;
    return g;
  }

  /**
   * Home: open tasks that are late or due within `days` days (today included), late first,
   * then by due date. Returns { list (at most `max`), total }.
   */
  function comingUp(tasks, today, days = 3, max = 5) {
    const last = addDays(today, days);
    const all = [...tasks]
      .filter((t) => !t.deleted_at && !t.done_at && t.due_date && t.due_date <= last)
      .sort((a, b) => byDue(a, b) || byCreated(a, b));
    return { list: all.slice(0, max), total: all.length };
  }

  /**
   * Home: notes and tasks created or changed after `since` (an ISO time), newest first.
   * Items in the Trash are left out. Each comes back as { kind: "note" | "task", row, isNew }.
   */
  function changedSince(notes, tasks, since, max = 20) {
    // compare as times: the database writes "+00:00" and microseconds, browsers write "Z"
    const t0 = Date.parse(since);
    const at = (iso) => Date.parse(iso) || 0;
    const out = [];
    const add = (kind, r) => { if (!r.deleted_at && at(r.updated_at) > t0) out.push({ kind, row: r, isNew: at(r.created_at) > t0 }); };
    for (const n of notes) add("note", n);
    for (const t of tasks) add("task", t);
    out.sort((a, b) => at(b.row.updated_at) - at(a.row.updated_at));
    return out.slice(0, max);
  }

  /** "just now", "5 min ago", "3 h ago", "Yesterday", or "Mon 21 Dec". */
  function ago(iso, now = new Date()) {
    const then = new Date(iso);
    const min = Math.floor((now - then) / 60000);
    if (min < 1) return "just now";
    if (min < 60) return `${min} min ago`;
    const today = localDate(now);
    const day = localDate(then);
    if (day === today) return `${Math.floor(min / 60)} h ago`;
    return dueLabel(day, today);
  }

  // ---------- reminders ----------
  // A reminder is a moment in time, stored in UTC (an ISO string). Choices are made in this device's local
  // time, with real Date objects, so the clock change for summer time is handled by the system.

  const at = (base, days, h, m = 0) => new Date(base.getFullYear(), base.getMonth(), base.getDate() + days, h, m).toISOString();
  const MORNING = 9;   // "tomorrow morning" = 09:00
  const EVENING = 18;  // "this evening" = 18:00

  /** The quick choices for a reminder, as UTC ISO strings. `evening` is null once it is close to 18:00. */
  function reminderChoices(now = new Date()) {
    return {
      hour: new Date(now.getTime() + 3600e3).toISOString(),
      evening: now.getHours() * 60 + now.getMinutes() < EVENING * 60 - 30 ? at(now, 0, EVENING) : null,
      morning: at(now, 1, MORNING),
    };
  }

  /** Snooze: 10 minutes, 1 hour, or tomorrow morning. */
  function snoozeChoices(now = new Date()) {
    return {
      m10: new Date(now.getTime() + 600e3).toISOString(),
      h1: new Date(now.getTime() + 3600e3).toISOString(),
      morning: at(now, 1, MORNING),
    };
  }

  const hhmm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

  /** "Today 20:00", "Tomorrow 09:00", "Fri 27 Mar 09:00" (local time). */
  function reminderLabel(iso, now = new Date()) {
    if (!iso) return "";
    const d = new Date(iso);
    const day = dueLabel(localDate(d), localDate(now));
    return `${day} ${hhmm(d)}`;
  }

  /** ISO -> the value of an <input type="datetime-local"> ("2026-12-24T09:00"), local time. */
  function toLocalInput(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    return `${localDate(d)}T${hhmm(d)}`;
  }

  /** <input type="datetime-local"> value -> ISO (UTC), or null. */
  function fromLocalInput(v) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(v || "");
    if (!m) return null;
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).toISOString();
  }

  const api = {
    localDate, addDays, dueLabel, longDate, groupTasks, comingUp, changedSince, ago,
    reminderChoices, snoozeChoices, reminderLabel, toLocalInput, fromLocalInput,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DriftTasks = api;
})(typeof window !== 'undefined' ? window : globalThis);
