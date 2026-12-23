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

test('comingUp: late and the next 3 days, open only, late first, at most 5', () => {
  const T2 = T;
  const rows = [
    { id: 'a', due_date: '2026-12-26', created_at: '1' },
    { id: 'b', due_date: '2026-12-27', created_at: '2' }, // 4 days away: out
    { id: 'c', due_date: '2026-12-20', created_at: '3' },
    { id: 'd', due_date: '2026-12-23', created_at: '4' },
    { id: 'e', due_date: '2026-12-23', created_at: '5', done_at: 'x' },
    { id: 'f', due_date: '2026-12-24', created_at: '6', deleted_at: 'x' },
    { id: 'g', created_at: '7' },
  ];
  const r = T2.comingUp(rows, '2026-12-23');
  assert.deepEqual(r.list.map((t) => t.id), ['c', 'd', 'a']);
  assert.equal(r.total, 3);
  assert.equal(T2.comingUp(rows, '2026-12-23', 3, 2).list.length, 2);
  // over the spring summer-time change: 27 Mar + 3 days = 30 Mar
  assert.deepEqual(T2.comingUp([{ id: 'x', due_date: '2026-03-30', created_at: '1' }], '2026-03-27').list.map((t) => t.id), ['x']);
});

test('changedSince: newer than the last visit, newest first, Trash left out, any time format', () => {
  const T2 = T;
  const since = '2026-12-23T10:00:00.000Z';
  const notes = [
    { id: 'n1', created_at: '2026-12-01T00:00:00+00:00', updated_at: '2026-12-23T10:00:00.000500+00:00' }, // same millisecond: not newer
    { id: 'n2', created_at: '2026-12-23T11:00:00+00:00', updated_at: '2026-12-23T11:00:00+00:00' },
    { id: 'n3', created_at: '2026-12-01T00:00:00+00:00', updated_at: '2026-12-23T09:59:59+00:00' },
    { id: 'n4', created_at: '2026-12-23T12:00:00+00:00', updated_at: '2026-12-23T12:00:00+00:00', deleted_at: 'x' },
  ];
  const tasks = [{ id: 't1', created_at: '2026-12-23T10:30:00Z', updated_at: '2026-12-23T10:30:00Z' }];
  const r = T2.changedSince(notes, tasks, since);
  assert.deepEqual(r.map((x) => x.row.id), ['n2', 't1']);
  assert.deepEqual(r.map((x) => x.isNew), [true, true]);
  const r2 = T2.changedSince(notes, [], '2026-12-23T09:00:00Z');
  assert.deepEqual(r2.map((x) => [x.row.id, x.isNew]), [['n2', true], ['n1', false], ['n3', false]]);
});

test('ago: minutes, hours, then day labels', () => {
  const T2 = T;
  const now = new Date('2026-12-23T12:00:00+02:00');
  assert.equal(T2.ago('2026-12-23T11:59:40+02:00', now), 'just now');
  assert.equal(T2.ago('2026-12-23T11:15:00+02:00', now), '45 min ago');
  assert.equal(T2.ago('2026-12-23T08:00:00+02:00', now), '4 h ago');
  assert.equal(T2.ago('2026-12-22T20:00:00+02:00', now), 'Yesterday');
});
