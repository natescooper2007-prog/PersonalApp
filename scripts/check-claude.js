const {
  ANTHROPIC_API_VERSION,
  readAnthropicErrorDetails
} = require("../core/syllabus");

async function checkClaude({
  apiKey = process.env.ANTHROPIC_API_KEY,
  model = process.env.ANTHROPIC_MODEL,
  fetchImpl = globalThis.fetch,
  logger = console
} = {}) {
  if (!apiKey) {
    logger.error("Claude API check failed: set ANTHROPIC_API_KEY.");
    return false;
  }
  if (!model) {
    logger.error("Claude API check failed: set ANTHROPIC_MODEL.");
    return false;
  }

  let response;
  try {
    response = await fetchImpl("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": ANTHROPIC_API_VERSION,
        "x-api-key": apiKey
      },
      signal: AbortSignal.timeout(30000),
      body: JSON.stringify({
        model,
        max_tokens: 16,
        messages: [{ role: "user", content: "Reply with exactly the word OK." }]
      })
    });
  } catch {
    logger.error("Claude API check failed: could not reach the Anthropic API.");
    return false;
  }

  if (!response.ok) {
    const details = await readAnthropicErrorDetails(response, { apiKey });
    logger.error(
      `Claude API check failed (HTTP ${details.status}): ${details.type}: ${details.message}`
    );
    return false;
  }

  logger.info(`Claude API check succeeded with model ${model}.`);
  return true;
}

if (require.main === module) {
  require("dotenv").config();
  checkClaude().then((success) => {
    if (!success) process.exitCode = 1;
  }).catch(() => {
    console.error("Claude API check failed unexpectedly.");
    process.exitCode = 1;
  });
}

module.exports = { checkClaude };
