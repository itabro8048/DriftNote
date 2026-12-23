// Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPushHandler, type PushStore, type Sender, type Subscription } from './handler.ts';

const SECRET = 's'.repeat(64);

function setup(statusFor: (endpoint: string) => number = () => 201) {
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
  const used: string[] = [];
  const store: PushStore = {
    async claimDueTests() {
      const due = tests.filter((t) => t.due && !t.sent);
      due.forEach((t) => { t.sent = true; });
      return due.map(({ id, user_id }) => ({ id, user_id }));
    },
    async subscriptionsFor(ids) { return subs.filter((s) => ids.includes(s.user_id)); },
    async deleteSubscription(id) { subs = subs.filter((s) => s.id !== id); },
    async markUsed(ids) { used.push(...ids); },
    async cleanup() {},
  };
  const send: Sender = async (sub) => {
    sentTo.push(sub.endpoint);
    const status = statusFor(sub.endpoint);
    return status < 300 ? { ok: true } : { ok: false, status };
  };
  const handle = createPushHandler({ store, send, cronSecret: SECRET });
  const call = (secret: string | null, method = 'POST') =>
    handle(new Request('http://localhost/push-send', { method, headers: secret ? { 'x-cron-secret': secret } : {} }));
  return { call, sentTo, used, subs: () => subs };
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
  assert.deepEqual(await res.json(), { due: 1, sent: 2, failed: 0, removed: 0 });
  assert.deepEqual(sentTo, ['https://push.example/ok', 'https://push.example/gone']);
  assert.deepEqual(used, ['s1', 's2']);
  // a second (overlapping) run finds nothing left to send
  assert.deepEqual(await (await call(SECRET)).json(), { due: 0, sent: 0, failed: 0, removed: 0 });
  assert.equal(sentTo.length, 2);
});

test('push-send removes expired push addresses (404, 410) and keeps others', async () => {
  const { call, subs } = setup((e) => (e.endsWith('/gone') ? 410 : e.endsWith('/ok') ? 500 : 201));
  assert.deepEqual(await (await call(SECRET)).json(), { due: 1, sent: 0, failed: 1, removed: 1 });
  assert.deepEqual(subs().map((s) => s.id), ['s1', 's3']);
});
