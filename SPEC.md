# Personal hub app: build spec

Dec 17, 2026 · @nart

## Overview

A personal-improvement website and installable phone app (PWA) that pulls my day together: daily habits, to-dos, school deadlines, workouts, cooking, triathlon prep and DragonVale breeding. Hand this whole spec to Claude, and build one module at a time.

**Tech**

- Deploy on Render, Postgres on Neon, same setup, language and framework as my recipe website. All secrets (Claude API, Google, Garmin, recipe-site key, feed URL) in environment variables, never in frontend code.
- Installable PWA, mobile-first, bottom navigation between sections.
- Single user (me) with a simple login for now. Put a `user_id` on every table so I can invite selected people later.
- Modular: each section gets its own routes, tables and UI, so new sections can be added without restructuring.

**Build order**

1. Foundation: login, layout, navigation, PWA install.
2. Home screen + general to-do lists.
3. School: manual entry, then Brightspace feed sync, then syllabus upload, then Google Calendar, then email.
4. Workout quick-log, then Garmin.
5. Cooking: grocery list sorting and recipe board, then the recipe-site connection.
6. Triathlon lists.
7. DragonVale: dragon database import first, then owned dragons, then the breeding list, events, rift days and pathways.

Start each step by proposing the schema and file structure, and wait for my OK before writing code.

## Home screen

The home screen has three checklists, top to bottom.

**1. Every day**

- Things I want to do daily, starting with **Stretch**. I can add, remove and reorder items.
- Resets every morning (at midnight, my time zone).
- Logging a stretch day in the Workout section also ticks Stretch here.

**2. Things I want to get done**

- One-off to-dos I add myself. They stay until I check them off.

**3. School: next 2 weeks**

- Every school deadline due within the next 14 days, as a checklist, sorted by due date.
- **Due within 2 days and not checked:** turns red and moves to the top.
- **Checked off:** grayed out and moved to the bottom, but stays visible until its deadline passes.
- **Deadline passed:** disappears from the home screen (still kept in the School section’s history).
- Each item shows the course nickname, type (midterm, lab, assignment, other) and due date and time.

## Ideas list and School

**Ideas list (not on the home screen)**

- A separate list of general things I want to do someday, with no deadline. I can move an item to the home screen’s “get done” list.

**School: sources**

Every school deadline lands in one list, from five sources:

1. **Brightspace (myCourses) calendar feed.** My private iCal URL in an env var. A scheduled job re-fetches it every hour and adds, updates or removes the deadlines it brought in.
2. **Google Calendar.** Read-only, through Google OAuth with the Calendar read-only scope (same Google Cloud project and OAuth client as Gmail; a plain API key can only read public calendars). Use it to find my classes, and show my other events, like trains and work meetings, in a schedule view. Deadlines don’t come from here.
3. **Email.** My McGill Outlook forwards myCourses emails to a Gmail account. A Google Apps Script (or the Gmail API with `gmail.readonly`) sends new labeled emails to a secret-protected backend route. The Claude API checks each email for new or changed due dates. What it finds goes to a **pending** queue that I approve.
4. **Syllabus upload.** I drop in a PDF, the backend extracts the text, and the Claude API returns the deadlines as JSON (course, title, type, due date and time, weight). I review and edit before saving. Vague dates like “week 7” are flagged for me to fix.
5. **Manual entry.** A form with:
   - a **class** dropdown listing the courses I’m enrolled in this semester (built from the class events in my Google Calendar plus the Brightspace feed’s course names, mapped to my nicknames, editable in settings),
   - a **type** dropdown: midterm, lab, assignment, other. Picking “other” shows a text box for what it is,
   - title, due date and time, weight, notes.

**School: data**

- Deadlines table: course, title, type, due datetime, weight, source (feed, calendar, email, syllabus, manual), status (pending, approved, done), notes, external id for de-duplication.
- The same assignment from two sources is merged, not shown twice. Feed dates are the most trustworthy.
- Syncs never overwrite manual or syllabus entries, or anything I’ve edited.
- Course nicknames (e.g. “calc” = MATH 262) work anywhere I type a course.

**School: screens**

- All upcoming deadlines grouped as this week, next week, later, color-coded by course, with checkboxes.
- Filter by course. Tap an item to see its details and where it came from.
- A pending-approval screen for anything found in emails, and a schedule view of my Google Calendar events for today and this week.

