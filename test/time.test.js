const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isValidTimeZone,
  localDate,
  localDateTime,
  localDateTimeToInstant,
  addDays,
  startOfLocalDay,
  today
} = require("../core/time");

const TORONTO = "America/Toronto";
const HOUR = 60 * 60 * 1000;

test("localDate uses the user's zone, not UTC", () => {
  // 11:30 pm Dec 16 in Toronto is already Dec 17 in UTC.
  assert.equal(localDate(TORONTO, new Date("2026-12-17T04:30:00Z")), "2026-12-16");
  assert.equal(localDate(TORONTO, new Date("2026-12-17T05:00:00Z")), "2026-12-17");
  assert.equal(localDate("Asia/Tokyo", new Date("2026-12-17T15:00:00Z")), "2026-12-18");
});

test("local date-times convert in the user's zone and round-trip", () => {
  const winter = localDateTimeToInstant(TORONTO, "2026-12-17T19:30");
  assert.equal(winter.toISOString(), "2026-12-18T00:30:00.000Z");
  assert.equal(localDateTime(TORONTO, winter), "2026-12-17T19:30");
  const summer = localDateTimeToInstant(TORONTO, "2026-07-01T19:30");
  assert.equal(summer.toISOString(), "2026-07-01T23:30:00.000Z");
});

test("local date-time rejects invalid and nonexistent daylight-saving times", () => {
  assert.throws(() => localDateTimeToInstant(TORONTO, "2026-02-30T12:00"), /Invalid date/);
  assert.throws(() => localDateTimeToInstant(TORONTO, "2026-03-08T02:30"), /does not exist/);
  assert.throws(() => localDateTimeToInstant(TORONTO, "2026-03-08T24:00"), /valid local date/);
});

test("ambiguous daylight-saving local times choose the earlier instant", () => {
  assert.equal(
    localDateTimeToInstant(TORONTO, "2026-11-01T01:30").toISOString(),
    "2026-11-01T05:30:00.000Z"
  );
});

test("startOfLocalDay is local midnight in winter and summer", () => {
  assert.equal(startOfLocalDay(TORONTO, "2026-12-17").toISOString(), "2026-12-17T05:00:00.000Z");
  assert.equal(startOfLocalDay(TORONTO, "2026-07-01").toISOString(), "2026-07-01T04:00:00.000Z");
});

test("days are 23 and 25 hours long on DST change days", () => {
  const springStart = startOfLocalDay(TORONTO, "2026-03-08");
  const springEnd = startOfLocalDay(TORONTO, "2026-03-09");
  assert.equal(springEnd - springStart, 23 * HOUR);
  const fallStart = startOfLocalDay(TORONTO, "2026-11-01");
  const fallEnd = startOfLocalDay(TORONTO, "2026-11-02");
  assert.equal(fallEnd - fallStart, 25 * HOUR);
});

test("today returns the date and its UTC bounds", () => {
  const result = today(TORONTO, new Date("2026-12-17T18:00:00Z"));
  assert.equal(result.date, "2026-12-17");
  assert.equal(result.start.toISOString(), "2026-12-17T05:00:00.000Z");
  assert.equal(result.end.toISOString(), "2026-12-18T05:00:00.000Z");
});

test("addDays crosses month and year boundaries", () => {
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2028-02-28", 1), "2028-02-29");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(addDays("2026-12-17", 14), "2026-12-31");
});

test("isValidTimeZone accepts IANA names only", () => {
  assert.equal(isValidTimeZone(TORONTO), true);
  assert.equal(isValidTimeZone("UTC"), true);
  assert.equal(isValidTimeZone("Not/AZone"), false);
  assert.equal(isValidTimeZone(""), false);
  assert.equal(isValidTimeZone(undefined), false);
});
