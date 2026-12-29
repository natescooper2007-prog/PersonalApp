// Budget: asks Claude which of the person's categories an unmatched merchant belongs to.
// Only the normalized merchant key, one amount per merchant and the person's category names
// are sent: no dates, descriptions, account details or anything else. Counted under the
// "budget" Claude counter by the caller (useClaude) before every call. Nothing is saved as a
// classification from here: core/budget-classify.js canAutoApply decides, and everything
// else is a suggestion the person confirms.
const { ANTHROPIC_API_VERSION, readAnthropicErrorDetails } = require("./syllabus");

const MAX_MERCHANTS = 60;

const SYSTEM_PROMPT = `You sort a person's purchases into their own budget categories.
You get merchant names (already shortened from bank text, so they can be cut off) with one purchase amount each, and the person's category names.
For each merchant, pick the single best category from the list, using the category names exactly as given.
Say "certain" only when the merchant is unmistakable and could only belong in that category; otherwise "unsure".
Set wellKnownChain to true only for a widely known chain or brand you recognize from its name; false for anything local, unclear or cut off.
Answer for every merchant, in the same order, using the merchant text exactly as given.`;

function suggestionSchema(categories) {
  return {
    type: "object",
    properties: {
      suggestions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            merchant: { type: "string" },
            category: { type: "string", enum: categories },
            certainty: { type: "string", enum: ["certain", "unsure"] },
            wellKnownChain: { type: "boolean" }
          },
          required: ["merchant", "category", "certainty", "wellKnownChain"],
          additionalProperties: false
        }
      }
    },
    required: ["suggestions"],
    additionalProperties: false
  };
}

// The exact message Claude gets (tests check nothing else goes in it).
function requestBody({ model, merchants, categories }) {
  const list = merchants.slice(0, MAX_MERCHANTS).map((merchant) => ({ merchant: merchant.key, amount: (merchant.amountCents / 100).toFixed(2) }));
  return {
    model,
    max_tokens: 4000,
    system: SYSTEM_PROMPT,
    output_config: { format: { type: "json_schema", schema: suggestionSchema(categories) } },
    messages: [{
      role: "user",
      content: `Categories: ${JSON.stringify(categories)}\nMerchants:\n${JSON.stringify(list)}`
    }]
  };
}

// Claude's answer -> only entries for merchants that were asked about, with a category
// that's one of theirs.
function checkSuggestions(answer, merchants, categories) {
  const asked = new Set(merchants.map((merchant) => merchant.key));
  const names = new Set(categories);
  const out = new Map();
  for (const item of Array.isArray(answer?.suggestions) ? answer.suggestions : []) {
    if (!item || !asked.has(item.merchant) || !names.has(item.category) || out.has(item.merchant)) continue;
    out.set(item.merchant, { category: item.category, certain: item.certainty === "certain", wellKnown: item.wellKnownChain === true });
  }
  return out;
}

function createBudgetSuggester({
  apiKey = process.env.ANTHROPIC_API_KEY,
  model = process.env.ANTHROPIC_MODEL,
  fetchImpl = globalThis.fetch,
  timeoutMs = 60000
} = {}) {
  if (!apiKey || !model) return null;
  // ({ merchants: [{ key, amountCents }], categories: [name] }) -> Map(key -> suggestion)
  return async function suggest({ merchants, categories }) {
    let response;
    try {
      response = await fetchImpl("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": ANTHROPIC_API_VERSION, "x-api-key": apiKey },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify(requestBody({ model, merchants, categories }))
      });
    } catch {
      throw Object.assign(new Error("Could not reach Claude for suggestions. Try again."), { status: 502 });
    }
    if (!response.ok) {
      const details = await readAnthropicErrorDetails(response, { apiKey, sourceText: "" });
      throw Object.assign(new Error(`Claude couldn't suggest categories (HTTP ${details.status}). Try again.`), { status: 502 });
    }
    try {
      const result = await response.json();
      const part = result.content?.find((item) => item.type === "text" && typeof item.text === "string");
      return checkSuggestions(JSON.parse(part.text), merchants, categories);
    } catch {
      throw Object.assign(new Error("Claude's suggestions couldn't be read. Try again."), { status: 502 });
    }
  };
}

module.exports = { MAX_MERCHANTS, SYSTEM_PROMPT, checkSuggestions, createBudgetSuggester, requestBody };
