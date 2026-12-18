require("dotenv").config();

const { createDatabase } = require("../core/database");
const { safeErrorMessage, syncBrightspaceFeed } = require("../core/brightspace-sync");

async function main() {
  const feedUrl = process.env.BRIGHTSPACE_FEED_URL;
  if (!feedUrl) {
    console.error("Brightspace sync failed: BRIGHTSPACE_FEED_URL is required.");
    process.exitCode = 1;
    return;
  }
  const database = createDatabase();
  try {
    const result = await syncBrightspaceFeed({ database, feedUrl });
    console.log("Brightspace sync completed.", result);
  } catch (error) {
    console.error("Brightspace sync failed:", safeErrorMessage(error, feedUrl));
    process.exitCode = 1;
  } finally {
    await database.close();
  }
}

main();
