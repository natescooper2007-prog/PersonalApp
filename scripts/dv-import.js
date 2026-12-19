// Imports (or refreshes) the shared DragonVale facts from the wiki: the same as
// the Refresh from wiki button. Prints counts and differences, never secrets.
require("dotenv").config();

const { createDatabase } = require("../core/database");
const { runImport } = require("../core/dragonvale-import");

function summary(report) {
  const lines = [`Counts: ${JSON.stringify(report.counts)}`];
  if (report.seededFromSheet) lines.push(`Wiki unavailable (${report.wikiError}); sections were seeded from data/dragonarium-sections.csv.`);
  if (report.revisions) lines.push(`Wiki revisions: ${JSON.stringify(report.revisions)}`);
  if (report.newDragons?.length) lines.push(`New dragons: ${report.newDragons.join(", ")}`);
  if (report.noLongerOnWiki?.length) lines.push(`No longer on the wiki: ${report.noLongerOnWiki.join(", ")}`);
  const sheet = report.sheet;
  if (sheet) {
    const sections = sheet.sections.map((entry) => {
      const parts = [];
      if (entry.onlyInWiki.length) parts.push(`only on the wiki: ${entry.onlyInWiki.join(", ")}`);
      if (entry.onlyInSheet.length) parts.push(`only in your sheet: ${entry.onlyInSheet.join(", ")}`);
      if (entry.orderDiffers) parts.push("order differs");
      if (entry.categorySheet) parts.push(`category ${entry.categorySheet} (sheet) vs ${entry.categoryWiki} (wiki)`);
      return `  ${entry.section}: ${parts.join("; ")}`;
    });
    lines.push(`Sheet check: ${sections.length ? "differences:" : "matches the wiki."}`, ...sections);
    if (sheet.sectionsOnlyInSheet.length) lines.push(`  Sections only in your sheet: ${sheet.sectionsOnlyInSheet.join(", ")}`);
    if (sheet.sectionsOnlyInWiki.length) lines.push(`  Sections only on the wiki: ${sheet.sectionsOnlyInWiki.join(", ")}`);
    if (sheet.sectionOrderDiffers) lines.push("  Section order differs.");
  }
  for (const [key, label] of [
    ["unmatchedNames", "Names not matched"], ["unknownSectionDragons", "Section dragons not in Data:Dragons"],
    ["unknownRequiredDragons", "Required parents not in Data:Dragons"], ["hintsWithoutDragon", "Hints for unknown dragons"],
    ["badDates", "Dates not understood"], ["nameFixesUnused", "Name fixes no longer needed"], ["nameFixesBadTarget", "Name fixes pointing at unknown dragons"]
  ]) {
    if (report[key]?.length) lines.push(`${label}: ${JSON.stringify(report[key])}`);
  }
  if (report.nameFixesApplied?.length) lines.push(`Name fixes applied: ${report.nameFixesApplied.length}`);
  const sectionFixes = report.sectionFixes;
  if (sectionFixes) {
    const list = (entries) => entries.map((entry) => `${entry.dragon} in ${entry.section}`).join(", ");
    if (sectionFixes.applied.length) lines.push(`Section fixes applied: ${list(sectionFixes.applied)}`);
    if (sectionFixes.alreadyOnWiki.length) lines.push(`Section fixes the wiki now has itself: ${list(sectionFixes.alreadyOnWiki)}`);
    if (sectionFixes.unknown.length) lines.push(`Section fixes not matched: ${list(sectionFixes.unknown)}`);
  }
  if (report.wikiPages) {
    lines.push(`Wiki pages checked: ${report.wikiPages.checked}, not found: ${report.wikiPages.missing.length ? report.wikiPages.missing.join(", ") : "none"}`);
    if (report.wikiPages.error) lines.push(`Wiki page check failed: ${report.wikiPages.error}`);
  }
  return lines.join("\n");
}

async function main() {
  const database = createDatabase();
  try {
    const result = await runImport({ database });
    if (!result.ok) {
      console.error(`DragonVale import failed: ${result.error}`);
      process.exitCode = 1;
      return;
    }
    console.log(`DragonVale import finished (source: ${result.source}).\n${summary(result.report)}`);
  } finally {
    await database.close();
  }
}

main().catch((error) => {
  console.error("DragonVale import failed:", error.message);
  process.exitCode = 1;
});
