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
   - `GOOGLE_SERVICE_ACCOUNT_JSON_BASE64`: the Google service account used for Work and DragonVale sheets (see Work below). Optional.
   - Everything personal (Brightspace feed, Garmin key, recipe site, sheets, portfolio, Gmail token) is saved per person in the app, under **Settings → Connections**, not in `.env`.
3. Run `npm run migrate` to create the tables.
4. Create the owner login: `npm run user:create -- nate`. Everyone else joins with an invite link (see Accounts and invites). You'll be asked for a password of 10+ characters. The time zone defaults to `America/Toronto`; pass `--time-zone Area/City` to change it. To change the password later: `npm run user:create -- nate --reset-password`, which also logs out every device.
5. Run `npm start` and open http://localhost:3000.
6. Run `npm test` for the automated tests. They don't need a database.

## Accounts and invites

The hub is invite-only. The first account (made with `npm run user:create`) is the
**owner**; `--member` makes a regular account instead.

- **Inviting.** The owner opens More → Admin → Invite someone. The link is shown once,
  works once, and expires after 7 days; send it yourself. It opens `/join`, where the
  person picks a username, password and time zone. New accounts start with each
  feature's default (School with Brightspace and Google Calendar, Workouts with manual
  workouts, and Ideas).
- **Features** (`core/features.js` is the list). In Admin, tap a person to choose their
  features: a checklist grouped by section with "Select all", presets (Student = School,
  Workouts, Ideas; Everything; None; Copy from…), and the bottom bar: Home, exactly 3
  sections, More (fewer than 3 when they have fewer sections), dragged into order, with
  an optional "Let them reorder these". Changes apply on their next page load. A feature
  marked "only for selected users" (Admin → Features) is never turned on by a preset or
  Select all: tick it for each person. A feature someone doesn't have answers 404 on
  every page and API route, its Connections card is hidden and its syncs and Claude
  calls never run. People can switch off features they were given (Settings → Sections;
  Admin shows what they've hidden) but never turn on one they weren't. New features are
  off for everyone except owners until given to someone.
- **Get started** on Home lists each feature that's on but still needs its connection,
  linking to the steps on that Connections card.
- **Admin** (owner only): the accounts list (search, joined, last active, features,
  Claude this month); on a person's page, their features, Claude cap, disable (logs them
  out everywhere) and delete with all their data (type the username to confirm).
- **Each account's data is its own.** Every personal table has `user_id ... ON DELETE
  CASCADE` and every query filters by it. Only the DragonVale wiki facts are shared.
- **Connections.** Each person saves their own Brightspace feed, Garmin key, recipe site,
  Work sheet, DragonVale sheet, portfolio and Gmail token in Settings → Connections. They
  are encrypted with `TOKEN_ENCRYPTION_KEY`, never sent back to the browser (only the
  last few characters), and every sync job loops over the people who have that
  connection, one at a time. Google Calendar uses the app's OAuth client; the app is
  unverified, so Google shows a warning (Advanced → Go to … (unsafe)), which the
  Calendar card explains.
- **Claude cap.** Every Claude call (syllabus, course review, email, grocery sorting, job
  extraction, resume picking) is counted per person per local month. The default is 100
  calls; the owner's default is 1,000. When the cap is reached the call is refused with a
  clear message (job extraction and resume picking fall back to the form or to all items).
- **Own account** (Settings → Account): change password, time zone, log out everywhere,
  download my data (JSON; leaves out sessions, encrypted values and Work passwords, and
  lists resume PDFs by name only), and delete my account.
- **Moving from the single-user setup.** On the first start, any old per-person
  environment variable (`BRIGHTSPACE_FEED_URL`, `GARMIN_API_KEY`, `RECIPE_SITE_*`,
  `GOOGLE_SHEET_ID` and `WORK_*_TAB`, `DRAGONVALE_SHEET_ID`, `PORTFOLIO_API_*`,
  `EMAIL_WEBHOOK_SECRET`) is copied into the owner's connections, once each, and the log
  says so (never the value). Once they show up in Settings → Connections, delete those
  variables from Render.
- `/privacy` explains what's stored and who can see it.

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
6. Keep the start command `npm run migrate && npm start`. **The Start Command in the
   Render dashboard must match it exactly** (Settings → Build & Deploy → Start Command):
   a dashboard value overrides `render.yaml`, and without `npm run migrate` new
   migrations aren't applied.
7. Keep `/healthz` as the health check path.
8. Create the Blueprint and open the created web service.

You can also choose **New > Web Service** and enter the same repository and commands
manually. The commands are:

```text
Build command: npm install
Start command: npm run migrate && npm start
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
| `ANTHROPIC_API_KEY` | Your private Anthropic API key |
| `ANTHROPIC_MODEL` | `claude-sonnet-5-5` |
| `GOOGLE_CLIENT_ID` | OAuth Web client ID from Google Cloud |
| `GOOGLE_CLIENT_SECRET` | OAuth Web client secret from Google Cloud |
| `GOOGLE_REDIRECT_URI` | `https://<your-service>.onrender.com/api/school/google/callback` |
| `GOOGLE_SERVICE_ACCOUNT_JSON_BASE64` | The service account key for Work and DragonVale sheets (optional) |

