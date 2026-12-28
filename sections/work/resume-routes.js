// Work part 3: tailored resumes (/api/work/resume…). A resume is made in three steps:
// POST /resumes picks from a fresh copy of the portfolio (Claude, or everything when
// Claude isn't set up), the editor saves changes with PATCH (re-checked against the
// stored snapshot), and POST /resumes/:id/pdf makes and stores the one-page PDF.
const { PortfolioError, loadPortfolio } = require("../../core/portfolio");
const { ClaudeLimitError, useClaude } = require("../../core/claude-usage");
const { createConnections } = require("../../core/connections");
const { PickError, allContent, contentFromPick, createResumePicker, normalizeContent } = require("../../core/resume-pick");
const { measure, pdfText, renderPdf, resumeBlocks, trimSuggestions } = require("../../core/resume-pdf");

const MAX_RESUMES = 500;

function httpError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra });
}

function idParam(value, label = "Resume") {
  const text = String(value ?? "");
  if (!/^\d{1,18}$/.test(text)) throw httpError(400, `${label} ID is invalid.`);
  return text;
}

// portfolioLoader (tests): replaces loading each person's portfolio from their saved site.
function registerResumeRoutes(router, { database, route, picker = createResumePicker(), portfolioLoader = null }) {
  const connections = database ? createConnections({ database }) : null;
  // The person's own portfolio site (Settings → Connections), or the sample until they add one.
  async function portfolioFor(req) {
    if (portfolioLoader) return portfolioLoader();
    const connection = connections ? await connections.get(req.user.id, "portfolio") : null;
    return loadPortfolio(connection ? { url: connection.config.url, apiKey: connection.secret || "" } : {});
  }
  async function load(req) {
    try {
      return await portfolioFor(req);
    } catch (error) {
      if (error instanceof PortfolioError) throw httpError(error.status, error.message, { problems: error.problems });
      throw error;
    }
  }

  async function findApplication(db, req, value) {
    if (value === undefined || value === null || value === "") return null;
    const id = idParam(value, "Application");
    const { rows } = await db.query("SELECT id::text AS id, company, role, description FROM work_applications WHERE id = $1 AND user_id = $2", [id, req.user.id]);
    if (!rows.length) throw httpError(404, "That application isn't here anymore.");
    return rows[0];
  }

  const SUMMARY = `r.id::text AS id, r.title, r.status, r.picked_by, r.portfolio_source, r.pdf_made_at, r.updated_at, r.created_at,
    r.application_id::text AS application_id, a.company, a.role`;

  function summaryJson(row) {
    return {
      id: row.id,
      title: row.title,
      status: row.status,
      pickedBy: row.picked_by,
      source: row.portfolio_source,
      pdfMadeAt: row.pdf_made_at,
      changedSincePdf: Boolean(row.pdf_made_at) && new Date(row.updated_at) > new Date(row.pdf_made_at),
      updatedAt: row.updated_at,
      application: row.application_id ? { id: row.application_id, company: row.company, role: row.role } : null
    };
  }

  async function findResume(db, req, raw = req.params.id) {
    const id = idParam(raw);
    const { rows } = await db.query(
      `SELECT ${SUMMARY}, r.job_description, r.portfolio_snapshot, r.content
       FROM work_resumes r LEFT JOIN work_applications a ON a.id = r.application_id AND a.user_id = r.user_id
       WHERE r.id = $1 AND r.user_id = $2`,
      [id, req.user.id]
    );
    if (!rows.length) throw httpError(404, "That resume isn't here anymore.");
    return rows[0];
  }

  // Everything the editor needs: content, labels for each portfolio item, the printed
  // preview and whether it fits.
  function detailJson(row, notes = []) {
    const portfolio = row.portfolio_snapshot;
    const blocks = resumeBlocks(row.content, portfolio);
    const fit = measure(blocks);
    return {
      resume: { ...summaryJson(row), jobDescription: row.job_description },
      content: row.content,
      portfolio: {
        name: portfolio.profile.name,
        items: Object.fromEntries([
          ...portfolio.education.map((e) => [e.id, { title: e.school, sub: [e.degree, e.field].filter(Boolean).join(", ") }]),
          ...portfolio.experience.map((e) => [e.id, { title: e.organization, sub: e.title }]),
          ...portfolio.projects.map((p) => [p.id, { title: p.name, sub: p.role || "" }]),
          ...portfolio.awards.map((a) => [a.id, { title: a.name, sub: a.issuer || "" }]),
          ...portfolio.certifications.map((c) => [c.id, { title: c.name, sub: c.issuer || "" }])
        ])
      },
      preview: blocks,
      fit: { ...fit, trim: fit.fits ? [] : trimSuggestions(row.content) },
      notes
    };
  }

  router.get("/resume-setup", route(async (req, res) => {
    let portfolio = null;
    let problems = [];
    let error = null;
    try {
      portfolio = await portfolioFor(req);
    } catch (failure) {
      if (!(failure instanceof PortfolioError)) throw failure;
      error = failure.message;
      problems = failure.problems;
    }
    res.json({
      claude: Boolean(picker),
      portfolio: portfolio
        ? {
          ok: true,
          source: portfolio.source,
          name: portfolio.portfolio.profile.name,
          counts: {
            experience: portfolio.portfolio.experience.length,
            projects: portfolio.portfolio.projects.length,
            skills: portfolio.portfolio.skills.length
          }
        }
        : { ok: false, error, problems }
    });
  }));

  router.get("/resumes", route(async (req, res, db) => {
    const appFilter = req.query.applicationId ? idParam(req.query.applicationId, "Application") : null;
    const { rows } = await db.query(
      `SELECT ${SUMMARY} FROM work_resumes r LEFT JOIN work_applications a ON a.id = r.application_id AND a.user_id = r.user_id
       WHERE r.user_id = $1 AND ($2::bigint IS NULL OR r.application_id = $2) ORDER BY r.updated_at DESC, r.id DESC LIMIT 200`,
      [req.user.id, appFilter]
    );
    res.json({ resumes: rows.map(summaryJson) });
  }));

  router.post("/resumes", route(async (req, res, db) => {
    const app = await findApplication(db, req, req.body?.applicationId);
    const typed = typeof req.body?.jobDescription === "string" ? req.body.jobDescription.replace(/\r\n/g, "\n").trim() : "";
    const jobDescription = (typed || app?.description || "").slice(0, 50000);
    if (!jobDescription) throw httpError(400, "Paste the job description first.");
    const count = await db.query("SELECT COUNT(*)::int AS n FROM work_resumes WHERE user_id = $1", [req.user.id]);
    if (count.rows[0].n >= MAX_RESUMES) throw httpError(400, `Up to ${MAX_RESUMES} resumes. Delete old ones first.`);
    const { portfolio, source } = await load(req);
    const notes = [];
    let content;
    let pickedBy = "claude";
    if (!picker) {
      content = allContent(portfolio);
      pickedBy = "all";
      notes.push("Claude isn't set up on the server, so everything in your portfolio is included. Turn off what doesn't fit.");
    } else {
      try {
        await useClaude(db, req.user.id, "resume");
        const result = contentFromPick(portfolio, await picker({ portfolio, jobDescription }));
        content = result.content;
        notes.push(...result.notes);
      } catch (error) {
        if (!(error instanceof PickError) && !(error instanceof ClaudeLimitError)) throw error;
        content = allContent(portfolio);
        pickedBy = "all";
        notes.push(`${error.message} Everything in your portfolio is included instead; turn off what doesn't fit, or try again.`);
      }
    }
    const title = (typeof req.body?.title === "string" && req.body.title.trim())
      || (app ? `${app.role} at ${app.company}` : `Resume ${req.today().date}`);
    const { rows } = await db.query(
      `INSERT INTO work_resumes (user_id, application_id, title, job_description, portfolio_source, portfolio_snapshot, content, picked_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id::text AS id`,
      [req.user.id, app?.id || null, title.slice(0, 200), jobDescription, source, JSON.stringify(portfolio), JSON.stringify(content), pickedBy]
    );
    res.status(201).json(detailJson(await findResume(db, req, rows[0].id), notes));
  }));

  router.get("/resumes/:id", route(async (req, res, db) => {
    res.json(detailJson(await findResume(db, req)));
  }));

  router.patch("/resumes/:id", route(async (req, res, db) => {
    const row = await findResume(db, req);
    const sets = [];
    const values = [];
    if (req.body?.content !== undefined) {
      if (!req.body.content || typeof req.body.content !== "object") throw httpError(400, "Content is invalid.");
      values.push(JSON.stringify(normalizeContent(row.portfolio_snapshot, req.body.content, row.content)));
      sets.push(`content = $${values.length + 2}`);
    }
    if (req.body?.title !== undefined) {
      const title = typeof req.body.title === "string" ? req.body.title.replace(/\s+/g, " ").trim() : "";
      if (!title || title.length > 200) throw httpError(400, "Title must be 1 to 200 characters.");
      values.push(title);
      sets.push(`title = $${values.length + 2}`);
    }
    if (sets.length) {
      await db.query(`UPDATE work_resumes SET ${sets.join(", ")}, updated_at = clock_timestamp() WHERE id = $1 AND user_id = $2`, [row.id, req.user.id, ...values]);
    }
    res.json(detailJson(await findResume(db, req)));
  }));

  router.post("/resumes/:id/pdf", route(async (req, res, db) => {
    const row = await findResume(db, req);
    const blocks = resumeBlocks(row.content, row.portfolio_snapshot);
    const fit = measure(blocks);
    if (!fit.fits) {
      return res.status(422).json({ error: `It's about ${fit.overflowLines} line${fit.overflowLines === 1 ? "" : "s"} too long for one page. Turn off a bullet or two first.`, fit: { ...fit, trim: trimSuggestions(row.content) } });
    }
    const pdf = await renderPdf(blocks, fit.style, { title: `${row.portfolio_snapshot.profile.name} resume - ${row.title}`, author: row.portfolio_snapshot.profile.name });
    await db.query(
      "UPDATE work_resumes SET pdf = $3, pdf_made_at = clock_timestamp(), updated_at = clock_timestamp(), status = 'made' WHERE id = $1 AND user_id = $2",
      [row.id, req.user.id, pdf]
    );
    // Same instant for both, so it isn't "changed since".
    await db.query("UPDATE work_resumes SET updated_at = pdf_made_at WHERE id = $1 AND user_id = $2", [row.id, req.user.id]);
    res.json(detailJson(await findResume(db, req)));
  }));

  router.get("/resumes/:id/pdf", route(async (req, res, db) => {
    const id = idParam(req.params.id);
    const { rows } = await db.query(
      `SELECT r.pdf, r.title, r.portfolio_snapshot->'profile'->>'name' AS name, a.company, a.role
       FROM work_resumes r LEFT JOIN work_applications a ON a.id = r.application_id AND a.user_id = r.user_id
       WHERE r.id = $1 AND r.user_id = $2`,
      [id, req.user.id]
    );
    if (!rows.length) throw httpError(404, "That resume isn't here anymore.");
    if (!rows[0].pdf) throw httpError(404, "No PDF has been made for this resume yet.");
    const { name, company, role, title } = rows[0];
    const parts = company ? [name, company, role] : [name, title];
    const filename = `${parts.map((part) => pdfText(part).replace(/[\\/:*?"<>|]+/g, "")).filter(Boolean).join(" - ").slice(0, 150) || "Resume"}.pdf`;
    const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
    res.setHeader("Content-Type", "application/pdf");
    res.set("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.set("Cache-Control", "private, no-store");
    res.end(rows[0].pdf);
  }));

  router.delete("/resumes/:id", route(async (req, res, db) => {
    const id = idParam(req.params.id);
    const { rowCount } = await db.query("DELETE FROM work_resumes WHERE id = $1 AND user_id = $2", [id, req.user.id]);
    if (!rowCount) throw httpError(404, "That resume isn't here anymore.");
    res.json({ ok: true });
  }));
}

module.exports = { registerResumeRoutes };
