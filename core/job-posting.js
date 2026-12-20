// Reads a job posting page for Quick add. Only public http(s) addresses are
// fetched (private, loopback and link-local addresses are refused, also after a
// redirect), with a time limit and a size cap. Returns the page's visible text
// and, when the page has one, its schema.org JobPosting block.
const dns = require("node:dns").promises;
const net = require("node:net");

const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 3;
const TEXT_LIMIT = 30000;
const USER_AGENT = "Mozilla/5.0 (compatible; personal-hub-job-reader/1.0)";

class PostingError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.status = status;
  }
}

const CANT_READ = "Couldn't read that page. Paste the job description instead.";

// ---- Which addresses may be fetched ----

function ipv4Private(address) {
  const [a, b] = address.split(".").map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}

function isPrivateAddress(address) {
  if (net.isIPv4(address)) return ipv4Private(address);
  if (net.isIPv6(address)) {
    const lower = address.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return ipv4Private(mapped[1]);
    return lower === "::" || lower === "::1" || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || /^ff/.test(lower);
  }
  return true;
}

async function checkUrl(raw, lookup) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new PostingError("That doesn't look like a web address.", 400);
  }
  if (!/^https?:$/.test(url.protocol)) throw new PostingError("Only http and https links can be read.", 400);
  if (url.username || url.password) throw new PostingError("Links with a user name or password can't be read.", 400);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new PostingError("That address isn't a public website.", 400);
  }
  let addresses;
  try {
    addresses = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new PostingError("That website couldn't be found.", 422);
  }
  if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new PostingError("That address isn't a public website.", 400);
  }
  return url;
}

async function readCapped(response) {
  if (!response.body?.getReader) {
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_BYTES) throw new PostingError("That page is too big to read.", 422);
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new PostingError("That page is too big to read.", 422);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

// ---- Text from HTML ----

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…", bull: "•", middot: "·", eacute: "é" };

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === "#") {
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match;
    }
    return ENTITIES[code.toLowerCase()] ?? match;
  });
}

function htmlToText(html) {
  return decodeEntities(String(html)
    .replace(/<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/ul|\/ol)\b[^>]*>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n• ")
    .replace(/<[^>]+>/g, " "))
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---- schema.org JobPosting ----

function findJobPosting(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 6) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findJobPosting(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const type = value["@type"];
  if (type === "JobPosting" || (Array.isArray(type) && type.includes("JobPosting"))) return value;
  return findJobPosting(value["@graph"], depth + 1);
}

const str = (value) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : typeof value === "number" ? String(value) : "");

// "$80,000–$95,000 a year CAD" from a schema.org MonetaryAmount.
function salaryText(baseSalary) {
  if (!baseSalary || typeof baseSalary !== "object") return str(baseSalary);
  const currency = str(baseSalary.currency).toUpperCase();
  const symbol = !currency || currency === "CAD" || currency === "USD" ? "$" : "";
  const value = baseSalary.value && typeof baseSalary.value === "object" ? baseSalary.value : { value: baseSalary.value };
  const unit = str(value.unitText || baseSalary.unitText).toLowerCase();
  const per = { year: " a year", month: " a month", week: " a week", day: " a day", hour: " an hour" }[unit] || "";
  const money = (n) => (Number.isFinite(Number(n)) ? `${symbol}${Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 })}` : str(n));
  let amount = "";
  if (value.minValue !== undefined && value.maxValue !== undefined) amount = `${money(value.minValue)}–${money(value.maxValue)}`;
  else if (value.value !== undefined && value.value !== null) amount = money(value.value);
  else if (value.minValue !== undefined) amount = `From ${money(value.minValue)}`;
  return amount ? `${amount}${per}${currency ? ` ${currency}` : ""}` : "";
}

function locationText(posting) {
  const places = (Array.isArray(posting.jobLocation) ? posting.jobLocation : [posting.jobLocation]).filter(Boolean);
  const names = places.map((place) => {
    const address = place.address || {};
    if (typeof address === "string") return address;
    return [address.addressLocality, address.addressRegion, str(address.addressCountry?.name || address.addressCountry)].map(str).filter(Boolean).join(", ");
  }).filter(Boolean);
  return [...new Set(names)].slice(0, 3).join(" · ");
}

// JobPosting -> the fields Quick add fills in (empty strings when not stated).
function postingFields(posting) {
  if (!posting) return null;
  const remote = str(posting.jobLocationType).toUpperCase() === "TELECOMMUTE";
  const closes = /^\d{4}-\d{2}-\d{2}/.exec(str(posting.validThrough))?.[0] || "";
  return {
    company: str(posting.hiringOrganization?.name || posting.hiringOrganization),
    role: str(posting.title),
    location: locationText(posting) || (remote ? "Remote" : ""),
    workMode: remote ? "remote" : "",
    salary: salaryText(posting.baseSalary),
    closesOn: closes,
    description: posting.description ? htmlToText(posting.description).slice(0, 50000) : ""
  };
}

function jobPostingFromHtml(html) {
  const blocks = String(html).match(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi) || [];
  for (const block of blocks) {
    const json = block.replace(/^<script\b[^>]*>/i, "").replace(/<\/script>$/i, "").trim();
    try {
      const found = findJobPosting(JSON.parse(json));
      if (found) return postingFields(found);
    } catch { /* not valid JSON: skip */ }
  }
  return null;
}

// -> { url, title, text, posting }
async function fetchPosting(rawUrl, { fetchImpl = globalThis.fetch, lookup = dns.lookup } = {}) {
  let url = await checkUrl(String(rawUrl || "").trim(), lookup);
  let response;
  for (let hop = 0; ; hop += 1) {
    try {
      response = await fetchImpl(url.href, {
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" }
      });
    } catch {
      throw new PostingError(CANT_READ);
    }
    if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
      if (hop >= MAX_REDIRECTS) throw new PostingError(CANT_READ);
      url = await checkUrl(new URL(response.headers.get("location"), url).href, lookup);
      continue;
    }
    break;
  }
  if (!response.ok) throw new PostingError(CANT_READ);
  const type = response.headers.get("content-type") || "";
  if (type && !/text\/html|application\/xhtml|text\/plain/i.test(type)) throw new PostingError(CANT_READ);
  const html = await readCapped(response);
  const posting = jobPostingFromHtml(html);
  const title = decodeEntities(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || "").replace(/\s+/g, " ").trim();
  const text = htmlToText(html).slice(0, TEXT_LIMIT);
  if (!posting && text.length < 200) throw new PostingError(CANT_READ);
  return { url: url.href, title, text, posting };
}

module.exports = { PostingError, fetchPosting, htmlToText, isPrivateAddress, jobPostingFromHtml };
