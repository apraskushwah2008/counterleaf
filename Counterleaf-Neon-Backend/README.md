# Counterleaf backend on Render Free and Neon

This archive contains the Node API and platform operator console. Deploy only the backend at this stage. It does not include the guest or staff frontend.

## 1. Create the database

Create a dedicated Free project in [Neon](https://console.neon.tech/), preferably in the same region as the Render service. Use PostgreSQL 17, the primary branch, database neondb and the project owner role. Select Connect, switch Connection pooling off, and copy the full PostgreSQL URI directly into Render's DATABASE_URL secret. Keep the password and SSL parameters. The hostname must not contain -pooler. Do not put the URI in Git, screenshots, build commands or chat.

The backend verifies remote TLS certificates and uses one direct PostgreSQL session with per-restaurant search paths. It creates the counterleaf registry and a tenant schema per restaurant. Render refuses to start without DATABASE_URL. An empty Neon project starts with no restaurant data.

## 2. Deploy the source

Extract the ZIP. Commit its contents to the existing GitHub repository in Counterleaf-Backend, replacing old backend source and both package files. Confirm Counterleaf-Backend/package.json and Counterleaf-Backend/server/postgres.sql exist on main. If package.json is at repository root instead, clear Root Directory. Never commit .env, restaurant data, photos, logs or node_modules.

| Render Web Service field | Value |
|---|---|
| Language and branch | Node and main |
| Root Directory for nested layout | Counterleaf-Backend |
| Instance | Free, one instance, no disk |
| Build Command | npm ci --include=dev && npm run build |
| Start Command | npm run migrate && npm start |
| Health Check Path | /health |

### Environment variables

| Key | Value |
|---|---|
| NODE_ENV | production |
| NODE_VERSION | 24.24.0 |
| FRONTEND_ORIGIN | https://thekriyeta.online |
| DATABASE_URL | Full Neon direct URI from Connect |
| BOOTSTRAP_LOGIN | platform-owner |
| BOOTSTRAP_PASSWORD | Generate a unique random password of 24–64 characters privately and store it in a password manager |

The last two are for the first deployment only. Start runs migration and creates a salted password hash only if no operators exist. After login remove both BOOTSTRAP variables and save and redeploy. Changing them does not reset an account. Render supplies PORT and RENDER_EXTERNAL_URL. Secure cookies are automatic. Leave PLATFORM_DATA, PLATFORM_INIT, DB_PATH, PLATFORM_ORIGIN and PORT unset. If you later add an API hostname, set PLATFORM_ORIGIN to its exact HTTPS origin. Use no trailing slash for origins.

Open /health on your actual Render HTTPS URL and expect {"ok":true}. This is a process check. Open /platform on that same host and sign in to verify the database. A 404 at / is expected. Verify your account and restaurant list after a restart.

## 3. Add a restaurant

For a new restaurant, create it in /platform with a unique slug such as demo-cafe and time zone Asia/Kolkata. Select Invite admin. If RESEND_API_KEY and INVITE_FROM are configured with a verified sender, use the emailed activation link. Otherwise complete setup within 24 hours on your own trusted PC. Render Free has no shell.

Extract a separate private copy outside Git. In that folder create a file named .env containing only DATABASE_URL= followed by the same direct Neon URI on one line. Run in PowerShell with Node 24.24.0 installed.

~~~powershell
npm.cmd ci --include=dev
npm.cmd run onboard -- demo-cafe owner
~~~

Use the real slug. Enter a new hidden restaurant owner password at the prompt. Keep this separate from the operator password. Remove the temporary .env when finished. Optional email loyalty verification also needs RESEND_API_KEY, LOYALTY_FROM and a stable private LOYALTY_SECRET of at least 32 random characters. Configure PUSH_CONTACT if needed.

## Optional migration of a local restaurant

Do this only when ready to copy private restaurant data to Neon. Skip creating that restaurant in the console. Complete outstanding orders, stop local sales and preserve an offline copy of the SQLite database and associated WAL files. Use the private folder and .env above, a new slug, and the original time zone.

~~~powershell
npm.cmd run import-local -- my-cafe "D:\restaurant qr system\data\restaurant.sqlite" Asia/Kolkata
~~~

The importer reads a standalone v13 or v14 source in read-only mode. It requires a restaurant name and owner. It copies business records, staff hashes, photos, logos, customer records, audit and loyalty history. Sessions, push subscriptions, invitations and local backup files stay behind. Restart the Render service to reload restaurants. Compare totals and counts before switching over. Keep the original offline. Do not sell on both systems simultaneously.

## Limits and recovery

[Render Free](https://render.com/docs/free) can sleep after 15 minutes of inactivity. Allow for startup delays, restarts, and delayed order processing or notifications. Free hours are shared across the workspace. Keep a single instance. Database calls serialize and wait for network responses, so use close regions and test load before live service. The staff and guest apps still need same-site HTTPS integration and cookie and streaming tests before printing QR codes. The raw Render host and the frontend domain are separate sites.

Monitor [Neon quotas](https://neon.com/pricing) including compute and database storage. Photos, logos and manual snapshots consume storage. In-app snapshots live inside the same Neon database and omit login credentials and live tokens. A restore creates a safety snapshot and replaces restaurant business data. Keep independent encrypted PostgreSQL backups off-service and test recovery in isolation.

## Local development

Without DATABASE_URL and Render settings, the existing SQLite platform remains available. Use npm run migrate, npm run bootstrap -- platform-owner and npm start. Run npm run build, npm run lint and npm test. For the PostgreSQL integration test only, set COUNTERLEAF_TEST_DATABASE_URL to a new empty disposable local PostgreSQL database and run node --test tests/platform.test.ts. It writes test accounts and sample orders.

[Neon connections](https://neon.com/docs/connect/connect-from-any-app) · [Render environment](https://render.com/docs/environment-variables) · [Node on Render](https://render.com/docs/node-version)
