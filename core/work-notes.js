// Work notes: which contact a person note belongs to. Names compare ignoring
// capitals, accents and extra spaces.
//   - The note's name is a contact's full name, and only one contact has it: linked.
//   - The note's name is one word that is the first name of exactly one contact: linked.
//   - Two or more contacts fit: not linked; they are offered to pick from.
//   - No contact fits: not linked (checked again whenever notes or a contact load,
//     so a contact added or renamed later, here or in the sheet, links then).
// A contact that already has a note is never linked to a second one.

const nameKey = (name) => String(name ?? "")
  .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[\u2018\u2019]/g, "'")
  .replace(/\s+/g, " ").trim().toLowerCase();

const firstName = (name) => nameKey(name).split(" ")[0] || "";

// contacts: [{ id, name }] -> { match: contact | null, candidates: [contact] }
function matchContact(title, contacts) {
  const key = nameKey(title);
  if (!key) return { match: null, candidates: [] };
  const full = contacts.filter((contact) => nameKey(contact.name) === key);
  if (full.length === 1) return { match: full[0], candidates: [] };
  if (full.length > 1) return { match: null, candidates: full };
  if (key.includes(" ")) return { match: null, candidates: [] };
  const first = contacts.filter((contact) => firstName(contact.name) === key);
  if (first.length === 1) return { match: first[0], candidates: [] };
  return { match: null, candidates: first };
}

// Links every person note that isn't linked yet (and wasn't unlinked by hand)
// to its one matching contact. Returns how many were linked.
async function autoLinkNotes(db, userId) {
  const { rows: notes } = await db.query(
    `SELECT id::text AS id, title FROM work_notes
     WHERE user_id = $1 AND kind = 'person' AND contact_id IS NULL AND linked_by IS DISTINCT FROM 'none'`,
    [userId]
  );
  if (!notes.length) return 0;
  // Matched against every contact (so "only one Sarah" means only one); a match that
  // already has a note is left alone.
  const { rows: contacts } = await db.query(
    `SELECT c.id::text AS id, c.name,
            EXISTS (SELECT 1 FROM work_notes n WHERE n.user_id = c.user_id AND n.contact_id = c.id) AS has_note
     FROM work_contacts c WHERE c.user_id = $1`,
    [userId]
  );
  const taken = new Set(contacts.filter((contact) => contact.has_note).map((contact) => contact.id));
  let linked = 0;
  for (const note of notes) {
    const { match } = matchContact(note.title, contacts);
    if (!match || taken.has(match.id)) continue;
    const result = await db.query(
      `UPDATE work_notes SET contact_id = $3, linked_by = 'auto'
       WHERE id = $1 AND user_id = $2 AND contact_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM work_notes other WHERE other.user_id = $2 AND other.contact_id = $3)`,
      [note.id, userId, match.id]
    );
    if (result.rowCount) { taken.add(match.id); linked += 1; }
  }
  return linked;
}

module.exports = { autoLinkNotes, matchContact, nameKey };
