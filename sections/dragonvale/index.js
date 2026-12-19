// DragonVale section: server-side module. See SPEC.md and core/sections.js.
const { createRouter } = require("./routes");

module.exports = {
  id: "dragonvale",
  title: "DragonVale",
  icon: "dragon",
  placement: "more",
  // Sub-pages: /dragonvale/dragonarium[/<section>], /dragonvale/dragon/<id>,
  // /dragonvale/breeding, /rift, /pathways[/<id>], /available, /settings.
  subpages: true,
  createRouter
};