## Workouts

**Quick log**

- Five big buttons: **Legs, Chest, Back, Shoulders, Stretch**. One tap logs that day’s session with today’s date.
- Tap again the same day to undo. Optional note on each entry.
- A simple history: calendar or list of past sessions, plus how many days since I last did each.
- Logging Stretch ticks Stretch on the home screen’s daily list.

**Garmin Connect** (replaced Strava, which needs a paid subscription)

- Garmin Connect Personal API with my own API key (`GARMIN_API_KEY`); the server exchanges it for 24-hour tokens itself.
- Import all my activities (runs, rides, swims, strength, yoga and so on) into the workout history: sport, name, start time, duration, distance and elevation.
- Sync on startup, hourly, and with a Sync now button, fetching only activities newer than the last one stored.
- A Garmin strength or yoga/stretch activity shows next to that day's quick-log entry, without counting the day twice.
- If Garmin rejects the key, Settings says "Garmin key invalid or expired".

## Cooking

**Connection to my recipe website (Nate’s Kitchen)**

- First add API keys to the recipe website: a “generate key” page behind my login, keys stored hashed, checked from an `Authorization: Bearer` header. The key only reaches my own account’s data.
- This app stores that key in an env var and calls the website’s API to fetch my grocery list (and my recipes, for the board below).

**Grocery list**

- One list = items from the website + items I add manually in the app. Merge duplicates (“2 onions” + “onion”).
- Shown as an editable note that **sorts itself automatically** into this order:

1. Rotisserie chicken (cooked chicken counts as a rotisserie chicken)
2. Produce
3. Cereal and bakery (bread, wraps)
4. Pasta
5. Meat
6. Canned goods
7. Snacks and drinks
8. Dry goods: pantry stockers and spices
9. Frozen (everything except pizza)
10. Dairy, in this order: sour cream, butter, any other dairy, yogurt, cheese, milk
11. Frozen pizza (always last)

- Any item called “pizza” counts as frozen pizza.
- Categorize with a keyword map first and the Claude API for anything unknown. When I move an item to another category, remember it for next time.

**Recipe idea board**

- Three columns: **Want to make**, **Have the stuff to make**, **Want to add to my website**.
- Drag and drop recipe cards between columns, on phone and desktop. Order within a column is saved.
- Add a card by title, link or note, or pick an existing recipe from the website.

## Triathlon

Four checklists, each pre-filled with the defaults below. I can edit them, and a “reset” button unchecks everything before the next use.

**Swim (every session)**

- [ ] Swimsuit or jammer
- [ ] Goggles (plus a spare pair)
- [ ] Swim cap
- [ ] Towel
- [ ] Flip-flops
- [ ] Lock for the locker
- [ ] Water bottle
- [ ] Pull buoy, kickboard, paddles, fins (if the workout needs them)
- [ ] Change of clothes/ underwear

**Run (every session)**

- [ ] Running shoes
- [ ] Socks
- [ ] Shorts or tights, shirt, weather layer
- [ ] Watch (charged)
- [ ] Phone and headphones
- [ ] Water or hydration
- [ ] Gel for runs over an hour
- [ ] Hat or sunglasses, sunscreen
- [ ] Lights or reflective gear if it’s dark

**Bike (every session)**

- [ ] Helmet
- [ ] Bike shoes
- [ ] Kit (jersey, bib or shorts)
- [ ] Two full water bottles
- [ ] Snacks or gels
- [ ] Spare tube, tire levers, CO2 or pump, multitool
- [ ] Bike computer and watch (charged)
- [ ] Sunglasses, sunscreen
- [ ] Phone, ID, card
- [ ] Tires pumped and chain lubed

**Race-day packing list**

Before the race

- [ ] Race registration confirmation and photo ID
- [ ] Race packet: bib, timing chip, bike and helmet stickers, swim cap
- [ ] Race belt
- [ ] Pre-race breakfast and water
- [ ] Directions, parking, wave start time
- [ ] Transition bag
- [ ] Small transition towel
- [ ] Bucket or something to sit on (if allowed)

Swim

