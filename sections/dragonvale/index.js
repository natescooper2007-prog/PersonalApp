// DragonVale section: server-side module. See SPEC.md and core/sections.js.
const { createRouter } = require("./routes");

module.exports = {
  id: "dragonvale",
  title: "DragonVale",
  icon: "dragon",
  placement: "more",
  createRouter
};
