// Cooking section: server-side module. See SPEC.md and core/sections.js.
const { createRouter } = require("./routes");

module.exports = {
  id: "cooking",
  title: "Cooking",
  icon: "cooking",
  placement: "tab",
  createRouter
};
