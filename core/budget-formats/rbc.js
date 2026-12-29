// RBC: not read yet. Its columns aren't known (no example export yet), so nothing is
// guessed: detect() never matches and an account can't be made with it.
const { BudgetCsvError } = require("../budget-csv");
const { merchantKey } = require("../budget-normalize");

function unsupported() {
  throw new BudgetCsvError("RBC exports aren't supported yet.");
}

module.exports = {
  id: "rbc",
  label: "RBC",
  available: false,
  header: null,
  detect: () => false,
  read: unsupported,
  key: (_bankKind, text) => merchantKey(text),
  parse: unsupported
};
