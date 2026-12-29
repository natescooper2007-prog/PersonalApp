// Budget text rules: removing long digit runs (account, card and reference numbers) and
// turning a bank description into a merchant key, so every visit to the same merchant
// matches one rule: "TIM HORTONS #1234 MONTREAL" and "TIM HORTONS #5678" are both
// "TIM HORTONS". The key is shown to the person, so they can see why rows matched.

// Bump when a change below gives different keys for the same text: existing rows are
// recomputed from their saved merchant text, and saved rules follow (core/budget-rekey.js).
//   1  migration 035
//   2  card names cut to 15 characters; Uber services; booking codes after a slash
//   3  Steam purchases ("Wl *Steam Purchase", "Steam Purchase") are one key, STEAM
//   4  Scotiabank Visa names (same cut, no card prefix); PRESTO ("Pres/…", "presto fare/…");
//      "uberone ca/uberonememb" -> UBER ONE
const KEY_VERSION = 4;

const MAX_KEY = 100;
const MAX_DESCRIPTION = 200;

// Scotiabank pads card descriptions to 31 characters: 25 for the merchant, then a cut-off
// city ("Montr", "Toron"), which can run straight into the name ("...Ubertriptoron").
// The merchant's own name is cut again at a length that depends on the card prefix:
// 15 characters after "Apos ", 20 after "Opos " or "Fpos ", 25 with no prefix (older rows).
// So the name is always cut to the shortest, 15, and every form of a store gives one key:
// "Apos Marche Ave Du P", "Fpos Marche Ave Du Parc 2montr" -> "MARCHE AVE DU P".
const FIXED_WIDTH_NAME = 25;
const CARD_NAME = 15;
const CARD_PREFIX = /^(?:OPOS|APOS|FPOS|AIPS|IDP|POS)\s+/i;

// Names read before the cut. Uber services share one name, so the service stays in the key;
// Steam comes with and without the processor's "Wl *", which would leave "STEAM PURCH" and
// "STEAM PURCHASE" after the cut.
const SERVICES = [
  [/^(?:WL\s?\*\s?)?STEAM PURCHASE\b/, "STEAM"],
  [/^UBER CANADA\/UBERTRIP/, "UBER TRIP"],
  [/^UBER CANADA\/UBEREATS/, "UBER EATS"],
  [/^UBER CANADA\/UBERONE/, "UBER ONE"],
  [/^UBERONE CA\/UBERONE/, "UBER ONE"], // the Visa's form of the membership
  // Presto fares: "Apos Pres/Sskqnvqmzv" on chequing, "presto fare/9999" on the Visa.
  [/^PRES(?:TO(?: FARE)?)?(?:\/|$)/, "PRESTO"]
];

// Merchants that add a booking code after a slash ("Via Rail/E4xc2z"; Presto is a service above).
const CODE_AFTER_SLASH = /^(VIA RAIL)\/\S*/;

// Card-network and payment-processor prefixes that say nothing about the merchant.
const PREFIXES = [
  CARD_PREFIX,
  /^\d+\.\d{2}\s+/, // a foreign-currency amount before the name: "Opos 12.34 Draftkings"
  /^(?:SQ|WL|PP|PAYPAL|SP|TST|FS|DD)\s?[*-]\s?/,
  /^SP\s+/
];

// Location words left at the end once the store number is gone. Short, well-known ones only.
const LOCATIONS = new Set([
  "MONTREAL", "MONTR", "MTL", "TORONTO", "TORON", "ITORON", "TOR", "QC", "QUEBEC", "ON", "ONT", "CA", "CAN", "CANADA",
  "ETOBI", "ETOBICOKE", "MISSI", "MISSISSAUGA", "LAVAL", "LONGUEUIL", "VERDUN", "OTTAWA", "HALIF", "HALIFAX",
  "VANCOUVER", "VANCO", "CALGARY", "CALGA", "QMONTR", "QCMONTR"
]);

// Every run of 8 or more digits removed (with what's left tidied), never stored.
function stripLongDigits(text) {
  return String(text ?? "").replace(/\d{8,}/g, " ");
}

// The bank's merchant text as saved for recomputing keys: each long digit run becomes the
// same number of "#", so the fixed-width layout is kept and no number is.
function maskLongDigits(text) {
  return String(text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\d{8,}/g, (run) => "#".repeat(run.length)).slice(0, MAX_DESCRIPTION);
}

// What's saved as the description: long digit runs gone, spaces collapsed.
function cleanDescription(text) {
  return stripLongDigits(text).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_DESCRIPTION);
}

// One word with digits in it: keep the parts without digits ("COINAMATIC-3610" -> "COINAMATIC",
// "RAIL/99W99M" -> "RAIL"); a word that is all store number goes.
function withoutNumbers(word) {
  if (!/\d/.test(word)) return word;
  return word.split(/([-/+_#])/)
    .filter((part, index, parts) => !/\d/.test(part) && !(/^[-/+_#]$/.test(part) && (index === 0 || index === parts.length - 1)))
    .join("")
    .replace(/^[-/+_#]+|[-/+_#]+$/g, "")
    .replace(/([-/+_#])[-/+_#]+/g, "$1");
}

function stripPrefixes(value) {
  for (let again = true; again;) {
    again = false;
    for (const prefix of PREFIXES) {
      const next = value.replace(prefix, "");
      if (next !== value) {
        value = next.trim();
        again = true;
      }
    }
  }
  return value;
}

// The merchant key. { fixedWidth: true } for the bank's padded card descriptions.
function merchantKey(text, { fixedWidth = false } = {}) {
  let value = maskLongDigits(text);
  // (A row that starts with a long reference number isn't in that layout.)
  if (fixedWidth && value.length >= 30 && !/^\s*#{8,}/.test(value)) value = value.slice(0, FIXED_WIDTH_NAME);
  value = stripLongDigits(value).toUpperCase().replace(/\s+/g, " ").trim();
  if (fixedWidth) {
    const name = value.replace(CARD_PREFIX, "").replace(/^#{8,}\s*/, ""); // a leading reference number
    const service = SERVICES.find(([pattern]) => pattern.test(name));
    if (service) return service[1];
    // (A foreign-currency amount before the name isn't in that layout: "Opos 12.34 Sp The Horse".)
    if (!/^\d+\.\d{2}\s/.test(name)) value = name.slice(0, CARD_NAME);
  }
  value = stripPrefixes(value)
    .replace(CODE_AFTER_SLASH, "$1")
    .replace(/\s*\*\s*/g, "*")
    .replace(/#\S*/g, " "); // store numbers: "#1234", "#9999QMONTR"
  let words = value.split(" ").map(withoutNumbers).filter(Boolean);
  while (words.length > 1 && LOCATIONS.has(words[words.length - 1].replace(/[^A-Z]/g, ""))) words.pop();
  value = words.join(" ")
    .replace(/[\s.,;:'"*_\-+/()]+$/g, "")
    .replace(/^[\s.,;:'"*_\-+/()]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return value.slice(0, MAX_KEY).trim();
}

module.exports = { KEY_VERSION, MAX_DESCRIPTION, MAX_KEY, cleanDescription, maskLongDigits, merchantKey, stripLongDigits };
