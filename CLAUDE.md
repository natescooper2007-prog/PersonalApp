# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A single-user personal hub (installable PWA) built step by step from SPEC.md, the source of truth for features. Each step starts by proposing schema and file changes and waiting for the user's OK before writing code. The stack deliberately mirrors the user's recipe site, Nate's Kitchen (`~/Desktop/Cooking Recipe Website`): Express 4 serving plain HTML/CSS/JS with **no build step and no frontend framework**, `pg` against Neon Postgres, deployed on Render. Don't add bundlers, TypeScript or a UI framework.

## Commands

- `npm start`: run the server (PORT, default 3000). Needs `DATABASE_URL`.
- `npm test`: all tests (`node --test test/`). Tests use an in-memory store, so no database is needed.
- One file: `node --test test/app.test.js`. One test: `node --test --test-name-pattern="rate limited" test/`.
- `npm run migrate`: apply `migrations/*.sql` in order (tracked in `schema_migrations`). Not run on startup.
- `npm run user:create -- <username> [--time-zone Area/City] [--reset-password]`: there is no signup page.
- `npm run dv:import`: import or refresh the shared DragonVale facts from the wiki (same as Refresh from wiki).
- `npm run icons`: regenerate the PNG and SVG icons in `public/icons/`.

## Architecture

**Sections are modules.** `core/sections.js` is the single list of sections (order = nav order). A section is:
- `sections/<id>/index.js`: `{ id, title, icon, placement: "tab"|"more", createRouter? }`
- `sections/<id>/routes.js`: `createRouter({ database })` returns an Express router, mounted at `/api/<id>` behind login
- `public/sections/<id>/view.js`: `export async function render(root, ctx)`, which may return a cleanup function. `ctx` is `{ api, session, navigate, moreSections }`.
- its own numbered migration in `migrations/`

The bottom nav has 4 `tab` sections plus a built-in More tab (`public/js/more-view.js`) that lists the `more` sections. The registry reaches the browser as the generated module `/js/section-registry.js`. Ideas has no router of its own: its rows live in Home's `todos` table (`list = 'ideas'`), so ideas can move to the "get done" list.

**Request flow (server.js):** security headers, then public routes (`/healthz`, `/sw.js`, `/js/section-registry.js`, static `public/`), then the secret-protected Gmail intake endpoint, then `auth.loadUser` (deliberately after static, so assets never query the DB), then `/api/auth/*` and `/login`, then everything under `/api` (`requireUser`, plus `req.today()`), then section routers. Page paths (`/`, `/more`, `/<id>`) all serve the same `public/index.html` shell; `public/js/app.js` routes on the client with the History API.

**Auth (core/auth.js):** adapted from the recipe site. bcrypt over a domain-separated SHA-256 prehash, a random session token whose SHA-256 is stored in `sessions`, and an HMAC-signed `hub_session` cookie (HttpOnly, SameSite=Lax, Secure in production). Login is rate-limited in memory per IP. `createApp({ store, sessionSecret, secureCookies, now })` takes these as arguments so tests can inject them.

**PWA:** `public/manifest.webmanifest` and `public/sw.js`. The server replaces `const BUILD_ID = "__BUILD_ID__";` in sw.js with a hash of `public/`, so caches refresh after any front-end change. The SW never caches `/api/*`; navigations are network-first and fall back to `/offline.html`. Add any new always-needed static file to `PRECACHE` in sw.js.

## Rules that span the codebase

- **Time zone:** every "today", day boundary, midnight reset, "next 14 days" and so on is computed on the server in `users.time_zone`, using `core/time.js` (`today`, `localDate`, `startOfLocalDay`, `addDays`) or `req.today()` in API routes. Never use the browser's clock or the server's local zone for calendar logic. Views get today's date from `session.today.date` (`/api/session`, which the shell refreshes when the app returns to the foreground). One deliberate exception: `garmin_activities.local_date` is the date of Garmin's `startTimeLocal` (where the activity happened), so travel workouts count on the day they were done; `start_time` (UTC) is kept for sorting and exact times.
- **Multi-user ready:** every personal table has `user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE`, and every query filters by `req.user.id`. The only exception is the shared DragonVale wiki reference tables (`dv_dragons`, `dv_sections`, `dv_breeding_hints`, `dv_events`…), which have no `user_id`.
- **Secrets** live in environment variables only (see `.env.example`); nothing secret goes to the browser. OAuth tokens are stored encrypted with `core/token-crypto.js` (`TOKEN_ENCRYPTION_KEY`).
- **CSP** is strict (`script-src 'self'`, `style-src 'self'`): no inline scripts, `<style>` blocks or `style="…"` attributes in HTML. Build DOM with `el()` from `public/js/ui.js` and put styles in CSS files.
- Migrations are append-only: add a new numbered file and never edit an applied one.

