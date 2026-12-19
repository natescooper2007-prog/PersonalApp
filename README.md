# Personal Hub

My personal-improvement app: daily habits, to-dos, school deadlines, workouts, cooking, triathlon prep and DragonVale, in one installable phone app (PWA). The full plan is in [SPEC.md](SPEC.md), built one step at a time.

Same setup as Nate's Kitchen: Node + Express serving plain HTML/CSS/JS (no build step), Postgres on Neon, deployed on Render.

## Local setup

1. Install Node.js 18 or newer, then run `npm install`.
2. Copy `.env.example` to `.env` and fill it in:
   - `DATABASE_URL`: in Neon, create a project (or a database in an existing one) for this app, make a **dev** branch, and copy its **pooled** connection string.
   - `SESSION_SECRET`: `openssl rand -hex 32`
   - `TOKEN_ENCRYPTION_KEY`: `openssl rand -base64 32` (32 random bytes, base64). It encrypts Google OAuth tokens in the database (step 7). Use a different key in production than in dev. Keep it safe: if it changes, stored tokens can't be read, and you'll have to reconnect Google.
   - `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`: create a Google OAuth **Web application** client as described below.
   - `GOOGLE_REDIRECT_URI`: locally, `http://localhost:3000/api/school/google/callback`.
   - `ANTHROPIC_API_KEY`: required to extract syllabus deadlines. Keep it private.
   - `ANTHROPIC_MODEL`: defaults to `claude-sonnet-5-5`.
   - `EMAIL_WEBHOOK_SECRET`: `openssl rand -hex 32`; shared only with your Gmail Apps Script.
   - `GARMIN_API_KEY`: your Garmin Connect Personal API key, as described in the Workouts setup below. Leave it empty to turn Garmin sync off.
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
- Connect Google Calendar in School > Schedule. Confirm today's events and the rest
  of this week's events use the account time zone, and calendar course codes appear in
  the class dropdown and Settings.
- Label a test email `deadlines`, review the extracted candidates in School > Pending,
  and confirm that skipping and approving each candidate works.
- Upload a text-based syllabus PDF in School. Confirm inferred years and default
  11:59 PM times, resolve vague dates, choose/create the course, and review any
  Brightspace duplicate warning before saving. Recurring items require individually
  entered dates; the importer never generates occurrences.
- Run `npm test`.

## School courses: cleanup, Archive and Trash

- Courses from Brightspace, Google Calendar, syllabus uploads and email reviews are matched by course code (`ECSE-200-001/002`, `Fall 2026 - ECSE-200` and `ECSE 200` are one course). A new spelling becomes an alias.
- After each sync, names that still don't match go to Claude in one batch (`ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`; only course names, statuses and deadline counts are sent). Duplicates merge into the existing course; non-courses go to Trash with Claude's reason. A name with a clear course code (after a term, or with a section number) is never trashed. If Claude is unavailable, the course stays active and is reviewed at the next sync.
- Courses whose term has ended move to Archive automatically (Fall ends Dec 31, Winter Apr 30, Summer Aug 31). The term comes from the name, or from the course's last deadline. A course you restore from Archive stays active.
- Settings → School courses: Archive and Trash buttons on each course; collapsed Archived and Trash sections with Restore; "Delete forever" (from Trash) moves the deadlines to another course or deletes them; "Merge into…" in the edit form; "Clean up courses" previews merges, trash, archive and clean names, and applies only the ticked items.
- Syncs never re-create an archived, trashed, merged or deleted course. Archived deadlines stay in History; trashed ones are hidden everywhere.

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
| `BRIGHTSPACE_FEED_URL` | Your private Brightspace iCal feed URL |
| `ANTHROPIC_API_KEY` | Your private Anthropic API key |
| `ANTHROPIC_MODEL` | `claude-sonnet-5-5` |
| `EMAIL_WEBHOOK_SECRET` | Shared random secret for the Gmail Apps Script webhook |
| `GOOGLE_CLIENT_ID` | OAuth Web client ID from Google Cloud |
| `GOOGLE_CLIENT_SECRET` | OAuth Web client secret from Google Cloud |
| `GOOGLE_REDIRECT_URI` | `https://<your-service>.onrender.com/api/school/google/callback` |
| `GARMIN_API_KEY` | Your Garmin Connect Personal API key (the key only, no comment) |

`PORT` is provided automatically by Render. Do not add `PORT=3000` to the production
service.

Keep a separate `TOKEN_ENCRYPTION_KEY` for development and production. Do not change
the production key after OAuth tokens are stored.

