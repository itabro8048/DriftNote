# DriftNote

Real-time synced sticky notes and reminders: a Windows desktop widget, an iPhone app (PWA), and an API so AI assistants (Claude, Gemini, ChatGPT) can read and edit your notes and tasks. Every change shows up everywhere immediately.

**Features:** rich-text notes (Hebrew and English, bullets, checkboxes), colors, pin, Trash; projects (with archive and Trash) for notes and tasks; a Reminders tab (Late, Today, Upcoming, No date, Done) with due dates and reminder times; reminder notifications on the iPhone and Windows (once per reminder; tapping one shows the Reminders tab); a Home tab on the iPhone with what changed and what's coming up.

| Part | What it is | Where it lives |
|---|---|---|
| Database + login | Supabase (free tier): tables `notes`, `tasks`, `projects`, `push_subscriptions`; realtime | `supabase/migrations/` |
| AI API | Supabase Edge Function `notes-api`: REST + OpenAPI, and MCP for Claude, Gemini and ChatGPT | `supabase/functions/notes-api/` |
| Notifications | Edge Function `push-send`, called every minute by `pg_cron`: Web Push to the iPhone; Windows shows the same alerts | `supabase/functions/push-send/` |
| Windows app | Electron: one floating window per desktop note, a tray icon, an "All notes" window | `desktop/` |
| iPhone app | Static PWA on GitHub Pages | `web/` |
| Automation | GitHub Actions: deploy web, build installer, deploy API, keep-alive, weekly backup | `.github/workflows/` |

## How it fits together

- All clients talk to one Supabase database and get live updates over Supabase Realtime.
- The PC and iPhone sign in with your email and password. Row Level Security limits every query to your own notes.
- AI assistants use the `notes-api` function with a private API key (`NOTES_API_KEY`). The function writes as your user (`OWNER_USER_ID`).
- **Deleting never destroys anything right away.** Notes, tasks and projects go to the Trash (`deleted_at`). Only the PC's Trash view (notes) and the iPhone's project Trash can delete forever. Deleting a project forever keeps its notes and tasks (they just lose the project).
- **Reminders:** a task's `remind_at` is the time. Every minute the database finds due reminders (`claim_due_reminders()`) and `push-send` sends them to every phone that turned notifications on. Each reminder goes off once; reminders due at the same time come as one notification. Snoozing sets a new `remind_at`, which goes off once again. A reminder found more than an hour late is sent as "Missed reminder". The Windows app sees the same alert through realtime (`remind_sent_at`) and shows a Windows notification, but only while it's running.
- `pinned` is iPhone-only (pinned notes go on top). `on_desktop` is Windows-only (which notes are widgets).
- Moving or resizing a widget doesn't reorder the iPhone list: `updated_at` only changes when title, content, color, pinned or Trash status change.

## Configuration

`config.js` at the repo root holds the **public** Supabase URL and publishable key, plus the phone app's address. It is committed on purpose: these values are meant to be public, and the database rules protect your data. `npm start`, the desktop build and the web deploy copy it into `web/` and `desktop/src/`.

| Where | Name | What |
|---|---|---|
| GitHub → Settings → Secrets and variables → Actions → **Variables** | `SUPABASE_PROJECT_REF` | The project ref (the `xxxx` in `https://xxxx.supabase.co`) |
| GitHub → … → **Secrets** | `SUPABASE_ACCESS_TOKEN` | Supabase personal access token (for deploying the function) |
| GitHub → … → **Secrets** | `NOTES_API_KEY` | The API key (for keep-alive and backup) |
| Supabase function secrets | `NOTES_API_KEY`, `OWNER_USER_ID` | The API key, and your user id |

**Never** put `NOTES_API_KEY`, the service role key or any secret key in the repo or in a chat.

## API

Base URL: `https://<project-ref>.supabase.co/functions/v1/notes-api`