`PORT` is provided automatically by Render. Do not add `PORT=3000` to the production
service.

Keep a separate `TOKEN_ENCRYPTION_KEY` for development and production. Do not change
the production key after OAuth tokens are stored.

### Brightspace deadline sync

Each person pastes their private feed URL in Settings → Connections → Brightspace
calendar (stored encrypted, never sent back to the browser). The web process syncs every
person with a feed once at startup and then hourly, one person at a time. The timer only runs while the
web process is awake; on Render's free web service, inactivity sleep pauses hourly
runs until the next request wakes the service.

Events whose summary ends in `- Due` are imported. Course names are read from locations
such as `Fall 2026 - ECSE-200-001/002`; synced courses appear in the existing School
class dropdown and can be nicknamed or deactivated in Settings. Feed events are
deduplicated by their iCal UID and matched to an existing deadline with the same course,
title, and local due date. Syncs update only unedited feed-owned deadlines and remove
stale feed-owned rows; manual, syllabus, and edited deadlines are preserved. A feed only
ever writes into the account that saved it.

To run a one-time sync locally, use `npm run sync:brightspace` with `DATABASE_URL` set;
it syncs every person who saved a feed. The existing School migration already provides the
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
Nothing is added to or changed in deadlines until you review the candidates. Each person
has their own token, and emails go into the account the token belongs to.

#### Configure the backend

1. In Settings → Connections → Gmail deadlines, tap **Make a token**. It is shown once;
   only its hash is stored. Making a new one stops the old one; **Turn off** removes it.
   Do not put the token in the Apps Script source file or commit it to the repository.
2. Use the deployed HTTPS address shown on that card; Apps Script cannot call your local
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
   | `WEBHOOK_SECRET` | The token from Settings → Connections → Gmail deadlines |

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
which reads only your own account. Each person sets it up in Settings → Connections:

