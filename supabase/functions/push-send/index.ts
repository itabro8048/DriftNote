// Supabase Edge Function entry point. Deployed by .github/workflows/deploy-supabase.yml with --no-verify-jwt:
// it checks its own secret instead (header x-cron-secret).
// Function secrets (set by scripts/setup-push.ps1): VAPID_KEYS (base64 of the JSON of the exported VAPID key pair),
// PUSH_CRON_SECRET (the same value as the Vault secret driftnote_cron_secret).
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.

import { createClient } from 'npm:@supabase/supabase-js@2.120.0';
import * as webpush from 'jsr:@negrel/webpush@0.5.0';
import { createPushHandler, type PushStore, type Sender } from './handler.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const CRON_SECRET = Deno.env.get('PUSH_CRON_SECRET') ?? '';
const VAPID_KEYS = Deno.env.get('VAPID_KEYS') ?? '';
// Apple requires a contact; the app's public address avoids putting an email here.
const CONTACT = 'https://itabro8048.github.io/DriftNote/';

if (!CRON_SECRET || !VAPID_KEYS) console.error('PUSH_CRON_SECRET and VAPID_KEYS must be set as function secrets.');

const db = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

const store: PushStore = {
  async claimDueTests() {
    const now = new Date().toISOString();
    const { data, error } = await db.from('push_tests').update({ sent_at: now })
      .is('sent_at', null).lte('send_at', now).select('id, user_id');
    if (error) throw new Error(error.message);
    return data ?? [];
  },
  async claimDueReminders() {
    const { data, error } = await db.rpc('claim_due_reminders');
    if (error) throw new Error(error.message);
    return (data ?? []).map((r: { id: string; user_id: string; title: string; remind_count: number; late: boolean }) =>
      ({ id: r.id, user_id: r.user_id, title: r.title, remind_count: r.remind_count, late: r.late }));
  },
  async subscriptionsFor(userIds) {
    const { data, error } = await db.from('push_subscriptions')
      .select('id, user_id, endpoint, p256dh, auth').in('user_id', userIds);
    if (error) throw new Error(error.message);
    return data ?? [];
  },
  async deleteSubscription(id) {
    await db.from('push_subscriptions').delete().eq('id', id);
  },
  async markUsed(ids) {
    await db.from('push_subscriptions').update({ last_used_at: new Date().toISOString() }).in('id', ids);
  },
  async cleanup() {
    const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString();
    await db.from('push_tests').delete().lt('created_at', weekAgo);
  },
};

let appServer: Promise<webpush.ApplicationServer> | null = null;
function server() {
  appServer ??= webpush.importVapidKeys(JSON.parse(atob(VAPID_KEYS)))
    .then((vapidKeys) => webpush.ApplicationServer.new({ contactInformation: CONTACT, vapidKeys }));
  return appServer;
}

const send: Sender = async (sub, payload) => {
  try {
    const subscriber = (await server()).subscribe({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } });
    await subscriber.pushTextMessage(JSON.stringify(payload), { ttl: 3600, urgency: webpush.Urgency.High });
    return { ok: true };
  } catch (e) {
    if (e instanceof webpush.PushMessageError) return { ok: false, status: e.response.status };
    throw e;
  }
};

Deno.serve(createPushHandler({ store, send, cronSecret: CRON_SECRET }));