| Method | Path | Notes |
|---|---|---|
| GET | `/openapi.json` | OpenAPI 3.1 spec, no key needed |
| GET | `/notes` | `?q=` (every word must match, Hebrew-safe), `?color=`, `?pinned=`, `?on_desktop=`, `?trash=true`, `?include_deleted=true`, `?limit=` (default 50) |
| GET | `/notes/{id}` | |
| POST | `/notes` | `title`, `content`, `color`, `pinned`, `on_desktop`, `project_id` |
| PATCH | `/notes/{id}` | Any of the fields above |
| DELETE | `/notes/{id}` | Moves the note to the Trash |
| POST | `/notes/{id}/restore` | Takes it out of the Trash |
| GET, POST | `/tasks` | List (filters: see `/openapi.json`; `?include_deleted=true`) or create: `title`, `details`, `due_date` (YYYY-MM-DD), `remind_at` (date and time with offset), `project_id`, `done` |
| GET, PATCH, DELETE | `/tasks/{id}` | DELETE moves it to the Trash; `POST /tasks/{id}/restore` brings it back |
| GET, POST | `/projects` | List (`?include_archived=true`, `?include_deleted=true`) or create: `name`, `color` |
| GET, PATCH, DELETE | `/projects/{id}` | PATCH can archive; DELETE moves it to the Trash; `POST /projects/{id}/restore` brings it back |
| POST | `/mcp` | MCP (Streamable HTTP, stateless JSON). 17 tools: `list_/get_/create_/update_/delete_/restore_note`, the same six for tasks, and `list_/create_/update_/delete_/restore_project` |
| POST | `/mcp/<key>` | The same, with the key in the URL, for clients that can't send headers |

Auth: `Authorization: Bearer <NOTES_API_KEY>`.

## Setup

These are the one-time steps, in order.