1. Sign in to Garmin Connect on the web and open
   [Personal API Token](https://connect.garmin.com/app/settings/personalApiToken).
   Create a key and choose how long it lasts (30, 90 or 180 days, or one year). Garmin
   shows the key **only once**, so paste it straight into Settings → Connections → Garmin
   and save. **Sync now** on that card checks it.

There is no access token to set up. The server exchanges the key for a bearer token
itself (tokens last 24 hours and Garmin has no refresh tokens), keeps the token in
memory only, and gets a new one when it is close to expiring.

**Syncing.** The server syncs when it starts and then every hour, and the **Sync now**
button on Workouts syncs on demand. The first sync imports the last 12 months; later
syncs fetch only from the newest stored day onward. Each key syncs only its own account;
people without a key are skipped. A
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
key, paste it in Settings → Connections → Garmin, and the next sync uses it.
The key is used only on the server; it is never logged or sent to the browser.

**Speed.** Runs, rides and swims show their speed: min/km for a run, km/h for a ride,
min/100 m for a swim. It's worked out from the distance and duration, so nothing new is stored.
On **Log workout**, fill in any two of distance, duration and speed, and the third is worked
out as you type. A distance you've entered is kept: changing the time moves the speed, and
changing the speed moves the time. Walks, hikes, rows and skis have no speed. Rules in
`public/sections/workouts/pace.js`.

### Recipe website (Cooking)

Cooking reads and edits the grocery list on your recipe website (Nate's Kitchen) and
lists its recipes for the recipe board. The site's list is the only copy: the hub stores
no grocery items, only your category corrections and the recipe board.

1. On the recipe website, create an API key for your account with **read and write**
   access to the grocery list (scope `grocery:write`). The site shows the key once.
2. In Settings → Connections → Recipe site, paste the site's address (e.g.
   `https://your-site.onrender.com`) and the key, and save.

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
- **Rift breeding** (migration `025_dragonvale_rift.sql`, rules in `core/dragonvale-rift.js`):
  a card for each of the 37 rift-only dragons with its exact parents and traits (or the elements
  and traits it needs), the alignment and the cave. Each card is **Ready** (which of your rift
  dragons to use), **Missing 1** (the missing parent and its trait, up to 3 dragons that could be
  it, owned ones first, each linked to its page and pathway), **Missing 2**, or **Unknown** when
  the wiki doesn't say. A trait belongs to the dragon: a suggestion never has a trait the dragon
  can't have, a dragon with the wrong trait doesn't count (listed as "Don't count"), and
  converting traits is never suggested. Order: favorites, Ready, Missing 1, the rest; ones you
  have are collapsed under "Already have". Filters (All / Ready / Missing 1 / Favorites,
  alignment, Hide owned) are remembered. **Got it** adds one to your Rift with the dragon's trait
  (every rift-only dragon has one fixed trait, so it doesn't ask) and marks it owned, with Undo.
  Back from a dragon returns to the same scroll position.
- **My rift dragons** (`/dragonvale/rift/mine`): the dragons you keep in the Rift, each with a
  trait (or none) and a count; the same dragon can be listed once per trait. A name the app
  doesn't know is looked up on the wiki's dragon list when you add it and imported; with no
  wiki page it's "Unable to save". Removing one never un-owns the dragon.
- **Breeding odds** (migration `026_dragonvale_odds.sql`, rules in `core/dragonvale-odds.js`):
  the import also reads the wiki's `Data:BreedingOdds.json` (each dragon's own chance by how many
  you own, and cloning chances per cave) and each dragon's breeding time. What a pair can hatch
  follows the wiki's Breeding Sandbox rules (pool of both parents' elements, hint rules,
  availability, cave, the parent rule). The chance is the wiki's rule: a dragon's own odds, the same
  from any pair that works (cloning odds when a parent is a copy of it). So pairs are ranked by
  chance, then fewer extra elements in the pool, fewer other rare results, parents you own (then
  can buy), the right traits, and less breeding time. Dragon pages, Rift cards, the Breeding list
  and Pathways show "≈x%"; tap it for everything that pair can hatch. Every number is an estimate:
  parent level and the Epic Breeding Island aren't counted (the wiki gives no numbers), and
  primaries and hybrids have no odds. Odds names the wiki has no dragon for are reported
  (`oddsWithoutDragon`), never guessed. Results are cached per user until the import, owned
  dragons, rift dragons, favorites, event or date change. `GET /api/dragonvale/outcomes?a=&b=`.
- **Favorites:** the star on every tile, the breeding list, Available now, Rift cards and a
  dragon's page pins it to the top of its list; each list has a Favorites filter.
