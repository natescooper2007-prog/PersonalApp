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
- `npm run icons`: regenerate the PNG and SVG icons in `public/icons/`.

## Architecture

**Sections are modules.** `core/sections.js` is the single list of sections (order = nav order). A section is:
- `sections/<id>/index.js`: `{ id, title, icon, placement: "tab"|"more", createRouter? }`
- `sections/<id>/routes.js`: `createRouter({ database })` returns an Express router, mounted at `/api/<id>` behind login
- `public/sections/<id>/view.js`: `export async function render(root, ctx)`, which may return a cleanup function. `ctx` is `{ api, session, navigate, moreSections }`.
- its own numbered migration in `migrations/`

The bottom nav has 4 `tab` sections plus a built-in More tab (`public/js/more-view.js`) that lists the `more` sections. The registry reaches the browser as the generated module `/js/section-registry.js`. Ideas has no router of its own: its rows live in Home's `todos` table (`list = 'ideas'`), so ideas can move to the "get done" list.

**Request flow (server.js):** security headers, then public routes (`/healthz`, `/sw.js`, `/js/section-registry.js`, static `public/`), then `auth.loadUser` (deliberately after static, so assets never query the DB), then `/api/auth/*` and `/login`, then everything under `/api` (`requireUser`, plus `req.today()`), then section routers. Page paths (`/`, `/more`, `/<id>`) all serve the same `public/index.html` shell; `public/js/app.js` routes on the client with the History API.

**Auth (core/auth.js):** adapted from the recipe site. bcrypt over a domain-separated SHA-256 prehash, a random session token whose SHA-256 is stored in `sessions`, and an HMAC-signed `hub_session` cookie (HttpOnly, SameSite=Lax, Secure in production). Login is rate-limited in memory per IP. `createApp({ store, sessionSecret, secureCookies, now })` takes these as arguments so tests can inject them.

**PWA:** `public/manifest.webmanifest` and `public/sw.js`. The server replaces `const BUILD_ID = "__BUILD_ID__";` in sw.js with a hash of `public/`, so caches refresh after any front-end change. The SW never caches `/api/*`; navigations are network-first and fall back to `/offline.html`. Add any new always-needed static file to `PRECACHE` in sw.js.

## Rules that span the codebase

- **Time zone:** every "today", day boundary, midnight reset, "next 14 days" and so on is computed on the server in `users.time_zone`, using `core/time.js` (`today`, `localDate`, `startOfLocalDay`, `addDays`) or `req.today()` in API routes. Never use the browser's clock or the server's local zone for calendar logic. Views get today's date from `session.today.date` (`/api/session`, which the shell refreshes when the app returns to the foreground).
- **Multi-user ready:** every personal table has `user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE`, and every query filters by `req.user.id`. The only exception is the shared DragonVale wiki reference tables (`dv_dragons`, `dv_sections`, `dv_breeding_hints`, `dv_events`…), which have no `user_id`.
- **Secrets** live in environment variables only (see `.env.example`); nothing secret goes to the browser. OAuth tokens are stored encrypted with `core/token-crypto.js` (`TOKEN_ENCRYPTION_KEY`).
- **CSP** is strict (`script-src 'self'`, `style-src 'self'`): no inline scripts, `<style>` blocks or `style="…"` attributes in HTML. Build DOM with `el()` from `public/js/ui.js` and put styles in CSS files.
- Migrations are append-only: add a new numbered file and never edit an applied one.

## Planned schema (agreed in step 1; each step creates its own tables)

- Home: `daily_items` (with `linked_workout`, e.g. 'stretch'), `daily_checks` (item, local_date). Resets happen because checks are keyed by local date, so no reset job is needed. `todos` (`list` = get_done | ideas).
- School: `courses`, `course_aliases`, `deadlines` (type, due_at, weight, source, status pending|approved|done, user_edited), `deadline_sources` (source + external_id for merging and de-duplication; syncs never overwrite manual, syllabus or user-edited rows), `email_messages`, `syllabus_uploads`. Calendar events are fetched live, not stored.
- Workouts: `workout_logs` (unique user + date + kind), `strava_activities`.
- Cooking: `grocery_items`, `grocery_category_overrides`, `recipe_cards` (column, position).
- Triathlon: `checklists`, `checklist_items` (group_name for race-day subsections).
- DragonVale: shared `dv_*` wiki tables plus personal `dv_user_state`, `dv_owned`, `dv_breeding_list`.
- Core (later): `oauth_connections` (provider, encrypted tokens).
