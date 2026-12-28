// A fake Google Calendar API for sync tests (the same fake test/meal-plan.test.js defines).
const { localDateTimeToInstant } = require("../../core/time");

// The Calendar API, as googleapis calendar v3 is called: calendars.insert, events.list
// (syncToken, showDeleted, pages), events.insert / patch / delete. Every write is logged.
function fakeCalendar() {
  const calendars = new Map();
  const writes = [];
  let version = 0;
  let made = 0;
  let clock = Date.now();
  const stamp = () => new Date((clock = Math.max(clock + 1, Date.now()))).toISOString();
  const http = (status) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });
  const expired = new Set();
  // Google answers with offsets, not the wall clock it was given.
  const instant = (time) => (time?.timeZone && !/[Zz]|[+-]\d\d:\d\d$/.test(time.dateTime)
    ? { dateTime: localDateTimeToInstant(time.timeZone, time.dateTime.slice(0, 16)).toISOString(), timeZone: time.timeZone }
    : time);
  function calendar(calendarId) {
    const found = calendars.get(calendarId);
    if (!found) throw http(404);
    return found;
  }
  function save(calendarId, event) {
    version += 1;
    calendar(calendarId).events.set(event.id, { ...event, version, etag: `"${version}"`, updated: stamp() });
    return calendar(calendarId).events.get(event.id);
  }
  const api = {
    calendars: {
      async insert({ requestBody }) {
        made += 1;
        const id = `meals-${made}@group.calendar.google.com`;
        calendars.set(id, { summary: requestBody.summary, events: new Map() });
        writes.push(["calendars.insert", id]);
        return { data: { id, summary: requestBody.summary } };
      }
    },
    events: {
      async list({ calendarId, syncToken, pageToken, maxResults }) {
        if (syncToken && expired.has(syncToken)) throw http(410);
        const since = syncToken ? Number(syncToken.slice(3)) : 0;
        const all = [...calendar(calendarId).events.values()]
          .filter((event) => event.version > since && (syncToken || event.status !== "cancelled"))
          .sort((a, b) => a.version - b.version);
        const offset = Number(pageToken || 0);
        const page = all.slice(offset, offset + Math.min(maxResults, 2)); // small pages: paging is exercised
        const next = offset + page.length < all.length ? String(offset + page.length) : undefined;
        return { data: { items: page.map(({ version: _v, ...event }) => event), nextPageToken: next, ...(next ? {} : { nextSyncToken: `tok${version}` }) } };
      },
      async insert({ calendarId, requestBody }) {
        writes.push(["events.insert", calendarId]);
        const event = save(calendarId, { ...requestBody, id: `ev${version + 1}`, status: "confirmed", start: instant(requestBody.start), end: instant(requestBody.end) });
        return { data: { id: event.id, etag: event.etag, updated: event.updated } };
      },
      async patch({ calendarId, eventId, requestBody }) {
        writes.push(["events.patch", calendarId]);
        const old = calendar(calendarId).events.get(eventId);
        if (!old || old.status === "cancelled") throw http(404);
        const event = save(calendarId, { ...old, ...requestBody, start: instant(requestBody.start || old.start), end: instant(requestBody.end || old.end) });
        return { data: { id: event.id, etag: event.etag, updated: event.updated } };
      },
      async delete({ calendarId, eventId }) {
        writes.push(["events.delete", calendarId]);
        const old = calendar(calendarId).events.get(eventId);
        if (!old || old.status === "cancelled") throw http(410);
        save(calendarId, { id: eventId, status: "cancelled" });
      }
    }
  };
  return {
    api,
    calendars,
    writes,
    // Edits made "in Google" by the person (not through the app).
    google: {
      events: (calendarId) => [...calendar(calendarId).events.values()].filter((event) => event.status !== "cancelled"),
      edit: (calendarId, eventId, changes) => save(calendarId, { ...calendar(calendarId).events.get(eventId), ...changes }),
      remove: (calendarId, eventId) => save(calendarId, { id: eventId, status: "cancelled" }),
      add: (calendarId, event) => save(calendarId, { id: `typed${version + 1}`, status: "confirmed", ...event }),
      expireTokens: () => { for (let v = 0; v <= version; v += 1) expired.add(`tok${v}`); },
      // Google forgets cancelled entries after a while.
      forgetDeleted: (calendarId) => {
        for (const [id, event] of calendar(calendarId).events) if (event.status === "cancelled") calendar(calendarId).events.delete(id);
      }
    }
  };
}

module.exports = { fakeCalendar };
