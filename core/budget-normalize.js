// Budget text rules: removing long digit runs (account, card and reference numbers) and
// turning a bank description into a merchant key, so every visit to the same merchant
// matches one rule: "TIM HORTONS #1234 MONTREAL" and "TIM HORTONS #5678" are both
// "TIM HORTONS". The key is shown to the person, so they can see why rows matched.

const MAX_KEY = 100;
const MAX_DESCRIPTION = 200;

// Scotiabank pads card descriptions to 31 characters: the merchant in the first 25, then
// a cut-off city ("Montr", "Toron") or a phone fragment ("+1800").
const FIXED_WIDTH_NAME = 25;

// Card-network and payment-processor prefixes that say nothing about the merchant.
const PREFIXES = [
  /^(?:OPOS|APOS|FPOS|AIPS|IDP|POS)\s+/,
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

// The merchant key. { fixedWidth: true } for the bank's padded card descriptions.
function merchantKey(text, { fixedWidth = false } = {}) {
  let value = String(text ?? "");
  // (A row that starts with a long reference number isn't in that layout.)
  if (fixedWidth && value.length >= 30 && !/^\s*\d{8,}/.test(value)) value = value.slice(0, FIXED_WIDTH_NAME);
  value = stripLongDigits(value).toUpperCase().replace(/\s+/g, " ").trim();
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
  value = value.replace(/#\S*/g, " "); // store numbers: "#1234", "#9999QMONTR"
  let words = value.split(" ").map(withoutNumbers).filter(Boolean);
  while (words.length > 1 && LOCATIONS.has(words[words.length - 1].replace(/[^A-Z]/g, ""))) words.pop();
  value = words.join(" ")
    .replace(/[\s.,;:'"*_\-+/()]+$/g, "")
    .replace(/^[\s.,;:'"*_\-+/()]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return value.slice(0, MAX_KEY).trim();
}

module.exports = { MAX_DESCRIPTION, MAX_KEY, cleanDescription, merchantKey, stripLongDigits };
