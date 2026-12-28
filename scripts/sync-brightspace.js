// Sync every account's saved Brightspace feed now (the server also does this hourly).
require("dotenv").config();

const { createDatabase } = require("../core/database");
const { createConnections, forEachUser } = require("../core/connections");
const { syncUserFeed } = require("../core/brightspace-sync");

async function main() {
  const database = createDatabase();
  const connections = createConnections({ database });
  try {
    const users = await connections.usersWith("brightspace");
    if (!users.length) console.log("No account has a Brightspace feed saved (Settings → Connections).");
    const results = await forEachUser(users, (user) => syncUserFeed({ database, connections, userId: user.id }));
    for (const { user, result, error } of results) {
      if (error) {
        console.error(`Brightspace sync failed for ${user.username}:`, error.message);
        process.exitCode = 1;
      } else {
        console.log(`Brightspace sync completed for ${user.username}.`, result);
      }
    }
  } finally {
    await database.close();
  }
}

main().catch((error) => {
  console.error("Brightspace sync failed:", error.message);
  process.exitCode = 1;
});
