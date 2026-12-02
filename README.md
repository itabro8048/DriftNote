# DriftNote

Real-time synced sticky notes: a Windows desktop widget, an iPhone app (PWA), and an API so ChatGPT and Gemini can read and edit your notes. Every change shows up everywhere immediately.

| Part | What it is | Where it lives |
|---|---|---|
| Database + login | Supabase (free tier), table `public.notes`, realtime | `supabase/migrations/` |
| AI API | Supabase Edge Function `notes-api`: REST + OpenAPI for ChatGPT, MCP for Gemini | `supabase/functions/notes-api/` |
| Windows app | Electron: one floating window per desktop note, a tray icon, an "All notes" window | `desktop/` |
| iPhone app | Static PWA on GitHub Pages | `web/` |
| Automation | GitHub Actions: deploy web, build installer, deploy API, keep-alive, weekly backup | `.github/workflows/` |

## How it fits together

- All clients talk to one Supabase database and get live updates over Supabase Realtime.
- The PC and iPhone sign in with your email and password. Row Level Security limits every query to your own notes.
- ChatGPT and Gemini use the `notes-api` function with a private API key (`NOTES_API_KEY`). The function writes as your user (`OWNER_USER_ID`).
- **Deleting never destroys a note right away.** It moves the note to the Trash (`deleted_at`). Only the PC's Trash view can delete forever.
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
| POST | `/notes` | `title`, `content`, `color`, `pinned`, `on_desktop` |
| PATCH | `/notes/{id}` | Any of the fields above |
| DELETE | `/notes/{id}` | Moves the note to the Trash |
| POST | `/notes/{id}/restore` | Takes it out of the Trash |
| POST | `/mcp` | MCP (Streamable HTTP, stateless JSON). Tools: `list_notes`, `get_note`, `create_note`, `update_note`, `delete_note`, `restore_note` |
| POST | `/mcp/<key>` | The same, with the key in the URL, for clients that can't send headers |

Auth: `Authorization: Bearer <NOTES_API_KEY>`.

## Setup

These are the one-time steps, in order.

### 1. Supabase project
1. Sign up at [supabase.com](https://supabase.com) → **New project**. Name `DriftNote`, region **Central EU (Frankfurt)**, generate a strong database password and keep it in your password manager.
2. **SQL Editor** → New query → paste all of `supabase/migrations/20261202000000_notes.sql` → **Run**.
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
Open `https://itabro8048.github.io/DriftNote/` in **Safari** → Share → **Add to Home Screen** → open it from the Home Screen and sign in.

### 7. Windows
Tag a release: `git tag v1.0.0; git push --tags`. When **Build Windows app** finishes, download `DriftNote-Setup-1.0.0.exe` from the repo's **Releases** page and run it. The installer isn't signed, so Windows SmartScreen will warn you: click **More info → Run anyway**. Sign in from the "All notes" window. Later versions install themselves (tray → **Restart to update**).

### 8. ChatGPT (Custom GPT)
ChatGPT → **GPTs → Create → Configure**:
- Name: DriftNote. Instructions: "You manage my DriftNote sticky notes. Notes can be Hebrew or English. Ask before deleting."
- **Actions → Create new action → Import from URL**: `https://<project-ref>.supabase.co/functions/v1/notes-api/openapi.json`
- **Authentication → API Key → Auth Type: Bearer**, paste the key.
- Save with visibility **Only me**.

### 9. Gemini
- **Gemini app** (if your account has it: Settings → Connected apps → Add a custom app): server URL `https://<project-ref>.supabase.co/functions/v1/notes-api/mcp/<key>`. This form puts the key in the URL, so treat that URL like a password.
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
1. Run the key block in step 3 again. It replaces the key in Supabase and GitHub, and the old key stops working immediately.
2. Paste the new key into the Custom GPT's Action authentication, the Gemini app's custom app URL, and/or Gemini CLI `settings.json`.

## Restore from a backup
**Actions → Back up notes** → open a run → download the artifact. It's a JSON file with `notes: [...]`. To bring a note back, `POST /notes` its `title`, `content`, `color` and `pinned` (the smoke-test script shows how to call the API from PowerShell). Notes that are only in the Trash can just be restored from the PC's Trash view.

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
