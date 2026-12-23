// Run with: npm test. The Reminders tab's date logic, on Israel time (summer-time changes included).
process.env.TZ = 'Asia/Jerusalem';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './tasks.js';

const T = globalThis.DriftTasks;

test('addDays crosses months, years and both summer-time changes', () => {
  assert.equal(T.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(T.addDays('2026-03-01', -1), '2026-02-28');
  // Israel moves to summer time on Friday 27 March 2026 and back on Sunday 25 October 2026
  assert.equal(T.addDays('2026-03-26', 1), '2026-03-27');
  assert.equal(T.addDays('2026-03-27', 1), '2026-03-28');
  assert.equal(T.addDays('2026-10-24', 1), '2026-10-25');
  assert.equal(T.addDays('2026-10-25', 1), '2026-10-26');
  assert.equal(T.addDays('2026-03-20', 7), '2026-03-27');
});

test('localDate uses Israel time, also just after midnight on a summer-time day', () => {
  assert.equal(T.localDate(new Date('2026-03-26T22:30:00Z')), '2026-03-27'); // 00:30 in Israel
  assert.equal(T.localDate(new Date('2026-10-24T21:30:00Z')), '2026-10-25'); // 00:30 in Israel
  assert.equal(T.localDate(new Date('2026-12-23T21:59:00Z')), '2026-12-23'); // 23:59 in Israel
});

test('dueLabel', () => {
  assert.equal(T.dueLabel('2026-12-23', '2026-12-23'), 'Today');
  assert.equal(T.dueLabel('2026-12-24', '2026-12-23'), 'Tomorrow');
  assert.equal(T.dueLabel('2026-12-22', '2026-12-23'), 'Yesterday');
  assert.equal(T.dueLabel('2026-12-21', '2026-12-23'), 'Mon 21 Dec');
  assert.equal(T.dueLabel('2027-01-10', '2026-12-23'), 'Sun 10 Jan 2027');
  assert.equal(T.dueLabel(null, '2026-12-23'), '');
  assert.equal(T.longDate('2026-12-23'), 'Wednesday, 23 December');
});

test('groupTasks puts each task in one group, in order, and skips the Trash', () => {
  const t = (id, f) => ({ id, created_at: `2026-12-01T00:00:0${id}Z`, due_date: null, done_at: null, deleted_at: null, ...f });
  const tasks = [
    t(1, { due_date: '2026-12-21' }),
    t(2, { due_date: '2026-12-20' }),
    t(3, { due_date: '2026-12-23' }),
    t(4, { due_date: '2026-12-30' }),
    t(5, { due_date: '2026-12-24' }),
    t(6, {}),
    t(7, { due_date: '2026-12-23', done_at: '2026-12-23T07:00:00Z' }), // done this morning
    t(8, { done_at: '2026-12-22T21:30:00Z' }), // 23:30 yesterday in Israel
    t(9, { due_date: '2026-12-23', deleted_at: '2026-12-23T08:00:00Z' }),
    t(0, { done_at: '2026-12-22T22:30:00Z' }), // 00:30 today in Israel
  ];
  const g = T.groupTasks(tasks, '2026-12-23');
  const ids = (a) => a.map((x) => x.id);
  assert.deepEqual(ids(g.late), [2, 1]);
  assert.deepEqual(ids(g.today), [3]);
  assert.deepEqual(ids(g.doneToday), [0, 7]);
  assert.deepEqual(ids(g.upcoming), [5, 4]);
  assert.deepEqual(ids(g.noDate), [6]);
  assert.deepEqual(ids(g.done), [8]);
  assert.equal(g.open, 3);
});
