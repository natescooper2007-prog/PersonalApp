// Work section: server-side module. Part 1 is networking contacts, synced with
// the Google Sheet. See core/work-sync.js and core/sections.js.
const { createRouter } = require("./routes");

module.exports = {
  id: "work",
  title: "Work",
  icon: "briefcase",
  placement: "more",
  // Sub-pages: /work/contacts, /work/contacts/new, /work/contacts/<id>, /work/setup.
  subpages: true,
  createRouter
};
