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
