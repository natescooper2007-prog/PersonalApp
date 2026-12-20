const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const express = require("express");
const { createRouter } = require("../sections/work/routes");
const { createTestDatabase, createUser } = require("./helpers/pglite");
const { fakeSheets } = require("./helpers/fake-sheets");
const { today } = require("../core/time");
const { SAMPLE_PATH, loadPortfolio, validatePortfolio } = require("../core/portfolio");
const { PickError, addedNumbers, contentFromPick } = require("../core/resume-pick");

const SAMPLE = JSON.parse(fs.readFileSync(SAMPLE_PATH, "utf8"));
const sample = () => validatePortfolio(structuredClone(SAMPLE)).portfolio;

async function pdfText(buffer) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i += 1) pages.push((await (await doc.getPage(i)).getTextContent()).items.map((item) => item.str).join(" "));
  return { pages: doc.numPages, text: pages.join("\n").replace(/\s+/g, " ") };
}

async function setup(t, { picker = null, portfolio = sample } = {}) {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database);
  let current = user;
  const portfolioLoader = async () => {
    const value = typeof portfolio === "function" ? portfolio() : portfolio;
    if (value instanceof Error) throw value;
    return { portfolio: value, source: "sample" };
  };
  const router = createRouter({ database, sheets: { ...fakeSheets(), configured: false }, extractor: null, picker, portfolioLoader });
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use((req, _res, next) => {
    req.user = { id: current.id, time_zone: current.time_zone };
    req.now = () => new Date();
    req.today = () => today(current.time_zone, new Date());
    next();
  });
  app.use("/api/work", router);
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.status < 500 ? error.message : String(error) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/work`;
  async function call(method, url, body) {
    const response = await fetch(base + url, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const type = response.headers.get("content-type") || "";
    return { status: response.status, headers: response.headers, body: type.includes("json") ? await response.json() : Buffer.from(await response.arrayBuffer()) };
  }
  return { database, call, switchUser: (next) => { current = next; } };
}

const bullets = (content, section) => content.sections.find((s) => s.key === section).items.flatMap((item) => item.bullets.map((b) => ({ ...b, item: item.id, itemOn: item.include })));

test("portfolio format: the sample passes; mistakes are listed, not guessed", () => {
  assert.deepEqual(validatePortfolio(structuredClone(SAMPLE)).problems, []);
  const broken = structuredClone(SAMPLE);
  broken.version = 2;
  broken.experience[0].start = "May 2026";
  broken.projects[1].id = broken.experience[0].id;
  broken.experience[1].bullets[0].skills = ["Rust"];
  delete broken.profile.name;
  const { problems } = validatePortfolio(broken);
  for (const pattern of [/version must be 1/, /experience\[0\]\.start must be YYYY-MM/, /used more than once/, /"Rust", which isn't in the top-level skills list/, /profile\.name is required/]) {
    assert.ok(problems.some((p) => pattern.test(p)), `${pattern} in ${problems.join(" | ")}`);
  }
});

test("portfolio API: Bearer key, refused key, non-JSON and the size cap", async () => {
  const seen = [];
  const reply = (body, init = {}) => async (url, options) => { seen.push({ url, options }); return new Response(body, { status: 200, headers: { "content-type": "application/json" }, ...init }); };
  const ok = await loadPortfolio({ url: "https://portfolio.example.com", apiKey: "k-123", fetchImpl: reply(JSON.stringify(SAMPLE)) });
  assert.equal(ok.source, "api");
  assert.equal(seen[0].url, "https://portfolio.example.com/api/resume");
  assert.equal(seen[0].options.headers.authorization, "Bearer k-123");
  assert.equal(seen[0].options.redirect, "error");
  await assert.rejects(loadPortfolio({ url: "https://p.example.com", apiKey: "bad", fetchImpl: reply("{}", { status: 401 }) }), /refused the key/);
  await assert.rejects(loadPortfolio({ url: "https://p.example.com", apiKey: "k", fetchImpl: reply("<html>") }), /didn't send JSON/);
  await assert.rejects(loadPortfolio({ url: "https://p.example.com", apiKey: "k", fetchImpl: reply("x".repeat(1024 * 1024 + 1)) }), /over 1 MB/);
  await assert.rejects(loadPortfolio({ url: "https://p.example.com", apiKey: "", fetchImpl: reply("{}") }), /PORTFOLIO_API_KEY isn't/);
  const wrong = await loadPortfolio({ url: "https://p.example.com", apiKey: "k", fetchImpl: reply(JSON.stringify({ version: 1, profile: {} })) }).catch((e) => e);
  assert.equal(wrong.status, 422);
  assert.ok(wrong.problems.length > 0);
});

test("Claude's picks: only real IDs, no added numbers, new tech terms flagged, skills spelled as listed", () => {
  const portfolio = sample();
  const { content, notes } = contentFromPick(portfolio, {
    items: [
      { section: "experience", id: "maple-intern-2026", reason: "Backend Python", courses: [], bullets: [
        { sourceId: "maple-tests", text: "Wrote 300 unit tests, raising coverage to 95%" },
        { sourceId: "maple-docker", text: "Containerized three internal tools with Docker and Kubernetes" },
        { sourceId: "maple-etl", text: "Built a Python ETL job cutting the weekly fleet report from 2 hours to 10 minutes" },
        { sourceId: "line-pid", text: "Belongs to another item" }
      ] },
      { section: "experience", id: "made-up-job", reason: "", courses: [], bullets: [{ sourceId: "x", text: "Led a team of 50" }] },
      { section: "projects", id: "maple-intern-2026", reason: "", courses: [], bullets: [] }
    ],
    skills: ["python", "Kubernetes", "Docker"],
    trimFirst: ["maple-docker", "not-real"]
  });
  const exp = content.sections.find((s) => s.key === "experience");
  assert.deepEqual(exp.items.map((i) => [i.id, i.include]), [["maple-intern-2026", true], ["library-tech-2025", false], ["grocer-2024", false]]);
  const [tests, docker, etl, review] = exp.items[0].bullets;
  assert.deepEqual([tests.sourceId, tests.text, tests.by, tests.reverted], ["maple-tests", SAMPLE.experience[0].bullets[1].text, "portfolio", true]);
  assert.deepEqual([docker.by, docker.flags.terms], ["claude", ["Kubernetes"]]);
  assert.deepEqual([etl.by, etl.flags], ["claude", { numbers: [], terms: [] }]);
  assert.deepEqual([review.sourceId, review.include], ["maple-review", false]);
  assert.deepEqual(content.sections.find((s) => s.key === "skills").skills.filter((s) => s.include).map((s) => s.name), ["Python", "Docker"]);
  assert.deepEqual(content.trimFirst, ["maple-docker"]);
  assert.match(notes.join(" "), /didn't match your portfolio/);
  assert.match(notes.join(" "), /original wording is used/);
  assert.deepEqual(addedNumbers("cut it from two hours to 10 minutes", "cut it from 2 hours to ten minutes"), []);
  assert.deepEqual(addedNumbers("about 1,500 users", "about 1500 users"), []);
});

test("making a resume: picked, edited, checked, one-page PDF with real text, downloaded again", async (t) => {
  const asked = [];
  const picker = async ({ portfolio, jobDescription }) => {
    asked.push({ jobDescription, hasPhone: JSON.stringify(portfolio).includes("555 0100") });
    return {
      items: [
        { section: "experience", id: "maple-intern-2026", reason: "Python and Docker", courses: [], bullets: [{ sourceId: "maple-etl", text: "Built a Python ETL job that cut weekly reporting from 2 hours to 10 minutes" }] },
        { section: "projects", id: "personal-hub", reason: "Full-stack Node.js", courses: [], bullets: [{ sourceId: "hub-pwa", text: SAMPLE.projects[0].bullets[0].text }] },
        { section: "education", id: "sample-u-beng", reason: "Degree", courses: ["Software Design"], bullets: [] }
      ],
      skills: ["Python", "Node.js"],
      trimFirst: []
    };
  };
  const { call, database, switchUser } = await setup(t, { picker });
  assert.equal((await call("POST", "/resumes", {})).status, 400);
  const app = (await call("POST", "/applications", { company: "Maple Robotics", role: "Backend Developer", description: "We want Python and Docker." })).body.application.id;
  const made = await call("POST", "/resumes", { applicationId: app });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(asked[0].jobDescription, "We want Python and Docker.");
  assert.equal(made.body.resume.title, "Backend Developer at Maple Robotics");
  assert.equal(made.body.resume.pickedBy, "claude");
  assert.equal(made.body.preview[0].name, "Sample Student");
  assert.ok(made.body.fit.fits);
  const id = made.body.resume.id;

  // Edits: text typed by the user is theirs; unknown IDs are dropped; originals come from the snapshot.
  const content = structuredClone(made.body.content);
  const expItem = content.sections.find((s) => s.key === "experience").items[0];
  expItem.bullets[0].text = "Built a Python ETL job used by 12 teams";
  expItem.bullets[0].original = "forged";
  expItem.bullets.push({ sourceId: "invented", text: "Invented a bullet", include: true });
  content.sections.find((s) => s.key === "experience").items.push({ id: "fake-job", include: true, bullets: [] });
  content.sections.reverse();
  const edited = await call("PATCH", `/resumes/${id}`, { content, title: "Maple backend" });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const etl = bullets(edited.body.content, "experience").find((b) => b.sourceId === "maple-etl");
  assert.deepEqual([etl.by, etl.original, etl.flags.numbers], ["you", SAMPLE.experience[0].bullets[0].text, ["12"]]);
  assert.ok(!bullets(edited.body.content, "experience").some((b) => b.sourceId === "invented" || b.item === "fake-job"));
  assert.equal(edited.body.content.sections[0].key, "certifications");
  // Unchanged Claude wording stays Claude's on a later save.
  const again = await call("PATCH", `/resumes/${id}`, { content: edited.body.content });
  assert.equal(bullets(again.body.content, "projects").find((b) => b.sourceId === "hub-pwa").by, "portfolio");

  assert.equal((await call("GET", `/resumes/${id}/pdf`)).status, 404);
  const pdf = await call("POST", `/resumes/${id}/pdf`);
  assert.equal(pdf.status, 200, JSON.stringify(pdf.body));
  assert.equal(pdf.body.resume.status, "made");
  assert.equal(pdf.body.resume.changedSincePdf, false);
  const file = await call("GET", `/resumes/${id}/pdf`);
  assert.equal(file.headers.get("content-type"), "application/pdf");
  assert.match(file.headers.get("content-disposition"), /attachment; filename="Sample Student - Maple Robotics - Backend Developer\.pdf"/);
  assert.equal(file.headers.get("cache-control"), "private, no-store");
  const { pages, text } = await pdfText(file.body);
  assert.equal(pages, 1);
  for (const expected of ["Sample Student", "Maple Robotics (sample)", "Software Developer Intern", "May 2026 – Aug 2026", "Built a Python ETL job used by 12 teams", "Relevant courses:", "Software Design"]) {
    assert.ok(text.includes(expected), `${expected} in PDF`);
  }
  assert.ok(!text.includes("City Library"), "unpicked items stay out");
  // A change after the PDF is noticed.
  await call("PATCH", `/resumes/${id}`, { title: "Maple backend v2" });
  assert.equal((await call("GET", `/resumes/${id}`)).body.resume.changedSincePdf, true);
  assert.deepEqual((await call("GET", `/resumes?applicationId=${app}`)).body.resumes.map((r) => r.title), ["Maple backend v2"]);

  // Deleting the application keeps the resume.
  await call("DELETE", `/applications/${app}`);
  assert.equal((await call("GET", `/resumes/${id}`)).body.resume.application, null);
  assert.equal((await call("GET", `/resumes/${id}/pdf`)).status, 200);

  const other = await createUser(database, { username: "other" });
  switchUser(other);
  assert.equal((await call("GET", `/resumes/${id}`)).status, 404);
  assert.equal((await call("GET", `/resumes/${id}/pdf`)).status, 404);
  assert.equal((await call("PATCH", `/resumes/${id}`, { title: "x" })).status, 404);
  assert.equal((await call("DELETE", `/resumes/${id}`)).status, 404);
  assert.deepEqual((await call("GET", "/resumes")).body.resumes, []);
});

test("too long for one page: no PDF, with bullets to drop first; Claude down or missing: everything included", async (t) => {
  const long = sample();
  for (let i = 0; i < 6; i += 1) {
    long.experience.push({ ...structuredClone(long.experience[0]), id: `extra-${i}`, bullets: long.experience[0].bullets.map((b) => ({ ...b, id: `${b.id}-${i}` })) });
  }
  const { call } = await setup(t, { picker: async () => { throw new PickError("Couldn't reach Claude to pick what fits."); }, portfolio: long });
  const made = await call("POST", "/resumes", { jobDescription: "Anything" });
  assert.equal(made.body.resume.pickedBy, "all");
  assert.match(made.body.notes[0], /Couldn't reach Claude.*Everything in your portfolio is included/);
  assert.equal(made.body.fit.fits, false);
  assert.ok(made.body.fit.overflowLines > 0);
  assert.equal(made.body.fit.trim.length, 5);
  const refused = await call("POST", `/resumes/${made.body.resume.id}/pdf`);
  assert.equal(refused.status, 422);
  assert.match(refused.body.error, /too long for one page/);

  const none = await setup(t, { picker: null });
  const all = await none.call("POST", "/resumes", { jobDescription: "Anything" });
  assert.match(all.body.notes[0], /Claude isn't set up/);
  assert.equal((await none.call("GET", "/resume-setup")).body.claude, false);
});

test("portfolio that doesn't match the format: the problems are shown", async (t) => {
  const error = Object.assign(new (require("../core/portfolio").PortfolioError)("Your portfolio data doesn't match the agreed format.", { status: 422, problems: ["experience[0].start must be YYYY-MM."] }));
  const { call } = await setup(t, { portfolio: error });
  const setupInfo = await call("GET", "/resume-setup");
  assert.deepEqual(setupInfo.body.portfolio, { ok: false, error: "Your portfolio data doesn't match the agreed format.", problems: ["experience[0].start must be YYYY-MM."] });
  const made = await call("POST", "/resumes", { jobDescription: "x" });
  assert.equal(made.status, 422);
  assert.deepEqual(made.body.problems, ["experience[0].start must be YYYY-MM."]);
});
