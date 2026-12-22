// Work notes (/api/work/notes…): one main note and one note per person. App only:
// nothing here goes to the Google Sheet. Person notes link to a contact by name
// (core/work-notes.js); linked notes show on the contact's page.
const { autoLinkNotes, matchContact, nameKey } = require("../../core/work-notes");

const MAX_BODY = 50000;
const MAX_TITLE = 200;
const MAX_NOTES = 2000;
const PREVIEW = 140;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function idParam(value, label = "Note") {
  const text = String(value ?? "");
  if (!/^\d{1,18}$/.test(text)) throw httpError(400, `${label} ID is invalid.`);
  return text;
}

function titleParam(value) {
  if (typeof value !== "string") throw httpError(400, "Type the person's name.");
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (!cleaned) throw httpError(400, "Type the person's name.");
  if (cleaned.length > MAX_TITLE) throw httpError(400, `A name can be up to ${MAX_TITLE} characters.`);
  return cleaned;
}

// Kept as typed (only Windows line ends change), so saving while typing never
// moves the cursor or eats a space.
function bodyParam(value) {
  if (typeof value !== "string") throw httpError(400, "The note must be text.");
  const cleaned = value.replace(/\r\n?/g, "\n");
  if (cleaned.length > MAX_BODY) throw httpError(400, `A note can be up to ${MAX_BODY.toLocaleString("en")} characters.`);
  return cleaned;
}

const preview = (body) => {
  const line = body.split("\n").map((part) => part.trim()).find(Boolean) || "";
  return line.length > PREVIEW ? `${line.slice(0, PREVIEW - 1)}…` : line;
};

const contactBrief = (row) => (row.contact_id ? { id: row.contact_id, name: row.contact_name, company: row.contact_company || null } : null);

const NOTE_COLUMNS = `n.id::text AS id, n.title, n.body, n.linked_by, n.updated_at, n.contact_id::text AS contact_id,
  c.name AS contact_name, c.company AS contact_company`;

