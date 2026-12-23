// Supabase Edge Function entry point. Deploy with:
//   supabase functions deploy notes-api --project-ref <ref> --no-verify-jwt
// Secrets (supabase secrets set ...): NOTES_API_KEY, OWNER_USER_ID.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.

import { createClient } from 'npm:@supabase/supabase-js@2.120.0';
import { createHandler } from './handler.ts';
import { createProjectsStore, createSupabaseStore, createTasksStore } from './store.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const API_KEY = Deno.env.get('NOTES_API_KEY') ?? '';
const OWNER_USER_ID = Deno.env.get('OWNER_USER_ID') ?? '';

if (!API_KEY || !OWNER_USER_ID) {
  console.error('NOTES_API_KEY and OWNER_USER_ID must be set as function secrets.');
}

const client = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const handler = createHandler({
  store: createSupabaseStore(client, OWNER_USER_ID),
  tasks: createTasksStore(client, OWNER_USER_ID),
  projects: createProjectsStore(client, OWNER_USER_ID),
  apiKey: API_KEY,
  publicBaseUrl: `${SUPABASE_URL.replace(/\/$/, '')}/functions/v1/notes-api`,
});

Deno.serve(handler);
