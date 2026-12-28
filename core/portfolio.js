// The resume's facts: GET {your portfolio site}/api/resume with a Bearer key (the
// format agreed in Work part 3, see README), or data/portfolio-sample.json until
// the portfolio site exists. Anything that doesn't match the format is reported,
// field by field, instead of guessed at.
const fs = require("node:fs/promises");
const path = require("node:path");

const SAMPLE_PATH = path.join(__dirname, "..", "data", "portfolio-sample.json");
const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 10000;
const EXPERIENCE_TYPES = ["job", "internship", "volunteer", "club", "research"];

class PortfolioError extends Error {
  constructor(message, { status = 502, problems = [] } = {}) {
    super(message);
    this.status = status;
    this.problems = problems;
  }
}

const isMonth = (value) => typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);

// Returns { portfolio, problems }: problems are plain sentences ("experience[0].start must be YYYY-MM").
function validatePortfolio(raw) {
  const problems = [];
  const ids = new Set();
  const add = (message) => { if (problems.length < 30) problems.push(message); };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { portfolio: null, problems: ["The response isn't a JSON object."] };
  if (raw.version !== 1) add(`version must be 1 (got ${JSON.stringify(raw.version)}).`);

  const str = (value, where, { required = false, max = 500 } = {}) => {
    if (value === undefined || value === null || value === "") {
      if (required) add(`${where} is required.`);
      return null;
    }
    if (typeof value !== "string") { add(`${where} must be text.`); return null; }
    const cleaned = value.replace(/\s+/g, " ").trim();
    if (cleaned.length > max) { add(`${where} is longer than ${max} characters.`); return cleaned.slice(0, max); }
    return cleaned || null;
  };
  const url = (value, where) => {
    const text = str(value, where, { max: 2000 });
    if (text && !/^https?:\/\/[^\s]+\.[^\s]+/i.test(text)) { add(`${where} must be an http(s) link.`); return null; }
    return text;
  };
  const month = (value, where, { required = false, nullable = false } = {}) => {
    if (value === null && nullable) return null;
    if (value === undefined || value === null) { if (required) add(`${where} is required (YYYY-MM).`); return null; }
    if (!isMonth(value)) { add(`${where} must be YYYY-MM (got ${JSON.stringify(value)}).`); return null; }
    return value;
  };
  const list = (value, where) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) { add(`${where} must be a list.`); return []; }
    return value;
  };
  const id = (value, where) => {
    if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value)) {
      add(`${where}.id must be a slug (letters, digits, . _ -).`);
      return null;
    }
    if (ids.has(value)) { add(`${where}.id "${value}" is used more than once.`); return null; }
    ids.add(value);
    return value;
  };
  const strings = (value, where, max = 200) => list(value, where).map((entry, i) => str(entry, `${where}[${i}]`, { max })).filter(Boolean);
  const bullets = (value, where) => list(value, where).map((bullet, i) => {
    const at = `${where}[${i}]`;
    if (!bullet || typeof bullet !== "object") { add(`${at} must be an object.`); return null; }
    const bulletId = id(bullet.id, at);
    const text = str(bullet.text, `${at}.text`, { required: true, max: 400 });
    return bulletId && text ? { id: bulletId, text, skills: strings(bullet.skills, `${at}.skills`) } : null;
  }).filter(Boolean);
  const object = (value, where) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) { add(`${where} must be an object.`); return null; }
    return value;
  };

  const profileRaw = object(raw.profile, "profile") || {};
  const profile = {
    name: str(profileRaw.name, "profile.name", { required: true, max: 120 }),
    headline: str(profileRaw.headline, "profile.headline", { max: 200 }),
    email: str(profileRaw.email, "profile.email", { max: 320 }),
    phone: str(profileRaw.phone, "profile.phone", { max: 40 }),
    location: str(profileRaw.location, "profile.location", { max: 120 }),
    links: list(profileRaw.links, "profile.links").map((link, i) => {
      const where = `profile.links[${i}]`;
      if (!object(link, where)) return null;
      const label = str(link.label, `${where}.label`, { required: true, max: 40 });
      const href = url(link.url, `${where}.url`);
      return label && href ? { label, url: href } : null;
    }).filter(Boolean)
  };

  const education = list(raw.education, "education").map((entry, i) => {
    const where = `education[${i}]`;
    if (!object(entry, where)) return null;
    const item = {
      id: id(entry.id, where),
      school: str(entry.school, `${where}.school`, { required: true, max: 200 }),
      degree: str(entry.degree, `${where}.degree`, { max: 120 }),
      field: str(entry.field, `${where}.field`, { max: 200 }),
      location: str(entry.location, `${where}.location`, { max: 120 }),
      start: month(entry.start, `${where}.start`),
      end: month(entry.end, `${where}.end`, { nullable: true }),
      endIsExpected: entry.endIsExpected === true,
      gpa: str(entry.gpa, `${where}.gpa`, { max: 40 }),
      courses: strings(entry.courses, `${where}.courses`),
      highlights: bullets(entry.highlights, `${where}.highlights`)
    };
    return item.id && item.school ? item : null;
  }).filter(Boolean);

  const experience = list(raw.experience, "experience").map((entry, i) => {
    const where = `experience[${i}]`;
    if (!object(entry, where)) return null;
    if (entry.type !== undefined && entry.type !== null && !EXPERIENCE_TYPES.includes(entry.type)) add(`${where}.type must be one of ${EXPERIENCE_TYPES.join(", ")}.`);
    const item = {
      id: id(entry.id, where),
      organization: str(entry.organization, `${where}.organization`, { required: true, max: 200 }),
      title: str(entry.title, `${where}.title`, { required: true, max: 200 }),
      location: str(entry.location, `${where}.location`, { max: 120 }),
      type: EXPERIENCE_TYPES.includes(entry.type) ? entry.type : null,
      start: month(entry.start, `${where}.start`, { required: true }),
      end: month(entry.end, `${where}.end`, { nullable: true }),
      skills: strings(entry.skills, `${where}.skills`),
      bullets: bullets(entry.bullets, `${where}.bullets`)
    };
    return item.id && item.organization && item.title ? item : null;
  }).filter(Boolean);

  const projects = list(raw.projects, "projects").map((entry, i) => {
    const where = `projects[${i}]`;
    if (!object(entry, where)) return null;
    const item = {
      id: id(entry.id, where),
      name: str(entry.name, `${where}.name`, { required: true, max: 200 }),
      role: str(entry.role, `${where}.role`, { max: 120 }),
      url: url(entry.url, `${where}.url`),
      repoUrl: url(entry.repoUrl, `${where}.repoUrl`),
      start: month(entry.start, `${where}.start`),
      end: month(entry.end, `${where}.end`, { nullable: true }),
      summary: str(entry.summary, `${where}.summary`, { max: 400 }),
      skills: strings(entry.skills, `${where}.skills`),
      bullets: bullets(entry.bullets, `${where}.bullets`)
    };
    return item.id && item.name ? item : null;
  }).filter(Boolean);

  const skillNames = new Set();
  const skills = list(raw.skills, "skills").map((entry, i) => {
    const where = `skills[${i}]`;
    if (!object(entry, where)) return null;
    const name = str(entry.name, `${where}.name`, { required: true, max: 80 });
    if (!name) return null;
    if (skillNames.has(name.toLowerCase())) { add(`${where}.name "${name}" is listed twice.`); return null; }
    skillNames.add(name.toLowerCase());
    return { name, category: str(entry.category, `${where}.category`, { max: 60 }) || "Other" };
  }).filter(Boolean);

  const dated = (key) => list(raw[key], key).map((entry, i) => {
    const where = `${key}[${i}]`;
    if (!object(entry, where)) return null;
    const item = {
      id: id(entry.id, where),
      name: str(entry.name, `${where}.name`, { required: true, max: 200 }),
      issuer: str(entry.issuer, `${where}.issuer`, { max: 200 }),
      date: month(entry.date, `${where}.date`),
      description: str(entry.description, `${where}.description`, { max: 400 }),
      url: url(entry.url, `${where}.url`)
    };
    return item.id && item.name ? item : null;
  }).filter(Boolean);

  // Every skill named in an item must be in the top-level list.
  const named = [
    ...experience.flatMap((item, i) => [...item.skills.map((s) => [s, `experience[${i}].skills`]), ...item.bullets.flatMap((b) => b.skills.map((s) => [s, `bullet ${b.id}`]))]),
    ...projects.flatMap((item, i) => [...item.skills.map((s) => [s, `projects[${i}].skills`]), ...item.bullets.flatMap((b) => b.skills.map((s) => [s, `bullet ${b.id}`]))])
  ];
  for (const [skill, where] of named) if (!skillNames.has(skill.toLowerCase())) add(`${where} names "${skill}", which isn't in the top-level skills list.`);

  return {
    portfolio: { version: 1, updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null, profile, education, experience, projects, skills, awards: dated("awards"), certifications: dated("certifications") },
    problems
  };
}

