# Project: DriftNote — real-time synced sticky notes (Windows widget + iPhone PWA + AI API)

You are helping me build and deploy this project from scratch on my Windows PC. I am not a developer: guide me through every manual step (dashboards, settings, commands) one at a time, wait for me to confirm each step, and tell me exactly what to click, copy and paste. Do the coding yourself.

The app is called **DriftNote** (GitHub repo name `DriftNote`, **public**, hosted on GitHub Pages; no secrets ever go in the code).

**Before writing any code, ask me these open questions:**
1. Do I have ChatGPT Plus or higher? Custom GPT Actions may need a paid plan. Check this before relying on it.
2. Which Gemini will I use: the regular Gemini app, a Workspace account, or Gemini CLI? **Before building for it, check Google's current docs** for whether that product can connect to a custom remote MCP server (and with which auth: headers or URL only). If the regular Gemini app can't, tell me and use Gemini CLI instead.

Then check what's installed on my PC (git, Node.js, GitHub CLI, Supabase CLI) and help me install anything missing.

---

## Requirements (fixed, already decided)

1. **Windows desktop widget.** Like Windows Sticky Notes, but every note has a **title and a body**. Each desktop note is its own small floating window. I choose which notes appear on the desktop (`on_desktop` flag). Not every note has to be a widget.
2. **External AI control (full CRUD)** for **ChatGPT and Gemini**: read/search/filter, create, update (title, content, color, pin status), delete (to Trash) and restore notes, through authenticated HTTP endpoints with an OpenAPI spec.
3. **iPhone app.** A mobile-optimized PWA, installable to the Home Screen, to view, create, edit and delete notes. Full Hebrew/English bidirectional support (`dir="auto"`). **Pinned notes are an iPhone-only concept:** they show at the top of the list with a pin banner. The PC ignores `pinned`.
4. **Real-time sync.** Every change from any client (PC widget, iPhone, AI) appears immediately on every other open client, with no refresh. Use a shared cloud database with realtime subscriptions.
5. **Single user** (only me). No sign-up.
6. **Nothing is lost by accident.** Deleting from any client (including AI) is a soft delete into a Trash. Only the PC's Trash view can delete forever. A weekly backup exports all notes.

## Architecture (agreed plan)

### Backend: Supabase (free tier)
- Table `public.notes` with these columns:
  - `id`, `user_id`, `title`, `content`
  - `color` (yellow/green/pink/purple/blue/gray)
  - `pinned` (iPhone), `on_desktop` (Windows)
  - `desktop_x/y/w/h` (widget geometry)
  - `deleted_at` (null = active; set = in Trash)
  - `created_at`, `updated_at`
- A trigger on **insert and update**:
  - On insert: force `created_at` and `updated_at` to `now()`.
  - On update: bump `updated_at` only when title/content/color/pinned/deleted_at change. Moving or resizing a widget, or toggling `on_desktop`, must not reorder the iPhone list. Keep `user_id`/`created_at` from ever changing.
- RLS policies: authenticated users can only touch their own rows. Revoke access for `anon`.
- Add the table to the `supabase_realtime` publication.
- Auth: email and password. Turn public sign-ups off, then create my user manually in the dashboard.
- The full SQL is in the appendix below. It's already written, so reuse it.
- **Free-tier pausing:** Supabase pauses free projects after about 7 days of inactivity. A daily keep-alive workflow (see CI) prevents this.

### AI API: one Supabase Edge Function `notes-api`, deployed with `--no-verify-jwt`
- **Routing:** inside the function, the request path includes the function name (`/notes-api/...`, possibly after `/functions/v1`). Strip everything up to and including `/notes-api` before routing. The public base URL, and the OpenAPI `servers[0].url`, is `https://<project-ref>.supabase.co/functions/v1/notes-api`.
- **REST for ChatGPT (Custom GPT Actions):**
  - `GET /notes` with `?q=`, `?color=`, `?pinned=`, `?on_desktop=`, `?limit=`, `?trash=true` (list only Trash) and `?include_deleted=true` (everything, used by backup)
  - `GET /notes/{id}`, `POST /notes`, `PATCH /notes/{id}`
  - `DELETE /notes/{id}` → soft delete (sets `deleted_at`). Never a hard delete through the API.
  - `POST /notes/{id}/restore` → clears `deleted_at`
