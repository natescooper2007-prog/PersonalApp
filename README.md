# Personal Hub

My personal-improvement app: daily habits, to-dos, school deadlines, workouts, cooking, triathlon prep and DragonVale, in one installable phone app (PWA). The full plan is in [SPEC.md](SPEC.md), built one step at a time.

Same setup as Nate's Kitchen: Node + Express serving plain HTML/CSS/JS (no build step), Postgres on Neon, deployed on Render.

## Local setup

1. Install Node.js 18 or newer, then run `npm install`.
2. Copy `.env.example` to `.env` and fill it in:
   - `DATABASE_URL`: in Neon, create a project (or a database in an existing one) for this app, make a **dev** branch, and copy its **pooled** connection string.
   - `SESSION_SECRET`: `openssl rand -hex 32`
   - `TOKEN_ENCRYPTION_KEY`: `openssl rand -base64 32` (32 random bytes, base64). It encrypts Google and Strava OAuth tokens in the database, which arrive in steps 7 and 9. Use a different key in production than in dev. Keep it safe: if it changes, stored tokens can't be read, and you'll have to reconnect Google and Strava.
3. Run `npm run migrate` to create the tables.
4. Create your login (there is no signup page): `npm run user:create -- nate`. You'll be asked for a password of 10+ characters. The time zone defaults to `America/Toronto`; pass `--time-zone Area/City` to change it. To change the password later: `npm run user:create -- nate --reset-password`, which also logs out every device.
5. Run `npm start` and open http://localhost:3000.
6. Run `npm test` for the automated tests. They don't need a database.

## Installing the app (PWA)

Browsers only offer to install over HTTPS, or on `localhost` on the same computer. To install on your phone, use the live Render URL (step 3 in SPEC.md):

- **iPhone (Safari):** Share → Add to Home Screen.
- **Android (Chrome):** ⋮ menu → Install app (or the install banner).

The service worker caches the app's CSS, JS and icons, never your data. After a deploy, the app picks up new files on its own: the server stamps `sw.js` with a hash of `public/`.

## Step 1 manual test checklist

- Open `/` while logged out: you land on `/login`. Opening `/school` while logged out comes back to School after you log in.
- A wrong password shows "Wrong username or password." Six quick wrong tries show the 15-minute lockout message.
- After logging in, the five bottom tabs switch sections without a page reload. More lists Triathlon, DragonVale, Ideas and Settings. Opening one of those keeps the More tab highlighted and shows a back arrow.
- Home shows today's date in your time zone. It comes from the server, so after 7 pm in Toronto in winter it still shows today's date, even though UTC is already on the next day.
- Settings shows your username and time zone. Log out returns you to the login page, and the back button doesn't get you back in.
- In Chrome DevTools → Application: the manifest has no errors, the service worker is "activated and running", and the install button appears in the address bar.
- Turn off the network (DevTools → Network → Offline) and reload: you see the "You're offline" page.

## Step 4 manual test checklist

- Run `npm run migrate` against the development Neon branch, then restart the app.
- In Settings, add a course with a nickname and aliases. Confirm it appears in the
  School class dropdown; archive and reactivate it, and confirm old deadlines remain.
- Add a deadline for each type. Confirm choosing **Other** requires a description,
  date/time is interpreted in the account time zone, and optional weight and notes
  appear in details.
- Check, uncheck, edit and delete manual deadlines. Confirm the School filters,
  week groupings, color coding, history, source details and course nickname render.
- Confirm upcoming Home deadlines show course nickname, type and due date/time.
  Complete an item and confirm it is gray and moves below unchecked deadlines.
  Confirm an unchecked deadline within 48 hours is red and at the top.
- Confirm deadlines disappear from Home after they pass but remain in School
  history. Verify a due time at the user's local midnight boundary on a DST date.
- With a second test user, confirm their courses and deadlines are not visible or
  editable by the first user.
- Pending email approvals and Google Calendar schedule remain placeholders until
  those integrations are built in later steps.