### 1. Supabase project
1. Sign up at [supabase.com](https://supabase.com) → **New project**. Name `DriftNote`, region **Central EU (Frankfurt)**, generate a strong database password and keep it in your password manager.
2. **SQL Editor** → New query → paste each file in `supabase/migrations/`, oldest first, → **Run**. (Migrations are never applied automatically. They only add things, so running one again is safe.)
3. **Authentication → Sign In / Providers**: Email enabled, **Allow new users to sign up: off**.
4. **Authentication → Users → Add user → Create new user**: your email and a password, **Auto Confirm User** on. Copy the user's **UID**.
5. **Project Settings → API Keys**: copy the **Project URL** and the **publishable** key into `config.js`.

### 2. GitHub repo
1. Create the public repo `DriftNote` and push (`gh repo create DriftNote --public --source . --push`).
2. **Settings → Pages → Source: GitHub Actions**.
3. Add the `SUPABASE_PROJECT_REF` variable and the `SUPABASE_ACCESS_TOKEN` secret (token from Supabase → Account → Access Tokens).

### 3. API key and function secrets (run these yourself)
In PowerShell in the repo folder:
```powershell
npx supabase login
npx supabase link --project-ref <project-ref>
npx supabase secrets set OWNER_USER_ID=<your user UID>
```
Then generate the API key. This sets it in Supabase and GitHub and copies it to your clipboard **without showing it**:
```powershell
$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
$k = -join ($b | % { $_.ToString('x2') })
npx supabase secrets set "NOTES_API_KEY=$k" | Out-Null
$k | gh secret set NOTES_API_KEY
Set-Clipboard $k; Remove-Variable k, b
"Key set in Supabase and GitHub, and copied to clipboard."
```
Save the key in your password manager right away.

### 4. Deploy
**Actions** tab → run **Deploy notes API**, **Deploy web app**, **Build Windows app**, **Keep Supabase awake**, **Back up notes**.

### 5. Smoke test
```powershell
$env:DRIFTNOTE_API_URL = 'https://<project-ref>.supabase.co/functions/v1/notes-api'
$env:DRIFTNOTE_API_KEY = Get-Clipboard
./scripts/smoke-test.ps1
```
Every step must say PASS.

### 6. iPhone
Open `https://itabro8048.github.io/DriftNote/` in **Safari** → Share → **Add to Home Screen** → open it from the Home Screen and sign in. For reminders: **Account → Allow notifications** (this only works in the Home Screen app, not in Safari).

### 6b. Notifications (one time)
Copy a Supabase access token to the clipboard and run `pwsh -NoProfile -File scripts/setup-push.ps1`. It sets the Web Push keys and the every-minute timer without printing any secret. Delete the access token in Supabase afterwards.

### 7. Windows
Raise `version` in `desktop/package.json`, then tag a release with the same number: `git tag v1.1.0; git push --tags`. When **Build Windows app** finishes, download `DriftNote-Setup-1.1.0.exe` from the repo's **Releases** page and run it. The installer isn't signed, so Windows SmartScreen will warn you: click **More info → Run anyway**. Sign in from the "All notes" window. Later versions install themselves (tray → **Restart to update**).

### 8. Claude and ChatGPT
Both connect over MCP. Use the URL with the key in it, `https://<project-ref>.supabase.co/functions/v1/notes-api/mcp/<key>` (treat it like a password), with no other authentication.
- **Claude** (claude.ai): Settings → Connectors → **Add custom connector**, paste the URL.
- **ChatGPT**: custom GPTs with Actions were retired in December 2026. Add DriftNote as a custom MCP connector (Settings → Apps / Connectors → Create; in a work or school workspace an admin must allow custom connectors first).
- Tools other than MCP can still use the REST API and `/openapi.json` with `Authorization: Bearer <key>`.

### 9. Gemini
- **Gemini app** (if your account has it: Connectors → add a custom connector): server URL `https://<project-ref>.supabase.co/functions/v1/notes-api/mcp/<key>`. This form puts the key in the URL, so treat that URL like a password.
- **Gemini CLI** (`%USERPROFILE%\.gemini\settings.json`):
  ```json
  {
    "mcpServers": {
      "driftnote": {
        "httpUrl": "https://<project-ref>.supabase.co/functions/v1/notes-api/mcp",
        "headers": { "Authorization": "Bearer <key>" }
      }
    }
  }
  ```

## Rotate the API key
Do this if the key may have leaked (for example, if the `/mcp/<key>` URL was shared).
1. Copy a Supabase access token to the clipboard and run `pwsh -NoProfile -File scripts/setup-secrets.ps1 -RotateKeyOnly` (or run the key block in step 3 again). It replaces the key in Supabase and GitHub, and the old key stops working immediately.
2. Put the new `/mcp/<key>` URL into every connector that uses it (Claude, Gemini, ChatGPT), and the new key into Gemini CLI `settings.json`.

## Restore from a backup
**Actions → Back up notes** (runs weekly) → open a run → download the artifact. It holds three JSON files:
- `driftnote-backup-<date>.json`: all notes, including the Trash (`notes: [...]`).
- `driftnote-tasks-<date>.json`: all tasks, including done and deleted ones (`tasks: [...]`).
- `driftnote-projects-<date>.json`: all projects, including archived and deleted ones (`projects: [...]`).

To bring something back, `POST` it to `/projects` first, then `/notes` and `/tasks` with the new `project_id` (the smoke-test script shows how to call the API from PowerShell). Anything that is only in a Trash can just be restored in the apps. The artifact holds your real notes: keep the download private.

## Development
```powershell
npm test                          # API unit tests (Node 24 runs the TypeScript directly)
node scripts/local-api.ts         # API on http://localhost:8787 with an in-memory store
npm run web                       # iPhone app on http://localhost:5173
cd desktop; npm start             # Windows app against the real Supabase
npm run icons                     # regenerate all icons
npm run vendor                    # re-copy supabase-js into web/vendor after upgrading it in desktop/
```
Desktop debug log: `$env:DRIFTNOTE_DEBUG = "$env:TEMP\driftnote.log"; npm start`.

Free tier note: Supabase pauses free projects after about a week without activity. The daily **Keep Supabase awake** workflow prevents that.