## Planned schema (agreed in step 1; each step creates its own tables)

- Home: `daily_items` (with `linked_workout`, e.g. 'stretch'), `daily_checks` (item, local_date). Resets happen because checks are keyed by local date, so no reset job is needed. `todos` (`list` = get_done | ideas). `reminders` (migration 014: remind_on DATE, optional remind_time, repeat none|daily|weekly|monthly|yearly, repeat_anchor, done_at; date maths in `core/reminders.js`, ticking a repeat moves it to its next date after today).
- School: `courses` (status active|archived|trashed, name_edited, needs_review, auto_archive; migration 010), `course_aliases`, `course_tombstones` (codes and names of courses deleted forever), `course_cleanup_plans` (previewed "Clean up courses" actions), `deadlines` (type, due_at, weight, source, status pending|approved|done, user_edited), `deadline_sources` (source + external_id for merging and de-duplication; syncs never overwrite manual, syllabus or user-edited rows), `email_messages` (Gmail IDs, headers, and review candidates only; never retain raw email bodies), `syllabus_uploads` (user-scoped review candidates only; never retain the PDF or extracted text). Calendar events are fetched live, not stored. Every course from a sync, syllabus or email goes through `core/courses.js` (match by code against courses and aliases of any status; tombstones skipped); new sync names get one batched Claude review (`core/course-review.js`, names only). Never insert into `courses` directly.
- Workouts: `workout_logs` (unique user + date + kind), `garmin_activities` (unique user + Garmin activity ID) and `garmin_sync_state` (migration 008 replaced the Strava tables). Garmin comes from the Personal API with `GARMIN_API_KEY` (`core/garmin.js`, `core/garmin-sync.js`): synced on startup, hourly and via Sync now, tied to the only user like the Brightspace feed.
- Cooking (migration 011): no grocery table: the recipe site's list (`core/recipe-site.js`, Bearer `RECIPE_SITE_API_KEY` with grocery:write) is the only copy. `grocery_category_overrides` (name_key from `core/grocery-sort.js`; source user|claude, a Claude guess never replaces a user correction) and `recipe_cards` (board_column want|have|site, position). Sorting rules live in `core/grocery-sort.js` (pizza rule, keyword map, dairy order); unknown names go to `core/grocery-categorize.js` (names only). Checked items are deleted from the site after local midnight (`core/grocery-clear.js`: on list load and hourly; uses the site's updatedAt). `reminder_items` (migration 012, "Sometimes need"; hub only; position NULL on all rows = A to Z; migration 017 added `list` sometimes|costco, unique per user + list + name_key; both lists share `keptList()` in the cooking routes and `createSometimes({list})` in the view, with the Costco list below Sometimes need).
- Triathlon (migration 013): `checklists` (kind swim|run|bike|race, one each per user, filled from `core/triathlon-defaults.js` on first load), `checklist_groups` (named, ordered sections of any list), `checklist_items` (group_id NULL = no group; checked stays until Reset). Reset only unchecks; items are removed only when deleted. Drag reordering for any list uses `public/js/drag-list.js` (shared with Cooking); its `targetLists` option lets Triathlon drop an item into another group (`POST /api/triathlon/items/:id/move {groupId, index}`).
- DragonVale (migration 016): shared facts `dv_dragons`, `dv_sections`, `dv_section_dragons`, `dv_breeding_hints`, `dv_limited`, `dv_events`, `dv_event_dragons`, `dv_import_runs` (no user_id; imported by `core/dragonvale-import.js` from the wiki via `core/dragonvale-wiki.js`, which uses the MediaWiki API because `?action=raw` is Cloudflare-blocked; facts only, no descriptions or images; dragons are upserted by name and marked `in_wiki = false`, never deleted). Sections are checked against `data/dragonarium-sections.csv`; mismatched names are reported, and the only mapping is `data/dragonvale-name-fixes.json`; reviewed extra memberships the wiki lacks are in `data/dragonarium-section-fixes.json` (applied at import, reported). Personal: `dv_user_state` (wiki event, typed event, or none), `dv_owned`, `dv_breeding_list` (kind event only for limited dragons while an event is set; got_it rows move to `dv_owned` on leaving the Breeding page, `was_owned` drives Undo). Rules live in `core/dragonvale-breeding.js` (availability, combos and suggested pairs, `childrenOf` for the Breeding page's "By parents" mode, pathways where "can buy" = DragonCash primaries, rift groups). Sections keep the wiki's order, but the dragons inside a section (and Prev / Next) are shown A to Z (`byName` in the routes). The section has sub-pages; views can call `ctx.setBack(path, label)`.
- Core: `oauth_connections` (provider, encrypted tokens; introduced with Google Calendar).
