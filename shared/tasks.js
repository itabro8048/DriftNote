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

  const api = { localDate, addDays, dueLabel, longDate, groupTasks };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DriftTasks = api;
})(typeof window !== 'undefined' ? window : globalThis);