- **Pathways:** the tree of what to breed, down to dragons you own or can buy for DragonCash
  (the 10 primaries), and **Add whole path**.
- **Available now:** dragons you don't own that can be bred now, 50 at a time.
- **Checklist sheet** (Event & settings, migration `023_dragonvale_sheet.sql`): ticks column A
  ("1") of your DragonVale Event Checklist Google Sheet (link saved in Settings → Connections → DragonVale checklist sheet, shared
  with the service account as Editor) for each dragon you own and unticks it for the rest, on every tab
  and row the dragon appears. Nothing else is written: not columns B–D, names, formulas or colours.
  Dragons are read in blocks (a `1 | 2 | 3 | 4 | Name` header row, then rows with a plain
  checkbox in A and a name in E, until the next row with text in A); Rift Grid is skipped. Names
  match by exact name, the reviewed `"sheet"` names in `data/dragonvale-name-fixes.json`, the
  import's name fixes, case and spacing, then a wiki alias only one dragon has; `"sheetIgnore"`
  lists items with checkboxes (habitats, buildings). Anything else is reported, never guessed.
  The first sync is a preview ("Will check N, uncheck M, unmatched K") and writes only after
  **Apply**; after that, changes to owned dragons sync about 5 seconds after the last one, in one
  `values.batchUpdate` of only the cells that change. **Import from sheet** previews dragons
  ticked in column A that you don't own and marks them owned (it never un-owns). Rules in
  `core/dragonvale-checklist.js`.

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

### Work: networking contacts

More → **Work** (above Settings) → **Networking**. Contacts are kept in step with the
"Networking contacts" tab of your Google Sheet (migration `018_work_contacts.sql`).

1. The server needs `GOOGLE_SERVICE_ACCOUNT_JSON_BASE64` (the service account's JSON key,
   base64-encoded: `base64 -i key.json | tr -d '\n'`); it stays on the server and is never
   logged. Each person shares their own sheet with the service account's email (shown in
   Settings → Connections) as **Editor**, then pastes the sheet's link in Connections → Work
   Google Sheet. "Tab names (optional)" there changes the tab names if you rename them.
2. Open Work → **Google Sheet** → **Set up the sheet**. It shows what it will do first, then
   adds **Next follow-up**, **Tags** and **App ID** columns at the right, changes the Stage
   dropdown to Prospects / To reach out / In conversation / Done, and brings in every row.
   The old stages map like this (the old value is kept as a tag where it would be lost):
   Research first and Other lead → Prospects; LinkedIn Random Message → the bottom of
   Prospects; To contact → To reach out; Intro email sent → To reach out ("waiting for
   reply"); Talked to → In conversation while a next step is open, otherwise Done.

How the sync works:
- Columns are found by their header text, so they can be moved. Rows are matched by App ID
  (a random ID), so sorting or inserting rows in the sheet is fine.
- Changes in the app are saved, then written to the sheet in the background. The sheet is
  read when you open Networking (if the last sync is over 2 minutes old) and on **Sync now**.
  If a cell changed in the sheet since the last sync, the sheet wins.
- Rows are never deleted. A contact added in the app goes into the first empty row after the
  last contact (a row is added at the end if the tab is full). A contact whose row is gone
  stays in the app, marked "Not in the sheet anymore".
- "Organization / role" is written "Role, Company", and the company also goes in "Linked
  company". "LinkedIn / contact" holds the LinkedIn link and email, one per line.
- The interaction log lives in the app and is copied into "What we talked about", newest
  first (`2026-12-19 · Coffee chat · note`). Text typed into that cell by hand is kept as
  a "From the sheet" entry. Adding an entry updates "Date contacted".

In the app: the stages are a switch with counts on a phone and a four-column board from
900px wide. One tap moves a contact to the next stage (**Move** for any stage, with Undo);
drag by the handle to reorder, or to another column on the board. Search covers names,
companies, roles, notes, tags and the log; filter by company and tag. A contact's page has
the stage, next follow-up (with In 3 days / 1 week / 2 weeks), next step, the log and the
details. Follow-ups due today or overdue show on Home under **Follow-ups**, overdue in red.

### Work: job applications

More → **Work** → **Applications** (migration `019_work_applications.sql`).

- **Add**: paste a posting link or the job description. The page's own job data (JobPosting
  markup) fills what it can, and Claude (`ANTHROPIC_API_KEY`) reads the text for the rest:
  company, role, location, work mode, salary if listed and the closing date. Fields Claude
  filled are marked in amber. Nothing is saved until you press **Save application**. Only
  public web pages are fetched (no private or local addresses, 3 redirects, 2 MB); sites that
  need a sign-in (LinkedIn, Workday) can't be read, so paste the description instead.