### Brightspace deadline sync

Set `BRIGHTSPACE_FEED_URL` in the local `.env` file or the Render service's Environment
settings. Keep this private URL out of source control and browser code. When configured,
the web process syncs once at startup and then hourly. The timer only runs while the
web process is awake; on Render's free web service, inactivity sleep pauses hourly
runs until the next request wakes the service.

Events whose summary ends in `- Due` are imported. Course names are read from locations
such as `Fall 2026 - ECSE-200-001/002`; synced courses appear in the existing School
class dropdown and can be nicknamed or deactivated in Settings. Feed events are
deduplicated by their iCal UID and matched to an existing deadline with the same course,
title, and local due date. Syncs update only unedited feed-owned deadlines and remove
stale feed-owned rows; manual, syllabus, and edited deadlines are preserved. Because
the feed URL is one global environment variable, sync refuses to run if more than one
app user exists rather than assigning the private feed to the wrong account.

To run a one-time sync locally, use `npm run sync:brightspace` with `DATABASE_URL` and
`BRIGHTSPACE_FEED_URL` set. The existing School migration already provides the
`deadline_sources` table used for feed deduplication.

### Syllabus deadline extraction

Set `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL` locally or in the Render service
environment. The upload accepts text-based PDFs up to 10 MB and 300 pages. The PDF
and extracted text are sent to Claude for processing, held in memory, and not stored;
only the editable deadline candidates are saved in `syllabus_uploads`.
Scanned/image-only PDFs are not supported. Missing credentials and Claude API errors
are shown in the School screen.

For a minimal live connectivity check, run `npm run check:claude` locally with those
environment variables set. It sends only “Reply with exactly the word OK.” using the
configured model, not a PDF or syllabus text. If this succeeds while syllabus upload
fails, the structured extraction request is the likely issue; if it fails, its
Anthropic error details identify the credential, credit, or model problem.

Run `npm run migrate` to apply `004_syllabus.sql`, `005_google_calendar.sql`, and
`006_email_messages.sql` before using the syllabus importer, Calendar connection, or
email approvals.
Review items before saving: unclear dates stay unresolved, dates without a time default
to 11:59 PM in the account time zone and require confirmation, and inferred years are
flagged. Course names are matched by aliases and course code; unmatched courses can be
confirmed and created in the review. Possible Brightspace duplicates with a similar
title in the same course within seven days offer merge, separate-save, or skip choices.
A merge links the syllabus source without changing the Brightspace deadline.

### Google Calendar schedule and class discovery