- `GET /openapi.json` returns an OpenAPI 3.1 spec, public and with no auth, so ChatGPT can import it from the URL. Give every operation an `operationId` and a clear description (under 300 characters). Mark `DELETE /notes/{id}` with `x-openai-isConsequential: true` so ChatGPT asks me before deleting.
- **MCP endpoint for Gemini** at `/mcp`. Use Streamable HTTP with stateless JSON responses (no SSE, no sessions):
  - Handle `initialize` (echo back the client's requested `protocolVersion` if supported, otherwise the latest one supported), `notifications/initialized` and any other notification (respond **202 Accepted with an empty body**), `ping`, `tools/list`, `tools/call`.
  - `GET /mcp` and `DELETE /mcp` → 405 Method Not Allowed.
  - Tools: `list_notes`, `get_note`, `create_note`, `update_note`, `delete_note` (soft), `restore_note`. Each with a JSON Schema `inputSchema` and a clear description.
  - Tool failures (bad input, not found) are returned as a normal result with `isError: true` and a readable message, not as JSON-RPC errors. Use JSON-RPC errors only for protocol problems (bad method, parse error).
- **Auth:**
  - A secret `NOTES_API_KEY`, sent as `Authorization: Bearer <key>`, checked with a constant-time compare.
  - Also accept `/mcp/<key>` (key in the URL path), **only for MCP and only for clients that can't send headers**. The key then shows up in logs and the client's history, so the README must include a "rotate the API key" section (generate a new one, set the secret, update ChatGPT and Gemini).
  - The function uses the service role key, and inserts with `user_id = OWNER_USER_ID` (a function secret).
- Search: fetch my notes and filter in code. Case-insensitive, every word must match, Hebrew-safe. Notes in Trash are excluded unless `trash`/`include_deleted` is set.
- Sort pinned notes first, then by `updated_at` desc.
- Validate input (color enum, length limits, UUID format). Send CORS headers.

### Windows widget: Electron, built by GitHub Actions
Use Electron rather than Tauri, so I don't have to install Rust or Visual Studio build tools. GitHub Actions builds the installer.

- **Hidden "hub" window** runs the single Supabase client: session in localStorage, one realtime channel, and a full reload on every `SUBSCRIBED` (reconnect), plus every 10 minutes.
  - Create it with `webPreferences.backgroundThrottling: false`. Otherwise Chromium throttles timers in the hidden window, and the realtime heartbeat and hourly token refresh stop without any error.
  - On `powerMonitor` `resume` and `unlock-screen`, force a full reload and resubscribe.
  - It broadcasts the full note list to the main process. The main process opens and closes note windows to match `on_desktop` (and `deleted_at is null`), and forwards data to each window over IPC.
  - Use contextIsolation and a preload with a whitelist of IPC channels.
  - Load supabase-js from `node_modules/@supabase/supabase-js/dist/umd/supabase.js`.
- **Realtime subscription (PC and iPhone):** subscribe to `postgres_changes` on `public.notes` with **no filter**. Supabase can't filter DELETE events, and with RLS on, a DELETE payload contains only the primary key, so handle DELETE by removing `payload.old.id`. RLS still protects INSERT and UPDATE.
- **Note window:**
  - Frameless, background in the note's color, `skipTaskbar`, a draggable header.
  - Not always on top by default. A tray menu toggle "Keep notes on top" applies `setAlwaysOnTop` to all note windows and is remembered locally.
  - Title input and body textarea, both with `dir="auto"` and `unicode-bidi: plaintext`, so each line aligns by its own language.
  - Buttons: + (new note), color picker, × (remove from desktop; the note itself is kept), delete (moves to Trash; two clicks to confirm, never `confirm()` dialogs).
  - Position and size are saved, debounced, to the `desktop_*` columns. If a saved rectangle isn't mostly inside one of the work areas from `screen.getAllDisplays()` (multi-monitor aware), reset it onto the primary display.
- **Closing vs. quitting (important):** keep a global `isQuitting` flag. Set it on `app` `before-quit`, on each BrowserWindow's `session-end` event (Windows shutdown/logoff), and on `powerMonitor` `shutdown`. Closing a note window (×, Alt+F4) sets `on_desktop = false` **only when `isQuitting` is false**. Otherwise shutting down Windows would take every note off the desktop.
- **"All notes" manager window:**
  - Login form when signed out.
  - Searchable list where each row has a "show on desktop" switch. That switch is how I choose widgets.
  - New note, sign out, connection status.
  - **Trash view:** notes with `deleted_at` set, each with Restore and "Delete forever" (two clicks to confirm). This is the only place a hard delete happens.
  - Closing it hides it.
- **Tray:** New note / All notes / Keep notes on top / Start with Windows (`setLoginItemSettings`) / Open phone app / Check for updates / Quit. Single-instance lock.
- **Auto-update:** use `electron-updater` with the GitHub Releases provider (public repo, no token needed). Check on startup and every 6 hours, download in the background, and show a tray notification "Restart to update". Works unsigned.
- **Saving:** debounce text saves about 500 ms, flush on blur and before quit. Apply incoming rows only if `updated_at` is ≥ the local copy's.
- **Conflict rule and echo detection:** each window keeps, per note and per field, the last value it sent. When a remote update arrives:
  - If the incoming value equals the last value I sent → it's an echo of my own save; apply silently.
  - Else if I'm currently focused in that field and have unsaved or recently typed changes → don't overwrite. Show a banner with "Load new version" / "Keep mine" ("Keep mine" saves my text over it).
  - Else → apply.
- Generate a tray icon (PNG) and `build/icon.ico` (256 px or larger), with a script (e.g. `png-to-ico`), not by hand.
- Build an NSIS installer. It will be unsigned; tell me about the SmartScreen "More info → Run anyway" step.

### iPhone app: static PWA on GitHub Pages
- Plain HTML/CSS/JS. **Vendor supabase-js** into `web/vendor/` at a pinned version (the ESM build), so the app can start offline. No CDN imports. Use relative paths so it works under `/DriftNote/`.
- `manifest.webmanifest`, apple-touch-icon, `apple-mobile-web-app-capable`, `viewport-fit=cover` with safe-area insets, `100dvh`.
- Service worker: network-first with a cache fallback, **for same-origin app-shell files only**. Never cache requests to `*.supabase.co`. Version the cache name and delete old caches on `activate`.
- **Screens:**
  - Login.
  - Grid of colored cards with search. Pinned notes go in a top section, with a pin banner on each card.
  - + button.
  - Full-screen editor: title, body, color, pin toggle, delete (to Trash) with confirm. Autosave.
  - A new note is only created once it has content.
  - After a delete, show an "Undo" toast for a few seconds (restores the note).
- Use `dir="auto"` and `unicode-bidi: plaintext` everywhere text is shown or edited.
- Realtime subscription as described above. On `visibilitychange` → visible, reload everything and resubscribe if needed, because iOS kills sockets in the background.
- Use the same conflict banner and echo detection as the PC.
- Show an offline indicator, and a "couldn't save" toast that keeps my text.

### Config and secrets
- The Supabase URL and publishable (anon) key are public by design. Put them in **one committed file**, `config.js` at the repo root. Copy it into `web/` and `desktop/` with a small npm script (run by `npm start`, the desktop build and the web deploy workflow). No generated config, no GitHub variables for it.
- GitHub repo **variable**: `SUPABASE_PROJECT_REF` (used by the deploy workflow).
- GitHub repo **secrets**:
  - `SUPABASE_ACCESS_TOKEN`: for deploying the function.
  - `NOTES_API_KEY`: for the keep-alive and backup workflows.
- Supabase function secrets: `NOTES_API_KEY` and `OWNER_USER_ID`.
- **The API key must never appear in this chat, in the repo, or in any command output you can see.** Don't generate it yourself. Give me one PowerShell block that I run myself with `!` (after `supabase login` and `supabase link`). It must generate the key, set the function secret, set the GitHub secret (`gh secret set NOTES_API_KEY`), and copy the key to my clipboard, without printing it:
  ```powershell
  $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  $k = -join ($b | % { $_.ToString('x2') })
  supabase secrets set "NOTES_API_KEY=$k" | Out-Null
  $k | gh secret set NOTES_API_KEY
  Set-Clipboard $k; Remove-Variable k, b
  "Key set in Supabase and GitHub, and copied to clipboard."
  ```
  Then I paste it into ChatGPT and Gemini myself. Reuse the same block for key rotation.

### Repo layout and CI
```
DriftNote/
├── config.js  (public Supabase URL + publishable key, committed)
├── supabase/  (config.toml with [functions.notes-api] verify_jwt=false, migrations/, functions/notes-api/index.ts)
├── desktop/   (Electron app, package.json with electron-builder + electron-updater config)
├── web/       (PWA, web/vendor/ with pinned supabase-js)
├── scripts/
│   └── smoke-test.ps1        → end-to-end API check (see below)
├── .github/workflows/
│   ├── deploy-web.yml        → GitHub Pages (Settings → Pages → Source: GitHub Actions)
│   ├── build-desktop.yml     → windows-latest; upload the .exe as an artifact; on v* tags publish a GitHub Release
│   │                           with the installer + latest.yml (needed by electron-updater), permissions: contents: write
│   ├── deploy-supabase.yml   → supabase/setup-cli, `supabase functions deploy notes-api --remote=… --no-verify-jwt --yes`
│   ├── keep-alive.yml        → daily cron: GET /notes?limit=1 with the API key (prevents the free project pausing)
│   └── backup.yml            → weekly cron + manual run: GET /notes?include_deleted=true, save as a dated JSON
│                               workflow artifact (90-day retention)
└── README.md  (full setup guide, including "rotate the API key" and "restore from backup")
```

**Smoke test (`scripts/smoke-test.ps1`):** reads `DRIFTNOTE_API_URL` and `DRIFTNOTE_API_KEY` from environment variables (never as arguments). It then runs against the deployed function and prints PASS/FAIL per step:
- REST: create a note with a Hebrew + English title → get it → search for a Hebrew word → patch color and pinned → delete (soft) → confirm it's hidden from the list and visible with `trash=true` → restore → delete again.
- Also: a request without a key gets 401, and `GET /openapi.json` works without a key.
- MCP: `initialize` → `notifications/initialized` (expect 202) → `tools/list` (expect 6 tools) → `tools/call list_notes`.

It removes its test note from the list at the end (soft-deleted, tagged `[smoke-test]` in the title).

## Order of work
1. Ask the open questions above, and check the tools on my PC.
2. Guide me through the backend first:
   1. Create the Supabase project (Frankfurt region) and run the SQL.
   2. Disable sign-ups, create my user, copy my user ID.
   3. Copy the project URL and publishable key into `config.js`.
3. Write all the code. Test what you can locally against the real Supabase: the API logic with mocks and with `supabase functions serve`, the PWA on a local server, and the Electron app with `npm start`.
4. Guide me step by step:
   1. Create the GitHub repo and push.
   2. `supabase login`/`link`, then run the API-key block above myself, then set `OWNER_USER_ID`.
   3. Add the GitHub variable, the `SUPABASE_ACCESS_TOKEN` secret, and enable Pages.
   4. Run the workflows (deploy function, deploy web, build desktop; then trigger keep-alive and backup once by hand).
   5. **Run the smoke test.** Fix everything until all steps pass before continuing.
   6. Install the PWA on the iPhone (Safari → Share → Add to Home Screen).
   7. Install the Windows app. Tag `v1.0.0` so the first release exists for auto-update.
   8. Create a Custom GPT (visibility: Only me): Actions → import `/openapi.json` → Authentication: API key, Bearer.
   9. Connect Gemini as decided in question 2: a custom MCP connection with the `/mcp/<key>` URL if that product has no headers, or Gemini CLI `settings.json` with `httpUrl` and an `Authorization` header.
5. End-to-end test:
   - ChatGPT creates a note → it appears live on the iPhone and, after I toggle "show on desktop", on the PC.
   - Gemini deletes it → it disappears everywhere → I restore it from the PC Trash.
   - Shut down and restart Windows → the same notes are still on the desktop.

---

## Appendix: database SQL (already written)

```sql
create table if not exists public.notes (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title       text not null default '' check (char_length(title) <= 500),
  content     text not null default '' check (char_length(content) <= 50000),
  color       text not null default 'yellow'
              check (color in ('yellow', 'green', 'pink', 'purple', 'blue', 'gray')),
  pinned      boolean not null default false,   -- iPhone: shown at the top with a pin banner
  on_desktop  boolean not null default false,   -- Windows: shown as a desktop widget
  desktop_x   integer,
  desktop_y   integer,
  desktop_w   integer,
  desktop_h   integer,
  deleted_at  timestamptz,                      -- null = active; set = in Trash
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists notes_user_updated_idx on public.notes (user_id, updated_at desc);

create or replace function public.notes_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now();
    new.updated_at := now();
    return new;
  end if;

  new.user_id := old.user_id;
  new.created_at := old.created_at;
  if (new.title, new.content, new.color, new.pinned, new.deleted_at)
     is distinct from (old.title, old.content, old.color, old.pinned, old.deleted_at) then
    new.updated_at := now();
  else
    new.updated_at := old.updated_at;
  end if;
  return new;
end;
$$;

drop trigger if exists notes_before_update on public.notes;
drop trigger if exists notes_before_write on public.notes;
drop function if exists public.notes_before_update();
create trigger notes_before_write
  before insert or update on public.notes
  for each row execute function public.notes_before_write();

alter table public.notes enable row level security;

drop policy if exists "notes_select_own" on public.notes;
drop policy if exists "notes_insert_own" on public.notes;
drop policy if exists "notes_update_own" on public.notes;
drop policy if exists "notes_delete_own" on public.notes;

create policy "notes_select_own" on public.notes
  for select to authenticated using (user_id = (select auth.uid()));
create policy "notes_insert_own" on public.notes
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy "notes_update_own" on public.notes
  for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "notes_delete_own" on public.notes
  for delete to authenticated using (user_id = (select auth.uid()));

-- Explicit grants, so this works even when "Grant API access to new tables automatically" is off.
revoke all on public.notes from anon;
grant select, insert, update, delete on public.notes to authenticated;  -- PC and iPhone apps (limited by RLS)
grant select, insert, update, delete on public.notes to service_role;   -- the notes-api function

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'notes'
  ) then
    alter publication supabase_realtime add table public.notes;
  end if;
end $$;
```
