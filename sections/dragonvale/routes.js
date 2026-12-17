// API routes for DragonVale, mounted at /api/dragonvale behind login.
// Steps 13–15 add the dragon database, my dragons and breeding.
const express = require("express");

function createRouter(_deps) { // _deps: { database }
  const router = express.Router();
  return router;
}

module.exports = { createRouter };
