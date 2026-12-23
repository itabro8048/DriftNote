// push-send: called every minute by pg_cron (via public.push_cron_tick) when a notification is due.
// Rejects any call without the cron secret. Sends each due test notification to the user's devices
// and removes push addresses the push service says no longer exist.

export interface Subscription {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushStore {
  /** Marks due, unsent tests as sent and returns them. One statement, so overlapping runs never send twice. */
  claimDueTests(): Promise<{ id: string; user_id: string }[]>;
  subscriptionsFor(userIds: string[]): Promise<Subscription[]>;
  deleteSubscription(id: string): Promise<void>;
  markUsed(ids: string[]): Promise<void>;
  /** Deletes old sent tests. */
  cleanup(): Promise<void>;
}

export interface Payload {
  title: string;
  body: string;
  url: string;
  tag: string;
}

/** Sends one message; returns the push service's HTTP status on failure. */
export type Sender = (sub: Subscription, payload: Payload) => Promise<{ ok: true } | { ok: false; status: number }>;

async function sha256(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
}

export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha[i] ^ hb[i];
  return diff === 0;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** 404 and 410 mean the device's push address is gone (app removed, notifications turned off). */
export const isExpired = (status: number) => status === 404 || status === 410;

export const TEST_PAYLOAD: Payload = {
  title: 'DriftNote',
  body: 'Test notification: notifications work on this device. ✓',
  url: './',
  tag: 'driftnote-test',
};

export function createPushHandler(opts: { store: PushStore; send: Sender; cronSecret: string }) {
  const { store, send, cronSecret } = opts;
  return async function handle(req: Request): Promise<Response> {
    if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    const given = req.headers.get('x-cron-secret') || '';
    if (!cronSecret || !given || !(await safeEqual(given, cronSecret))) return json({ error: 'Unauthorized' }, 401);

    const due = await store.claimDueTests();
    let sent = 0;
    let failed = 0;
    let removed = 0;
    if (due.length) {
      const subs = await store.subscriptionsFor([...new Set(due.map((t) => t.user_id))]);
      const used: string[] = [];
      for (const t of due) {
        for (const sub of subs.filter((s) => s.user_id === t.user_id)) {
          let res: { ok: true } | { ok: false; status: number };
          try {
            res = await send(sub, TEST_PAYLOAD);
          } catch {
            res = { ok: false, status: 0 };
          }
          if (res.ok) {
            sent++;
            used.push(sub.id);
          } else if (isExpired(res.status)) {
            removed++;
            await store.deleteSubscription(sub.id);
          } else {
            failed++;
          }
        }
      }
      if (used.length) await store.markUsed([...new Set(used)]);
    }
    await store.cleanup();
    return json({ due: due.length, sent, failed, removed });
  };
}
