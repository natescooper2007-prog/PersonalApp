// API routes for School, mounted at /api/school behind login.
// Step 4 adds courses and deadlines; steps 5–8 add the sync sources.
const express = require("express");

function createRouter(_deps) { // _deps: { database }
  const router = express.Router();
  return router;
}

module.exports = { createRouter };
