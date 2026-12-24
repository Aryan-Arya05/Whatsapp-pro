# WA Pro

Multi-tenant team inbox and broadcast console on the official WhatsApp Cloud API.

- `index.html`, `app.js`, `styles.css`, `config.js` — the web app (static, served by GitHub Pages)
- `supabase/functions/` — server functions deployed to the Supabase project `wa-broadcast`
  - `wa-webhook` — receives Meta's webhooks (incoming messages, delivery statuses)
  - `wa-send` — sends an agent's reply inside the 24-hour window
  - `wa-broadcast-worker` — sends queued broadcasts, woken every minute by the database scheduler
  - `wa-template` — creates a template on Meta and submits it for review
  - `wa-connect` — connects a WhatsApp Business Account and syncs numbers and templates

Server secrets (Supabase → Edge Functions → Secrets): `WA_VERIFY_TOKEN`, optionally `META_APP_SECRET`.
Access tokens are stored per workspace in a server-only table, never in this repo.