- **Statuses**: Saved, Applied, Online assessment, Interview, Offer, Rejected, No response.
  **Pipeline** shows status chips with counts on a phone and a board from 900px wide;
  **Recent** lists everything by latest activity. One tap moves to the next status
  (**Status** for any status), with Undo. Search and filter by company.
- An application has dates (applications close, interview, online assessment, other, with an
  optional time), linked contacts from Networking (referred me, recruiter, interviewer,
  other), notes and a history of every status change, the job description and details.
  Linked applications also show on the contact's page.
- **Home** shows application dates in the next 2 weeks under **Job applications**, red within
  2 days; tick one to mark it done. Rejected applications are left out.
- **No response**: Applied and Online assessment applications with no update for 30 days
  become No response (checked when the list or Home loads, in your time zone), unless a date
  is still ahead. Change the days, or turn it off, in Work → **Settings**.
- **The sheet**: applications sync both ways with the **Applications** tab (renamable under Tab names in Connections;
  created with bold frozen headings, column widths and Status / Work mode dropdowns if it's missing).
  - A row you type there with a Company and Role becomes an application and gets an App ID. Its
    history starts on its Date applied, so No response counts from then.
  - A cell changed in the sheet since the last sync wins; otherwise the app's value is written. A
    value the app can't use (a Status that isn't in the list, a date like "soon") is put back and
    listed under "rows in the sheet need a look" on Applications.
  - Next date, Contacts and Last activity are filled in by the app. Text typed there is moved into
    Notes; names in Contacts that match a Networking contact are linked instead.
  - Rows are never deleted. An application deleted in the app keeps its row as "Deleted in app". A
    row deleted in the sheet leaves the application in the app, marked "Not in the sheet", until
    **Put back in the sheet**.
  - The tab is read when Applications opens (if the last read is over 2 minutes old), every 10
    minutes on the server, and on **Sync now**; changes in the app are written within seconds.

### Work: accounts

More → **Work** → **Accounts** (migration `020_work_accounts.sql`) keeps the logins you make
to apply: site, link, username or email, password, notes and the application it was for
(**Save login** on an application fills those in).

- The password is encrypted with `TOKEN_ENCRYPTION_KEY` (the same key as the Google tokens).
  Lists never include it: **Show** (for 30 seconds) and **Copy** ask the server for that one
  password. After a copy, the clipboard is cleared 30 seconds later if it still holds it.
  **Generate** fills in a strong 20-character password. Editing keeps the saved password
  unless you type a new one or tick **Remove the saved password**.
- If `TOKEN_ENCRYPTION_KEY` changes, saved passwords can no longer be read, so keep it fixed.
  Without the key, sites and usernames still save but passwords can't.
- The sheet gets an **Accounts** tab (renamable in Connections): Site, Username / email, Link,
  Application, Notes, Password ("In the app" or "No password saved", never the password) and
  App ID. It's a one-way copy from the app (edits typed there are replaced), and rows are never deleted.

### Work: notes