function registerNoteRoutes(router, { route }) {
  async function findNote(db, req, rawId = req.params.id) {
    const id = idParam(rawId);
    const { rows } = await db.query(
      `SELECT ${NOTE_COLUMNS} FROM work_notes n LEFT JOIN work_contacts c ON c.id = n.contact_id AND c.user_id = n.user_id
       WHERE n.id = $1 AND n.user_id = $2 AND n.kind = 'person'`,
      [id, req.user.id]
    );
    if (!rows.length) throw httpError(404, "That note isn't here anymore.");
    return rows[0];
  }

  async function contactsWithNotes(db, userId) {
    const { rows } = await db.query(
      `SELECT c.id::text AS id, c.name, c.company, n.id::text AS note_id, n.title AS note_title
       FROM work_contacts c LEFT JOIN work_notes n ON n.user_id = c.user_id AND n.contact_id = c.id
       WHERE c.user_id = $1 ORDER BY lower(c.name)`,
      [userId]
    );
    return rows;
  }

  async function notePayload(db, req, id) {
    await autoLinkNotes(db, req.user.id);
    const note = await findNote(db, req, id);
    const contacts = await contactsWithNotes(db, req.user.id);
    // Not linked: who fits the name (to pick from), and whether that person already has a note.
    let candidates = [];
    let takenBy = null;
    if (!note.contact_id) {
      const { match, candidates: several } = matchContact(note.title, contacts);
      const fits = match ? [match] : several;
      candidates = fits.filter((contact) => !contact.note_id).map(({ id: cid, name, company }) => ({ id: cid, name, company: company || null }));
      const taken = fits.find((contact) => contact.note_id);
      if (taken) takenBy = { contact: { id: taken.id, name: taken.name }, note: { id: taken.note_id, title: taken.note_title } };
    }
    return {
      note: {
        id: note.id,
        title: note.title,
        body: note.body,
        updatedAt: note.updated_at,
        linkedBy: note.linked_by,
        contact: contactBrief(note)
      },
      candidates,
      takenBy,
      // For "Link to…": contacts without a note of their own.
      contacts: contacts.filter((contact) => !contact.note_id).map(({ id: cid, name, company }) => ({ id: cid, name, company: company || null }))
    };
  }

  router.get("/notes", route(async (req, res, db) => {
    await autoLinkNotes(db, req.user.id);
    const [main, people, contacts] = await Promise.all([
      db.query("SELECT body, updated_at FROM work_notes WHERE user_id = $1 AND kind = 'main'", [req.user.id]),
      db.query(
        `SELECT ${NOTE_COLUMNS} FROM work_notes n LEFT JOIN work_contacts c ON c.id = n.contact_id AND c.user_id = n.user_id
         WHERE n.user_id = $1 AND n.kind = 'person' ORDER BY n.updated_at DESC, n.id DESC`,
        [req.user.id]
      ),
      db.query("SELECT name FROM work_contacts WHERE user_id = $1 ORDER BY lower(name)", [req.user.id])
    ]);
    res.json({
      main: { body: main.rows[0]?.body || "", updatedAt: main.rows[0]?.updated_at || null },
      people: people.rows.map((row) => ({
        id: row.id, title: row.title, preview: preview(row.body), updatedAt: row.updated_at, contact: contactBrief(row)
      })),
      contactNames: contacts.rows.map((row) => row.name)
    });
  }));

  router.put("/notes/main", route(async (req, res, db) => {
    const body = bodyParam(req.body?.body);
    const { rows } = await db.query(
      `INSERT INTO work_notes (user_id, kind, body) VALUES ($1, 'main', $2)
       ON CONFLICT (user_id) WHERE kind = 'main' DO UPDATE SET body = EXCLUDED.body, updated_at = NOW()
       RETURNING updated_at`,
      [req.user.id, body]
    );
    res.json({ updatedAt: rows[0].updated_at });
  }));

  // { title }: a new person note. A name that already has a note -> 409 with its id.
  router.post("/notes", route(async (req, res, db) => {
    const title = titleParam(req.body?.title);
    const existing = await db.query(
      "SELECT id::text AS id, title FROM work_notes WHERE user_id = $1 AND kind = 'person'",
      [req.user.id]
    );
    const same = existing.rows.find((row) => nameKey(row.title) === nameKey(title));
    if (same) return res.status(409).json({ error: `There's already a note for ${same.title}.`, noteId: same.id });
    if (existing.rows.length >= MAX_NOTES) throw httpError(400, `Up to ${MAX_NOTES} notes.`);
    const { rows } = await db.query(
      "INSERT INTO work_notes (user_id, kind, title) VALUES ($1, 'person', $2) RETURNING id::text AS id",
      [req.user.id, title]
    );
    return res.status(201).json(await notePayload(db, req, rows[0].id));
  }));

  router.get("/notes/:id", route(async (req, res, db) => {
    res.json(await notePayload(db, req, req.params.id));
  }));

  // { title?, body?, contactId? }: contactId links by hand; null unlinks for good.
  router.patch("/notes/:id", route(async (req, res, db) => {
    const note = await findNote(db, req);
    const sets = [];
    const values = [note.id, req.user.id];
    const set = (column, value) => { values.push(value); sets.push(`${column} = $${values.length}`); };
    const input = req.body || {};
    if (input.body !== undefined) set("body", bodyParam(input.body));
    if (input.title !== undefined) {
      const title = titleParam(input.title);
      if (nameKey(title) !== nameKey(note.title)) {
        const clash = await db.query(
          "SELECT title FROM work_notes WHERE user_id = $1 AND kind = 'person' AND id <> $2 AND lower(title) = lower($3)",
          [req.user.id, note.id, title]
        );
        if (clash.rows.length) throw httpError(409, `There's already a note for ${clash.rows[0].title}.`);
        // Renamed: a link made from the old name is worked out again.
        if (note.linked_by === "auto" && input.contactId === undefined) { set("contact_id", null); set("linked_by", null); }
      }
      set("title", title);
    }
    if (input.contactId !== undefined) {
      if (input.contactId === null) {
        set("contact_id", null);
        set("linked_by", "none");
      } else {
        const contactId = idParam(input.contactId, "Contact");
        const { rows } = await db.query(
          `SELECT c.name, n.title AS note_title FROM work_contacts c
           LEFT JOIN work_notes n ON n.user_id = c.user_id AND n.contact_id = c.id AND n.id <> $3
           WHERE c.id = $1 AND c.user_id = $2`,
          [contactId, req.user.id, note.id]
        );
        if (!rows.length) throw httpError(404, "That contact isn't here anymore.");
        if (rows[0].note_title) throw httpError(409, `${rows[0].name} already has a note: ${rows[0].note_title}.`);
        set("contact_id", contactId);
        set("linked_by", "user");
      }
    }
    if (sets.length) {
      await db.query(`UPDATE work_notes SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $1 AND user_id = $2`, values);
    }
    res.json(await notePayload(db, req, note.id));
  }));

  router.delete("/notes/:id", route(async (req, res, db) => {
    const note = await findNote(db, req);
    await db.query("DELETE FROM work_notes WHERE id = $1 AND user_id = $2 AND kind = 'person'", [note.id, req.user.id]);
    res.json({ ok: true });
  }));

  // The contact page: their note (after linking any that now match).
  return {
    async notesForContact(db, userId, contactId) {
      await autoLinkNotes(db, userId);
      const { rows } = await db.query(
        `SELECT id::text AS id, title, body, updated_at FROM work_notes
         WHERE user_id = $1 AND kind = 'person' AND contact_id = $2`,
        [userId, contactId]
      );
      return rows.map((row) => ({ id: row.id, title: row.title, body: row.body, updatedAt: row.updated_at }));
    }
  };
}

module.exports = { registerNoteRoutes };