// { portfolio, source: 'api' | 'sample' }
async function loadPortfolio({
  url,
  apiKey,
  fetchImpl = globalThis.fetch,
  samplePath = SAMPLE_PATH
} = {}) {
  let raw;
  let source;
  if (!url) {
    source = "sample";
    try {
      raw = JSON.parse(await fs.readFile(samplePath, "utf8"));
    } catch {
      throw new PortfolioError("The sample portfolio file (data/portfolio-sample.json) couldn't be read.", { status: 500 });
    }
  } else {
    source = "api";
    if (!apiKey) throw new PortfolioError("Your portfolio connection has an address but no key. Save the key in Settings → Connections.", { status: 503 });
    let endpoint;
    try {
      endpoint = new URL("api/resume", url.endsWith("/") ? url : `${url}/`);
      if (!/^https?:$/.test(endpoint.protocol)) throw new Error("bad");
    } catch {
      throw new PortfolioError("Your portfolio address isn't a web address. Fix it in Settings → Connections.", { status: 503 });
    }
    let response;
    try {
      response = await fetchImpl(endpoint.href, {
        headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
    } catch {
      throw new PortfolioError("Couldn't reach your portfolio site (no answer within 10 seconds).");
    }
    if (response.status === 401 || response.status === 403) throw new PortfolioError("Your portfolio site refused the key. Save a new one in Settings → Connections.");
    if (!response.ok) throw new PortfolioError(`Your portfolio site answered HTTP ${response.status}.`);
    const length = Number(response.headers.get("content-length") || 0);
    if (length > MAX_BYTES) throw new PortfolioError("Your portfolio data is over 1 MB.");
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_BYTES) throw new PortfolioError("Your portfolio data is over 1 MB.");
    try {
      raw = JSON.parse(text);
    } catch {
      throw new PortfolioError("Your portfolio site didn't send JSON.");
    }
  }
  const { portfolio, problems } = validatePortfolio(raw);
  if (problems.length) {
    throw new PortfolioError(`${source === "api" ? "Your portfolio data" : "The sample portfolio"} doesn't match the agreed format.`, { status: 422, problems });
  }
  return { portfolio, source };
}

module.exports = { PortfolioError, SAMPLE_PATH, isMonth, loadPortfolio, validatePortfolio };