- Run `npm test`.

## Production deployment (Neon + Render)

This app uses Neon for PostgreSQL and Render for hosting. Migrations are intentionally
not run automatically by `npm start`; apply them explicitly against the Neon database
that Render will use.

### 1. Create a production database in Neon

1. Sign in to Neon.
2. Open or create a project for Personal Hub.
3. Create or select a **production/main** branch.
4. Open **Connection details** for that branch.
5. Copy the **pooled** connection string. Neon labels it with `-pooler`.
6. Keep it private. It must be used as `DATABASE_URL` only in environment variables.

Do not paste `DATABASE_URL` into source files or chat.

### 2. Push this repository to GitHub

Create a GitHub repository and push `main`:

```bash
cd "/Users/student/Desktop/Personal App"
git remote add origin <your-github-repository-url>
git push -u origin main
```

Skip `git remote add origin` if an `origin` remote already exists.

### 3. Create the Render service

1. Sign in to Render.
2. Choose **New > Blueprint**.
3. Connect your GitHub account and select the Personal Hub repository.
4. Confirm the service name and inspect `render.yaml`.
5. Keep the build command `npm install`.
6. Keep the start command `npm start`.
7. Keep `/healthz` as the health check path.
8. Create the Blueprint and open the created web service.

You can also choose **New > Web Service** and enter the same repository and commands
manually. The commands are:

```text
Build command: npm install
Start command: npm start
Health check path: /healthz
```

### 4. Set Render environment variables

In the Render service, open **Environment**, add these variables, and save:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | The Neon production branch pooled connection string |
| `SESSION_SECRET` | Run `openssl rand -hex 32` locally and use that private value |
| `TOKEN_ENCRYPTION_KEY` | Run `openssl rand -base64 32` locally and use that private value |
| `NODE_ENV` | `production` |

`PORT` is provided automatically by Render. Do not add `PORT=3000` to the production
service.

Keep a separate `TOKEN_ENCRYPTION_KEY` for development and production. Do not change
the production key after OAuth tokens are stored.

### 5. Apply migrations

After the first deployment starts, open **Shell** in the Render dashboard and run:

```bash
npm run migrate
```

Create the login account from the same Render Shell:

```bash
npm run user:create -- nate --time-zone America/Toronto
```

The password prompt is hidden. After the password is entered, open the Render HTTPS
URL and log in. Use `--reset-password` later to change the password:

```bash
npm run user:create -- nate --reset-password
```

For every future app migration, deploy the code first or second only as appropriate,
then open Render Shell and run `npm run migrate` before using the new features. The
server does not apply migrations itself.

### 6. Verify the production service

Open these URLs, replacing the hostname:

```text
https://<your-service>.onrender.com/healthz
https://<your-service>.onrender.com/
https://<your-service>.onrender.com/manifest.webmanifest
https://<your-service>.onrender.com/sw.js
```

The health endpoint should return `ok`. The root and manifest should load over HTTPS.
On desktop Chrome, open DevTools, choose **Application**, and verify:

- the manifest is valid
- `Hub` is registered as a standalone app
- the service worker is activated
- the 192-pixel and 512-pixel icons load
- `/api/*` and `/healthz` are not incorrectly cached

### 7. Install on your phone

After the deployment is live:

**iPhone / iPad (Safari)**

1. Open the Render HTTPS URL in Safari.
2. Sign in once.
3. Tap **Share**.
4. Choose **Add to Home Screen**.
5. Confirm **Hub**, then tap **Add**.

**Android (Chrome)**

1. Open the Render HTTPS URL in Chrome.
2. Sign in once.
3. Open the Chrome menu.
4. Choose **Install app** or **Add to Home screen**.

The installed app uses the server-generated service worker cache. If an older phone
does not offer installation immediately, verify that the URL is HTTPS, the manifest
has valid icons, and the browser has a service worker active. Then close and reopen
the browser before checking the install menu again.