More → **Work** → **Notes** (migration `024_work_notes.sql`) is in the app only: nothing here
goes to the Google Sheet.
- **Main note:** one large note for question ideas and ways to talk to people.
- **People:** one note per person, named after them. Names are compared ignoring capitals,
  accents and spaces. A note links to a contact by itself when its name is that contact's full
  name, or a first name that only one contact has. When two or more contacts fit, nothing is
  linked and the note asks which one. When none fit, it links later if you add (or rename, here
  or in the sheet) a contact with that name. You can link by hand or **Unlink**; an unlinked note
  never links again by itself. A contact has at most one note, shown in **Work notes** on their
  page. The contact's own Notes field (synced with the sheet) is separate and unchanged.
- Notes save about a second after you stop typing, and when you leave the page.
- Rules in `core/work-notes.js`, routes in `sections/work/notes-routes.js`.

### Work: tailored resume

More → **Work** → **Make resume**, or **Tailor resume** on an application (migration
`021_work_resumes.sql`). Paste a job description (an application's fills in), press
**Pick what fits**, check and edit, then **Make PDF**.

- **Only facts from your portfolio.** Claude only picks items and bullets by their IDs and may
  reword bullets. Names, employers, titles, dates, school, GPA and links are filled in by the
  server from the portfolio. A reworded bullet must point to a real bullet of that item;
  one that adds a number the source doesn't have is put back to your wording; a tech term
  that isn't in that item's own data is flagged in amber ("Check: Kubernetes"). Skills must be
  spelled as in your skills list. Claude doesn't get your email, phone or links.
- **The editor**: tick sections, items, bullets, courses and skills on or off; drag the
  handles (or use the arrow keys on them) to reorder; tap the pencil to edit a bullet (the
  portfolio text is shown underneath, and your edits are marked "Edited by you"). Every
  change is saved and checked on the server, which returns the printed preview and whether
  it fits on one page; when it doesn't, it lists the least relevant bullets to turn off.
- **The PDF**: made on the server with pdfkit. US Letter, one column, Helvetica, real
  text with no tables or images, so applicant tracking systems can read it. It's never more than one page (the server
  tightens spacing down to 10 pt first). It's stored with the resume, with the exact
  portfolio data used, so **Download** later gives the same file. The file is named
  `Name - Company - Role.pdf`.
- Without Claude (`ANTHROPIC_API_KEY`), or if Claude fails, everything is included for you
  to trim.

**The portfolio API** (for the portfolio site; its address and key are saved in Settings →
Connections → Portfolio site): `GET {address}/api/resume` with `Authorization: Bearer {key}`; reply `401` without a valid key, and keep the
endpoint private. It returns JSON in the shape of `data/portfolio-sample.json`:
`version` (1), `updatedAt`, `profile` {name, headline, email, phone, location, links
[{label, url}]}, `education` [{id, school, degree, field, location, start, end,
endIsExpected, gpa, courses [], highlights [{id, text}]}], `experience` [{id, organization,
title, location, type (job | internship | volunteer | club | research), start, end, skills [],
bullets [{id, text, skills []}]}], `projects` [{id, name, role, url, repoUrl, start, end,
summary, skills [], bullets [...]}], `skills` [{name, category}], `awards` and
`certifications` [{id, name, issuer, date, description | url}]. Rules: every `id` is a
stable, unique slug (saved resumes refer to it); dates are `YYYY-MM` and `end: null` means
Present; lists may be empty and optional fields `null`; every skill named in an item or
bullet is also in the top-level `skills`; bullet text is the full true statement with real
numbers. The hub fetches it fresh for each new resume (10 s timeout, 1 MB cap, no
redirects) and lists every field that doesn't match instead of guessing. Until a
portfolio is connected it reads `data/portfolio-sample.json` (made-up content).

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

Future migrations are applied by the start command (`npm run migrate && npm start`) on
every deploy, before the server starts; a failed migration stops the deploy, and the
old version keeps running. `npm start` alone (locally) never migrates.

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