- [ ] Wetsuit (and lube or anti-chafe)
- [ ] Goggles plus a spare pair, tinted and clear
- [ ] Race swim cap plus my own cap underneath
- [ ] Tri suit
- [ ] Earplugs (if used)

Bike

- [ ] Bike, tuned, tires pumped to race pressure
- [ ] Helmet
- [ ] Bike shoes (rubber bands to clip them in, if needed)
- [ ] Sunglasses
- [ ] Two water bottles plus nutrition
- [ ] Spare tube, tire levers, CO2, multitool
- [ ] Bike computer or watch (charged)
- [ ] Floor pump

Run

- [ ] Running shoes with elastic laces
- [ ] Socks (if worn)
- [ ] Hat or visor
- [ ] Gels

After

- [ ] Dry clothes and warm layer
- [ ] Sandals
- [ ] Recovery snack and drink
- [ ] Plastic bag for wet gear

Always

- [ ] Sunscreen and anti-chafe
- [ ] Phone, keys, wallet
- [ ] Any medication I need
- [ ] Watch and charger the night before

## DragonVale

A personal tracker for the dragons I own and the ones I’m breeding.

**Dragon database**

- Import every dragon once from the DragonVale wiki’s data files: `Data:Dragonarium.json` (sections and order), `Data:Dragons.json` (elements, rarity, limited or permanent), `Data:BreedingHints.json` (parent pairs, required traits, rift alignment, required cave) and `Data:Limited.json` (availability). Fetch each with `?action=raw`.
- Store only facts: names, sections, elements, rarity, availability and breeding requirements. Link each dragon to its wiki page for pictures and details instead of copying them.
- A “refresh from wiki” button re-imports when new dragons come out.
- My Dragonarium sheet (dragon, section, category) can seed the sections if the import isn’t ready yet.

**Current event setting**

- Pick the current event from a list imported from the wiki (or type a name if it’s missing), or “no event”. It stays until I change it.
- Setting an event marks its dragons as available everywhere in the app, and any breeding combo I add is filed under that event.

**My dragons (Dragonarium view)**

- Every section in the same order as the in-game Dragonarium, sections alphabetical, dragons repeated in every section they belong to.
- Tap a dragon to mark it owned, so I can go through and enter everything I have.
- Dragons unavailable right now are grayed out. Limited dragons whose availability I can’t confirm get an “availability unsure” tag.
- Tap any dragon to see its breeding combinations.

**Breeding list**

- Add a dragon I want, and only then look up its breeding requirements. I can also type in both parent dragons myself.
- Each combo is tagged **event** (the current event) or **permanent**.
- With an event set: event combos at the top, permanent combos below. With no event: only permanent combos.
- Each combo has a “got it” checkbox. When I leave the page, checked combos are saved and moved to My dragons. Anything moved by mistake can be moved back.

**Rift breeding**

- A separate list of dragons that can only be bred in the Rift.
- Grouped by the rift alignment each one needs, with every alignment group shown so I can scroll through them all. Dragons that need no specific alignment get their own group.
- No need to track which alignment is active today.

**Breeding pathways**

- If I don’t own a parent I need, work backwards: show what breeds that parent, and keep going until every step uses dragons I own or can buy.
- Show it as a tree from the target down to my owned dragons, with each step’s breeding pair, and an “add whole path” button that adds the steps in order.

**Browse available now**

- Dragons I don’t own that can be bred right now (permanent, plus the current event’s), with their combos and an “add to breeding list” button.



## Steps for Claude Code

Build the app in 15 steps, one Claude Code prompt per step. Each prompt points back to this spec, so the spec itself lives in the repo.

**Before you start**

1. Export this doc as Markdown and save it as `SPEC.md` in a new, empty project folder.
2. Open Claude Code in that folder and run `/init`.
3. After each step: test it, then commit to Git before starting the next one.

**Step 1: Foundation**

```text
Read SPEC.md. We're building it one step at a time. This step: the Overview section only. Propose the stack (same language and framework as my recipe website, Postgres on Neon, deploy on Render), folder structure and database schema for the whole app, and wait for my OK. Then build the foundation: single-user login, mobile-first layout with bottom navigation between all sections (empty pages for now), and PWA install (manifest + service worker). Keep each section modular.
```

**Step 2: Home screen and to-do lists**

