// Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPushHandler, reminderPayload, groupPayload, type DueReminder, type Payload, type PushStore, type Sender, type Subscription } from './handler.ts';

const SECRET = 's'.repeat(64);

function setup(statusFor: (endpoint: string) => number = () => 201, reminders: DueReminder[] = []) {
  const tests = [
    { id: 't1', user_id: 'u1', due: true, sent: false },
    { id: 't2', user_id: 'u1', due: false, sent: false },
  ];
  let subs: Subscription[] = [
    { id: 's1', user_id: 'u1', endpoint: 'https://push.example/ok', p256dh: 'p', auth: 'a' },
    { id: 's2', user_id: 'u1', endpoint: 'https://push.example/gone', p256dh: 'p', auth: 'a' },
    { id: 's3', user_id: 'u2', endpoint: 'https://push.example/other', p256dh: 'p', auth: 'a' },
  ];
  const sentTo: string[] = [];
  const payloads: Payload[] = [];
  const used: string[] = [];
  const store: PushStore = {
    async claimDueTests() {
      const due = tests.filter((t) => t.due && !t.sent);
      due.forEach((t) => { t.sent = true; });
      return due.map(({ id, user_id }) => ({ id, user_id }));
    },
    async claimDueReminders() { return reminders.splice(0); },
    async subscriptionsFor(ids) { return subs.filter((s) => ids.includes(s.user_id)); },
    async deleteSubscription(id) { subs = subs.filter((s) => s.id !== id); },
    async markUsed(ids) { used.push(...ids); },
    async cleanup() {},
  };
  const send: Sender = async (sub, payload) => {
    sentTo.push(sub.endpoint);
    payloads.push(payload);
    const status = statusFor(sub.endpoint);
    return status < 300 ? { ok: true } : { ok: false, status };
  };
  const handle = createPushHandler({ store, send, cronSecret: SECRET });
  const call = (secret: string | null, method = 'POST') =>
    handle(new Request('http://localhost/push-send', { method, headers: secret ? { 'x-cron-secret': secret } : {} }));
  return { call, sentTo, used, payloads, subs: () => subs };
}

test('push-send rejects calls without the right secret', async () => {
  const { call, sentTo } = setup();
  assert.equal((await call(null)).status, 401);
  assert.equal((await call('wrong')).status, 401);
  assert.equal((await call(SECRET, 'GET')).status, 405);
  assert.deepEqual(sentTo, []);
});

test('push-send sends due tests to the owner\'s devices only, once', async () => {
  const { call, sentTo, used } = setup();
  const res = await call(SECRET);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { due: 1, reminders: 0, sent: 2, failed: 0, removed: 0 });
  assert.deepEqual(sentTo, ['https://push.example/ok', 'https://push.example/gone']);
  assert.deepEqual(used, ['s1', 's2']);
  // a second (overlapping) run finds nothing left to send
  assert.deepEqual(await (await call(SECRET)).json(), { due: 0, reminders: 0, sent: 0, failed: 0, removed: 0 });
  assert.equal(sentTo.length, 2);
});

test('push-send removes expired push addresses (404, 410) and keeps others', async () => {
  const { call, subs } = setup((e) => (e.endsWith('/gone') ? 410 : e.endsWith('/ok') ? 500 : 201));
  assert.deepEqual(await (await call(SECRET)).json(), { due: 1, reminders: 0, sent: 0, failed: 1, removed: 1 });
  assert.deepEqual(subs().map((s) => s.id), ['s1', 's3']);
});

test('push-send sends task reminders to the owner\'s devices; tapping opens the task', async () => {
  const r: DueReminder = { id: 'task-1', user_id: 'u2', title: 'Call mum', remind_count: 1, late: false };
  const { call, sentTo, payloads } = setup(() => 201, [r]);
  // the test notification for u1 goes to u1's 2 devices; the reminder only to u2's device
  assert.deepEqual(await (await call(SECRET)).json(), { due: 1, reminders: 1, sent: 3, failed: 0, removed: 0 });
  assert.equal(sentTo.at(-1), 'https://push.example/other');
  assert.deepEqual(payloads.at(-1), { title: 'Call mum', body: 'Reminder', url: './?task=task-1', tag: 'driftnote-task-task-1' });
});

test('reminder text: on time and the late one', () => {
  const base = { id: 'x', user_id: 'u', title: 'T' };
  assert.equal(reminderPayload({ ...base, remind_count: 1, late: false }).body, 'Reminder');
  assert.equal(reminderPayload({ ...base, remind_count: 1, late: true }).body, 'Missed reminder');
});

test('reminders due together come as one notification per person', async () => {
  const rs: DueReminder[] = ['A', 'B', 'C', 'D', 'E', 'F'].map((t, i) => ({ id: 't' + i, user_id: 'u2', title: t, remind_count: 1, late: false }));
  const { call, payloads } = setup(() => 201, rs.map((r) => ({ ...r })));
  const out = await (await call(SECRET)).json();
  assert.equal(out.reminders, 6);
  const mine = payloads.filter((p) => p.tag.startsWith('driftnote-rem') || p.tag.startsWith('driftnote-task'));
  assert.equal(mine.length, 1);
  assert.deepEqual(mine[0], { title: '6 reminders', body: 'A\nB\nC\nD\nand 2 more', url: './?task=t0', tag: 'driftnote-reminders' });
  assert.equal(groupPayload(rs.slice(0, 2).map((r) => ({ ...r, late: true }))).title, '2 missed reminders');
  assert.deepEqual(groupPayload(rs.slice(0, 1)), reminderPayload(rs[0]));
});

test('an expired device is not tried again for the next message in the same run', async () => {
  const reminders: DueReminder[] = [{ id: 'a', user_id: 'u1', title: 'A', remind_count: 1, late: false }];
  const { call, sentTo } = setup((e) => (e.endsWith('/gone') ? 410 : 201), reminders);
  assert.deepEqual(await (await call(SECRET)).json(), { due: 1, reminders: 1, sent: 2, failed: 0, removed: 1 });
  assert.equal(sentTo.filter((e) => e.endsWith('/gone')).length, 1);
});