The app requests only
[`https://www.googleapis.com/auth/calendar.readonly`](https://developers.google.com/identity/protocols/oauth2/scopes#calendar).
Calendar events are fetched from the primary calendar when needed and are not saved
in the database. Course codes matching patterns such as `COMP 202` in event titles or
locations are added to School courses; existing nicknames and archived courses are
preserved.

#### Configure Google Cloud

Use the Google Cloud project you plan to use for Gmail as well, so future Gmail
authorization can use the same OAuth app and client.

1. In [Google Cloud Console](https://console.cloud.google.com/), select that project.
2. Open **APIs & Services > Library**, find **Google Calendar API**, and click **Enable**.
3. Open **Google Auth Platform > Branding**. Configure the app name and user-support
   email. For a personal Google account, choose **External** under **Audience**; add
   your Google account under **Test users** while the app is in Testing.
4. Open **Google Auth Platform > Data Access > Add or remove scopes**. Add only
   `https://www.googleapis.com/auth/calendar.readonly` for this step, then save.
5. Open **Google Auth Platform > Clients > Create client**. Choose **Web application**.
   Add these exact **Authorized redirect URIs** (no JavaScript origins are needed):

   ```text
   http://localhost:3000/api/school/google/callback
   https://<your-service>.onrender.com/api/school/google/callback
   ```

   Google requires the redirect URI in `GOOGLE_REDIRECT_URI` to exactly match one
   registered URI, including scheme, path, case, and trailing slash. If you use a
   custom Render domain, register that HTTPS callback instead.
6. Copy the client ID and client secret into local `.env` and the Render service
   Environment settings. Set the local redirect URI above and the exact production
   callback URL in Render. Never put the client secret in frontend code or source
   control.
7. Run `npm run migrate`, open School > Schedule, and choose **Connect Google
   Calendar**. Google will ask you to grant read-only calendar access.

Google marks this Calendar scope as sensitive. Testing mode with your account listed
as a test user is suitable for initial personal testing; Google can expire refresh
tokens for external apps left in Testing after seven days, requiring reconnection.
Moving an External app to Production may require OAuth verification for the sensitive
scope and verified app-domain/privacy-policy details. See Google's current
[OAuth consent configuration](https://developers.google.com/workspace/guides/configure-oauth-consent),
[web-server OAuth flow](https://developers.google.com/identity/protocols/oauth2/web-server),
and [verification guidance](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification).

Google OAuth tokens are encrypted with `TOKEN_ENCRYPTION_KEY`. Keep the production
key stable; changing it requires reconnecting Google. Use the School > Schedule
**Disconnect Google Calendar** button to delete the stored connection and revoke
the locally stored tokens. To revoke Google's grant too, remove Personal Hub from
your Google Account's third-party connections.

### Gmail deadline intake

The script in [`scripts/gmail-deadlines.gs`](scripts/gmail-deadlines.gs) reads messages
with the Gmail label `deadlines`, sends each plain-text body to the HTTPS backend using
a bearer secret, and adds `hub-processed` only after successful delivery. The backend
deduplicates on Gmail message ID, sends the body to Claude for extraction, then discards
it. It stores message headers and extracted review candidates, not the raw email body.
Nothing is added to or changed in deadlines until you review the candidates. Email
intake requires exactly one app owner account.

#### Configure the backend

1. Generate a long random secret locally with `openssl rand -hex 32`.
2. Add it as `EMAIL_WEBHOOK_SECRET` in the Render service's **Environment** settings.
   Do not put the secret in the Apps Script source file or commit it to the repository.
3. Deploy the app, then open the Render **Shell** and run `npm run migrate` to apply
   any outstanding migrations, including `006_email_messages.sql`.
4. Use the deployed HTTPS address for the webhook; Apps Script cannot call your local
   `localhost` server.

#### Create and configure the Gmail Apps Script

1. Sign in to the Gmail account receiving the forwarded McGill messages and open
   [script.google.com](https://script.google.com/). Choose **New project**.
2. Open `scripts/gmail-deadlines.gs` from this repository, copy its contents into the
   Apps Script editor, and save the project. This runs as a time-driven script in your
   Gmail account; do not deploy it as a web app.
3. In Gmail, create a label named exactly `deadlines`. If you use a filter to label the
   forwarded messages automatically, make sure it applies this label.
4. In Apps Script, open **Project Settings** and add these **Script Properties**:

   | Property | Value |
   | --- | --- |
   | `WEBHOOK_URL` | `https://<your-service>.onrender.com/api/school/email/webhook` |
   | `WEBHOOK_SECRET` | The same value as Render's `EMAIL_WEBHOOK_SECRET` |

5. In the Apps Script editor, select and run `sendLabeledDeadlineEmails` once. Review
   and approve the requested Gmail and external-request permissions. The script creates
   the `hub-processed` label after successful delivery.
6. Select and run `installDeadlineEmailTrigger` once. It replaces any existing trigger
   for this handler and installs a time-driven trigger that checks every five minutes.
7. Label a test email `deadlines`; after the trigger runs, open School > Pending to
   review its candidates. Each run checks up to five threads; failed deliveries remain
   unprocessed and are retried.

Use the Apps Script **Executions** page to inspect failures. The script logs HTTP status
only, not email content or the shared secret. You can retry an email by removing its
`hub-processed` label and running the handler again.

### Garmin workouts

The Workouts screen keeps the quick-log buttons and imports your Garmin Connect
activities (runs, rides, swims, strength, yoga and more) through Garmin's
[Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api),
which reads only your own account. Only one environment variable is needed:

1. Sign in to Garmin Connect on the web and open
   [Personal API Token](https://connect.garmin.com/app/settings/personalApiToken).
   Create a key and choose how long it lasts (30, 90 or 180 days, or one year). Garmin
   shows the key **only once**, so copy it straight into `GARMIN_API_KEY` in local `.env`
   and in Render Environment. Paste the key alone: no quotes, no comment on the same line.
2. Deploy and run `npm run migrate` (this applies `008_garmin.sql`, which also removes the
   old Strava tables).

There is no access token to set up. The server exchanges the key for a bearer token
itself (tokens last 24 hours and Garmin has no refresh tokens), keeps the token in
memory only, and gets a new one when it is close to expiring.

**Syncing.** The server syncs when it starts and then every hour, and the **Sync now**
button on Workouts syncs on demand. The first sync imports the last 12 months; later
syncs fetch only from the newest stored day onward. Like the Brightspace feed, the key
belongs to the hub's only user. Sync is skipped while `GARMIN_API_KEY` is empty. A
Render free service sleeps when idle, so hourly syncs only happen while it is awake;
opening the app wakes it and runs a sync at startup.

**What is stored** (`garmin_activities`): sport, name, start time, the day it counts on,
duration (Garmin's timer time, pauses excluded), elapsed time, distance (meters) and
elevation gain (meters; empty for pool swims and indoor sessions). An activity counts on
the date it happened where you were (Garmin's local start time), so workouts while
travelling land on the right day. A Garmin strength session is shown next to a Legs,
Chest, Back or Shoulders quick log from the same day, and a yoga, mobility or pilates
session next to that day's Stretch quick log, so a day you logged by hand is not counted
twice. Activities deleted in Garmin are not removed from the hub.

**When the key expires.** Garmin emails you about a week before a key expires. If Garmin
rejects the key, Settings and Workouts show "Garmin key invalid or expired". Create a new
key, update `GARMIN_API_KEY` on Render, and the next sync picks it up after the redeploy.
The key is used only on the server; it is never logged or sent to the browser.

### Recipe website (Cooking)

Cooking reads and edits the grocery list on your recipe website (Nate's Kitchen) and
lists its recipes for the recipe board. The site's list is the only copy: the hub stores
no grocery items, only your category corrections and the recipe board.

1. On the recipe website, create an API key for your account with **read and write**
   access to the grocery list (scope `grocery:write`). The site shows the key once.
2. Set `RECIPE_SITE_URL` (the site's address, e.g. `https://your-site.onrender.com`) and
   `RECIPE_SITE_API_KEY` in local `.env` and in Render Environment. Paste each value
   alone: no quotes, no comment on the same line.
3. Deploy and run `npm run migrate` (this applies `011_cooking.sql`).

Settings shows **Recipe site: Connected** when the key works. A read-only key shows "The
recipe site key is read-only"; a revoked key shows "Recipe site key invalid or revoked".
The key is used only on the server; it is never logged or sent to the browser.

**Grocery list.** Type or paste items, one per line ("2 onions", "500 g ground beef");
the hub splits each line into amount and name, and the site combines duplicates. The
list sorts itself: Rotisserie chicken (cooked chicken goes here too), Produce, Cereal and bakery, Pasta, Meat, Canned goods, Snacks and
drinks, Dry goods and spices, Frozen, Dairy (sour cream, butter, other dairy, yogurt,
cheese, milk), then Frozen pizza last. Anything whose name ends in "pizza" is frozen
pizza ("pizza sauce" and "pizza dough" are not). A keyword map sorts most items; names it
doesn't know go to Claude once, in one batch (names only), and the answer is remembered.
Moving an item with **… → Move to** is remembered for that name and always wins over the
keyword map and Claude. Ticks, edits and deletes are saved on the site, so the website
shows the same list. Ticked items stay grayed out for the rest of the day; **Clear
checked** deletes them now, and otherwise they are deleted after midnight in your time
zone (when the list next loads, and hourly while the server is awake). **Copy** copies
the unticked items as plain text, by category, ready to paste into Notes or a message.

**Sometimes need.** Under the grocery list: things you buy now and then (dish soap,
batteries). Stored in the hub only and kept until you delete them (trash button, with a
confirm). Tap **+** to put one on the grocery list; it stays on Sometimes and shows
**On list** while it's on the list unticked. The list is A to Z until you drag a row by
its handle (or use the arrow keys on the handle, or Move up/down after tapping its name);
**Sort A–Z** goes back to alphabetical. **Copy** copies it one item per line.
Migration `012_sometimes_items.sql` adds its table.

**Costco.** Under Sometimes need, a second list that works exactly the same way (add
several lines at once, tap to edit, trash with confirm, reorder, **+**, **On list**,
Copy). The two lists are separate: an item can be on both, and reordering or sorting one
leaves the other alone. Its routes are `/api/cooking/costco/*`, the same as
`/api/cooking/sometimes/*`. Migration `017_costco_list.sql` adds a `list` column
(`sometimes` | `costco`) to `reminder_items`, so names are unique per list.

**Recipe board.** Three columns: Want to make, Have the stuff to make, Want to add to my
website. On a phone, tabs show one column at a time; drag a card by its handle (⋮⋮) to
reorder it, or onto a tab to move it to the top of that column. From 720px wide all three
columns show side by side. The **…** menu moves cards without dragging. Add a card by
title, link or note, or pick a recipe from your website.

### Triathlon checklists

More → Triathlon has four checklists: Swim, Run, Bike and Race day. The first time you
open it they are filled with the items from SPEC.md (migration `013_triathlon.sql`).
Ticks stay until you reset. **Reset** unchecks the list you're on and **Reset all lists**
unchecks all four; both ask first, and neither removes anything. **Edit list** lets you
add, rename, reorder (drag the handle, use the arrow keys on it, or Move up/down) and
delete items, move an item to another group (drag it into that group, or pick the group
in the item's edit panel), and add, rename, reorder or delete groups
(deleting a group deletes its items, after a confirm that says how many). **Restore
default items** adds back defaults you deleted, at the end of their group, without
removing anything.

### DragonVale

More → DragonVale opens six tiles: Dragonarium, Breeding, Rift breeding, Pathways,
Available now, and Event & settings (migration `016_dragonvale.sql`).

**Dragon database.** `npm run dv:import`, or **Refresh from wiki** in DragonVale's Event &
settings (at most once every 5 minutes), imports the shared facts from the DragonVale wiki's
`Data:Dragons.json`, `Data:BreedingHints.json`, `Data:Limited.json` and `Data:Dragonarium.json`:
names, sections in Dragonarium order, elements, rarity, limited/permanent, availability and
breeding requirements. No descriptions, prices or images: each dragon links to its wiki page.
The wiki blocks `?action=raw` for scripts (a Cloudflare check), so the importer reads the same
page source through the wiki's MediaWiki API. Each import checks the sections against your
sheet, `data/dragonarium-sections.csv`, and the report (Event & settings → Import report) lists
any differences, names it couldn't match, and dragons without a wiki page. The only name
mapping is the reviewed `data/dragonvale-name-fixes.json`. Section memberships the wiki is
missing go in `data/dragonarium-section-fixes.json` (for example Mistletoe in Cold); each import
adds them, and the report says when the wiki has caught up so a fix can be removed. If the wiki can't be reached and
nothing was ever imported, the sections are seeded from the sheet.

**Using it.**
- **Dragonarium:** sections in game order with owned/total (each section's dragons A to Z), search across all dragons, All / Owned / Missing
  and Elemental / Epic / Special filters. Tap a dragon to mark it owned (an Undo toast follows
  each tap); ⓘ opens its page with Prev / Next through the section. Dragons not available now
  are grayed out; limited ones that can't be confirmed say "availability unsure".
- **Event:** pick the wiki's event, type one, or No event; it stays until you change it. Its
  dragons count as available, and limited dragons added to the breeding list are filed under it.
- **Breeding:** event combos first, then permanent (only permanent with no event). Adding a dragon
  looks up its combo and suggests a pair (you can type the parents instead). Ticked "Got it"
  combos move to My dragons when you leave the page; "Moved to My dragons" offers Undo for a day.
  **By parents** works the other way round: type two parents and the app picks the dragon the
  wiki names those two as parents of (if it can be bred now), otherwise it lists everything they
  can breed now (named parents and elements covered; primaries when a parent has the element),
  ones you don't own first. `GET /api/dragonvale/children?a=&b=`, rules in `childrenOf()`.
- **Rift breeding:** rift-only dragons by required alignment, then "No specific alignment".
- **Pathways:** the tree of what to breed, down to dragons you own or can buy for DragonCash
  (the 10 primaries), and **Add whole path**.
- **Available now:** dragons you don't own that can be bred now, 50 at a time.

Suggested pairs come from the wiki's hints (elements between the parents, required parents) and
the dragons you own. A "Rift" element in a hint is treated as coming from breeding in the Rift,
not from a parent (the wiki lists Viridian as Dodo + Malachite, neither of which has it). Traits,
caves, weather and alignment are shown as text to check.

### Home reminders

Home has a **Reminders** section right under Every day (migration `014_reminders.sql`).
**+ Reminder** takes what to do, a date (today or later; tomorrow by default), an optional
time, and a repeat: doesn't repeat, daily, weekly, monthly or yearly.
Reminders due today or earlier show in the list (overdue ones in red); later ones sit under
**Upcoming**. Ticking a one-off reminder finishes it; ticking a repeating one moves it to
its next date (monthly reminders on the 31st land on the last day of shorter months).
**Undo** shows for a few seconds after a tick. Tap a reminder to edit or delete it. There
are no notifications yet; dates use your time zone like everything else.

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
