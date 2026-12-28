// Create an account from the command line (others join with an invite from the
// Admin page), or reset a password.
//   npm run user:create -- <username> [--time-zone America/Toronto] [--member]
//   npm run user:create -- <username> --reset-password
// Uses whichever database DATABASE_URL points to.
require("dotenv").config();

const readline = require("node:readline");
const { createDatabase } = require("../core/database");
const { createUserStore } = require("../core/user-store");
const { grantDefaults } = require("../core/feature-access");
const { hashPassword, validateCredentials } = require("../core/auth");
const { isValidTimeZone } = require("../core/time");

function parseArgs(argv) {
  const options = { timeZone: "America/Toronto", resetPassword: false, username: null, role: "owner" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--time-zone") options.timeZone = argv[(i += 1)];
    else if (arg === "--reset-password") options.resetPassword = true;
    else if (arg === "--member") options.role = "member";
    else if (!arg.startsWith("--") && !options.username) options.username = arg.trim().toLowerCase();
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (text) => {
      if (text.includes(question)) rl.output.write(text);
    };
    rl.question(question, (answer) => {
      rl.output.write("\n");
      rl.close();
      resolve(answer);
    });
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.username) {
    throw new Error("Usage: npm run user:create -- <username> [--time-zone Area/City] [--member] [--reset-password]");
  }
  if (!isValidTimeZone(options.timeZone)) {
    throw new Error(`Unknown time zone "${options.timeZone}". Use an IANA name like America/Toronto.`);
  }

  const password = await askHidden("Password (10+ characters): ");
  const problem = validateCredentials(options.username, password);
  if (problem) throw new Error(problem);
  if ((await askHidden("Repeat password: ")) !== password) {
    throw new Error("Passwords don't match.");
  }

  const database = createDatabase();
  try {
    const store = createUserStore(database);
    const passwordHash = await hashPassword(password);
    if (options.resetPassword) {
      if (!(await store.setPassword(options.username, passwordHash))) {
        throw new Error(`No user named ${options.username}.`);
      }
      console.log(`Password reset for ${options.username}; existing sessions were logged out.`);
    } else {
      const user = await store.createUser({
        username: options.username,
        passwordHash,
        timeZone: options.timeZone,
        role: options.role
      });
      // Members start with each feature's default, like an invite; owners get everything.
      if (user.role !== "owner") await grantDefaults(database, user.id);
      console.log(`Created ${user.username} (${user.role}, time zone ${user.time_zone}).`);
    }
  } catch (error) {
    if (error.code === "23505") throw new Error("That username already exists. Use --reset-password to change its password.");
    if (error.code === "42P01") throw new Error("Tables are missing. Run npm run migrate first.");
    throw error;
  } finally {
    await database.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
