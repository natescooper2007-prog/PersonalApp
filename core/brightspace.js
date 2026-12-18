const ical = require("node-ical");

const DUE_SUFFIX = /\s+-\s+Due\s*$/i;
const TERM_PREFIX = /^(?:fall|winter|spring|summer)\s+\d{4}\s*[-–—]\s*/i;
const COURSE_CODE = /\b[A-Z]{2,}[- ]?\d{3,}\b/i;
const MAX_COURSE_NAME_LENGTH = 120;
const MAX_DEADLINE_TITLE_LENGTH = 200;
const MAX_FEED_BYTES = 5 * 1024 * 1024;

function cleanText(value) {
  return typeof value === "string"
    ? value.replace(/\r/g, "").replace(/\s+/g, " ").trim()
    : "";
}

function courseNameFromLocation(location) {
  const text = cleanText(location);
  if (!text) return null;
  const candidate = text.replace(TERM_PREFIX, "").trim();
  if (/mycourses|mcgill university/i.test(candidate) || !COURSE_CODE.test(candidate)) {
    return null;
  }
  return candidate;
}

function eventDate(value, uid) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new Error(`Brightspace event ${uid} has an invalid start date.`);
  }
  return date;
}

function deadlineType(title) {
  if (/\b(midterm|exam|final)\b/i.test(title)) return "midterm";
  if (/\blab\b/i.test(title)) return "lab";
  return "assignment";
}

function sequenceOf(event) {
  const sequence = Number(event.sequence);
  return Number.isFinite(sequence) ? sequence : 0;
}

function parseBrightspaceCalendar(contents) {
  if (
    typeof contents !== "string" ||
    !/^\s*BEGIN:VCALENDAR\s*$/mi.test(contents) ||
    !/^\s*END:VCALENDAR\s*$/mi.test(contents)
  ) {
    throw new Error("Brightspace feed is not a valid iCalendar document.");
  }

  let components;
  try {
    components = ical.sync.parseICS(contents);
  } catch {
    throw new Error("Brightspace iCalendar content could not be parsed.");
  }

  const events = Object.values(components).filter((event) => event?.type === "VEVENT");
  const courses = new Set();
  const deadlinesById = new Map();

  for (const event of events) {
    const courseName = courseNameFromLocation(event.location);
    if (courseName) {
      if (courseName.length > MAX_COURSE_NAME_LENGTH) {
        throw new Error("A Brightspace course name exceeds 120 characters.");
      }
      courses.add(courseName);
    }

    const summary = cleanText(event.summary);
    const match = summary.match(DUE_SUFFIX);
    if (!match) continue;

    const uid = cleanText(event.uid);
    if (!uid) throw new Error("A Brightspace deadline event is missing its UID.");
    const title = summary.slice(0, match.index).trim();
    if (!title) throw new Error(`Brightspace event ${uid} has no deadline title.`);
    if (title.length > MAX_DEADLINE_TITLE_LENGTH) {
      throw new Error(`Brightspace event ${uid} has a title longer than 200 characters.`);
    }

    const deadline = {
      externalId: uid,
      courseName,
      title,
      type: deadlineType(title),
      dueAt: eventDate(event.start, uid),
      notes: cleanText(event.description).slice(0, 4000) || null
    };
    const previous = deadlinesById.get(uid);
    if (!previous || sequenceOf(event) >= previous.sequence) {
      deadlinesById.set(uid, { ...deadline, sequence: sequenceOf(event) });
    }
  }

  return {
    courses: [...courses].sort((a, b) => a.localeCompare(b)),
    deadlines: [...deadlinesById.values()].map(({ sequence, ...deadline }) => deadline)
  };
}

async function fetchBrightspaceCalendar(feedUrl, fetchImpl = globalThis.fetch) {
  if (!feedUrl) throw new Error("BRIGHTSPACE_FEED_URL is required.");

  let url;
  try {
    url = new URL(feedUrl);
  } catch {
    throw new Error("BRIGHTSPACE_FEED_URL must be a valid HTTPS URL.");
  }
  if (url.protocol !== "https:") {
    throw new Error("BRIGHTSPACE_FEED_URL must use HTTPS.");
  }

  let response;
  try {
    response = await fetchImpl(url, {
      headers: { Accept: "text/calendar, text/plain;q=0.9" },
      signal: AbortSignal.timeout(20000)
    });
  } catch {
    throw new Error("Brightspace feed request failed.");
  }
  if (!response.ok) {
    throw new Error(`Brightspace feed request failed with HTTP ${response.status}.`);
  }

  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_FEED_BYTES) {
    throw new Error("Brightspace feed is larger than the 5 MB limit.");
  }
  const contents = await response.text();
  if (Buffer.byteLength(contents, "utf8") > MAX_FEED_BYTES) {
    throw new Error("Brightspace feed is larger than the 5 MB limit.");
  }
  return parseBrightspaceCalendar(contents);
}

module.exports = {
  courseNameFromLocation,
  fetchBrightspaceCalendar,
  parseBrightspaceCalendar
};