```text
Following SPEC.md, build the Home screen's "Every day" and "Things I want to get done" checklists, and the separate Ideas list. The daily list resets at midnight in my time zone. Leave the "School: next 2 weeks" area as a placeholder for now.
```

**Step 3: Deploy**

```text
Set up deployment to Render with the Neon database: build and start commands, environment variables, database migrations. Give me the exact steps I need to do in the Render and Neon dashboards. Make sure the PWA installs from the live URL on my phone.
```

**Step 4: School deadlines (manual)**

```text
Following the School sections of SPEC.md, build the deadlines table, manual entry form (class dropdown, type dropdown with "other" text box), course nicknames in settings, and the School screens. Then fill in the Home screen's "School: next 2 weeks" list with the gray-out and red rules from the spec.
```

**Step 5: Brightspace feed**

```text
Add source 1 from SPEC.md: an hourly job that syncs my Brightspace iCal feed (URL in the env var BRIGHTSPACE_FEED_URL), with de-duplication and the rule that syncs never overwrite manual, syllabus or edited entries. Use it to fill the class dropdown too.
```

**Step 6: Syllabus upload**

```text
Add source 4 from SPEC.md: upload a syllabus PDF, extract the text, send it to the Claude API (key in ANTHROPIC_API_KEY) to get the deadlines as JSON, and show me a review screen to edit, fix flagged vague dates, and save.
```

**Step 7: Google Calendar**

```text
Add source 2 from SPEC.md: Google OAuth with the Calendar read-only scope, using my Google Cloud project (client ID and secret in env vars). Find my classes from calendar events for the class dropdown, and build a schedule view of my events for today and this week. Walk me through the Google Cloud Console settings I need.
```

**Step 8: Email**

```text
Add source 3 from SPEC.md: write the Google Apps Script for my Gmail that sends emails labeled "deadlines" to a secret-protected backend route, plus that route. Run each email through the Claude API to find new or changed due dates, and send them to a pending-approval screen. Give me step-by-step setup for the script and its trigger.
```

**Step 9: Workouts**

```text
Following the Workouts section of SPEC.md, build the quick-log buttons and history (logging Stretch ticks Stretch on the Home screen). Then add Garmin Connect through its Personal API (GARMIN_API_KEY): import my activities, sync on startup, hourly and with a Sync now button, and show strength and stretch sessions next to that day's quick log.
```

**Step 10: Recipe website API key (in the recipe website’s repo)**

```text
In my recipe website (Nate's Kitchen), add personal API keys: a "generate key" page behind login, keys stored hashed and shown once, checked from an Authorization: Bearer header, and read-only API routes for my grocery list and my recipes. Keys only reach the owner's data.
```

**Step 11: Cooking**

```text
Following the Cooking section of SPEC.md, connect to my recipe website's API (key in RECIPE_SITE_API_KEY), build the merged grocery list with the automatic sort order and "pizza = frozen pizza" rule, remembering my category corrections, and the drag-and-drop recipe board with three columns.
```

**Step 12: Triathlon**

```text
Following the Triathlon section of SPEC.md, build the four checklists, pre-filled with the default items, editable, each with a reset button.
```

**Step 13: DragonVale database**

```text
Following the DragonVale "Dragon database" part of SPEC.md, write an importer for the wiki's data files (fetched with ?action=raw) that stores only facts: names, sections in Dragonarium order, elements, rarity, availability and breeding requirements, with a link to each dragon's wiki page. Add a "refresh from wiki" button.
```

**Step 14: DragonVale my dragons and events**

```text
Following SPEC.md, build the current event setting (pick from the imported event list or type one, or "no event") and the My dragons view in Dragonarium order: tap to mark owned, gray out unavailable dragons, tag limited ones whose availability is unsure, and tap a dragon to see its breeding combinations.
```

**Step 15: DragonVale breeding**

```text
Following SPEC.md, build the breeding list (event combos first, then permanent; only permanent when no event), the "got it" checkbox that moves combos to My dragons when I leave the page (with undo), the Rift section grouped by alignment, breeding pathways as a tree with "add whole path", and Browse available now.
```

**Prompt to use if something breaks**

```text
[Feature] isn't working. Here's what I did, what I expected and what happened: [...]. Here's the error: [...]. Find the cause and fix it without changing anything else.
```
