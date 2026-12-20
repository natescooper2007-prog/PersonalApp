// The one-page resume PDF: content + the portfolio snapshot -> blocks -> pdfkit.
// Single column, Helvetica (a PDF standard font), real text, no tables or images,
// so applicant tracking systems can read it. Every name, title, employer, date and
// link here comes from the portfolio snapshot; bullet text comes from the checked
// content. The same layout is used to measure whether it fits on one page.
const PDFDocument = require("pdfkit");
const { SECTIONS, indexPortfolio } = require("./resume-pick");

const PAGE = { width: 612, height: 792 }; // US Letter, in points
// Tried in order until one fits; the last is as tight as it gets.
const STYLES = [
  { body: 10.5, margin: 43, gap: 1.6, section: 8 },
  { body: 10.25, margin: 40, gap: 1.2, section: 7 },
  { body: 10, margin: 36, gap: 0.8, section: 6 }
];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// The standard fonts use WinAnsi: replace what it can't show.
const REPLACE = { "\u2192": "->", "\u2190": "<-", "\u2264": "<=", "\u2265": ">=", "\u00d7": "x", "\u2212": "-", "\u2011": "-", "\u00a0": " ", "\u2009": " ", "\u202f": " " };
const WIN_ANSI_EXTRA = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
function pdfText(value) {
  return [...String(value ?? "")].map((ch) => {
    if (REPLACE[ch]) return REPLACE[ch];
    const code = ch.codePointAt(0);
    if ((code >= 32 && code <= 126) || (code >= 160 && code <= 255) || WIN_ANSI_EXTRA.includes(ch)) return ch;
    return "";
  }).join("").replace(/\s+/g, " ").trim();
}

function month(value) {
  if (!value) return "";
  const [y, m] = value.split("-").map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}
function range(start, end, { expected = false, present = true } = {}) {
  const to = end ? `${month(end)}${expected ? " (expected)" : ""}` : present ? "Present" : "";
  if (!start) return to;
  return to ? `${month(start)} – ${to}` : month(start);
}
const bareUrl = (url) => String(url || "").replace(/^https?:\/\//i, "").replace(/\/$/, "");

// Content -> what's printed, in order.
function resumeBlocks(content, portfolio) {
  const index = indexPortfolio(portfolio);
  const { profile } = portfolio;
  const blocks = [{
    type: "header",
    name: profile.name,
    contact: [profile.email, profile.phone, profile.location].filter(Boolean).join("  |  "),
    links: profile.links.map((link) => bareUrl(link.url)).join("  |  ")
  }];
  const title = Object.fromEntries(SECTIONS);
  for (const section of content.sections) {
    if (!section.include) continue;
    if (section.key === "skills") {
      const chosen = section.skills.filter((s) => s.include).map((s) => s.name);
      if (!chosen.length) continue;
      const category = new Map(portfolio.skills.map((s) => [s.name, s.category || "Other"]));
      const groups = new Map();
      for (const name of chosen) {
        const key = category.get(name) || "Other";
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(name);
      }
      blocks.push({ type: "section", title: title.skills });
      for (const [label, names] of groups) blocks.push({ type: "line", label: `${label}:`, text: names.join(", ") });
      continue;
    }
    const items = section.items.filter((item) => item.include && index.get(item.id)?.section === section.key);
    if (!items.length) continue;
    blocks.push({ type: "section", title: title[section.key] });
    for (const picked of items) {
      const { item } = index.get(picked.id);
      const bullets = picked.bullets.filter((b) => b.include).map((b) => ({ type: "bullet", text: b.text }));
      if (section.key === "education") {
        blocks.push({
          type: "entry",
          title: item.school,
          right: range(item.start, item.end, { expected: item.endIsExpected }),
          sub: [[item.degree, item.field].filter(Boolean).join(", "), item.gpa ? `GPA ${item.gpa}` : null].filter(Boolean).join("  |  "),
          subRight: item.location || ""
        });
        const courses = (picked.courses || []).filter((c) => c.include).map((c) => c.name);
        if (courses.length) blocks.push({ type: "line", label: "Relevant courses:", text: courses.join(", ") });
        blocks.push(...bullets);
      } else if (section.key === "experience") {
        blocks.push({ type: "entry", title: item.organization, right: range(item.start, item.end), sub: item.title, subRight: item.location || "" });
        blocks.push(...bullets);
      } else if (section.key === "projects") {
        blocks.push({
          type: "entry",
          title: item.name,
          right: range(item.start, item.end),
          sub: [item.role, item.skills.join(", ")].filter(Boolean).join("  |  "),
          subRight: bareUrl(item.url || item.repoUrl)
        });
        blocks.push(...bullets);
      } else {
        blocks.push({ type: "line", label: `${item.name}`, text: [item.issuer, month(item.date)].filter(Boolean).join(", "), separator: true });
      }
    }
  }
  return blocks.map((block) => Object.fromEntries(Object.entries(block).map(([key, value]) => [key, typeof value === "string" ? pdfText(value) : value])));
}

// Draws the blocks from the top; returns the y where the content ends.
function draw(doc, blocks, style) {
  const left = style.margin;
  const width = PAGE.width - style.margin * 2;
  const lineGap = style.gap;
  let y = style.margin;
  const textHeight = (text, font, size, w) => { doc.font(font).fontSize(size); return doc.heightOfString(text || " ", { width: w, lineGap }); };
  const row = (leftText, rightText, font, rightFont, size) => {
    doc.font(rightFont).fontSize(size);
    const rightWidth = rightText ? doc.widthOfString(rightText) + 2 : 0;
    const leftWidth = width - rightWidth - (rightText ? 10 : 0);
    const h = Math.max(textHeight(leftText, font, size, leftWidth), rightText ? textHeight(rightText, rightFont, size, rightWidth) : 0);
    doc.font(font).fontSize(size).text(leftText, left, y, { width: leftWidth, lineGap });
    if (rightText) doc.font(rightFont).fontSize(size).text(rightText, left + width - rightWidth, y, { width: rightWidth, align: "right", lineGap });
    y += h;
  };
  let first = true;
  for (const block of blocks) {
    if (block.type === "header") {
      doc.font("Helvetica-Bold").fontSize(style.body + 8).text(block.name, left, y, { width, align: "center" });
      y += doc.heightOfString(block.name, { width }) + 1;
      for (const line of [block.contact, block.links].filter(Boolean)) {
        doc.font("Helvetica").fontSize(style.body - 1).text(line, left, y, { width, align: "center", lineGap });
        y += doc.heightOfString(line, { width, lineGap });
      }
    } else if (block.type === "section") {
      y += first ? style.section - 2 : style.section;
      first = false;
      doc.font("Helvetica-Bold").fontSize(style.body + 0.5).text(block.title.toUpperCase(), left, y, { width, characterSpacing: 0.6 });
      y += doc.heightOfString(block.title.toUpperCase(), { width, characterSpacing: 0.6 }) + 1;
      doc.moveTo(left, y).lineTo(left + width, y).lineWidth(0.6).strokeColor("#000000").stroke();
      y += 3;
    } else if (block.type === "entry") {
      y += 2;
      row(block.title, block.right, "Helvetica-Bold", "Helvetica", style.body);
      if (block.sub || block.subRight) row(block.sub || "", block.subRight, "Helvetica-Oblique", "Helvetica-Oblique", style.body - 0.5);
    } else if (block.type === "bullet") {
      const indent = 12;
      doc.font("Helvetica").fontSize(style.body).text("•", left + 3, y, { lineGap });
      const h = textHeight(block.text, "Helvetica", style.body, width - indent);
      doc.font("Helvetica").fontSize(style.body).text(block.text, left + indent, y, { width: width - indent, lineGap });
      y += h;
    } else if (block.type === "line") {
      // "Label: text" or "Name — issuer, date": bold label, then regular text on the same line.
      const label = block.text ? `${block.label}${block.separator ? " — " : " "}` : block.label;
      doc.font("Helvetica-Bold").fontSize(style.body).text(label, left, y, { width, lineGap, continued: Boolean(block.text) });
      if (block.text) doc.font("Helvetica").text(block.text, { width, lineGap });
      y = doc.y + 1;
    }
  }
  return y;
}

function newDoc(size, info = {}) {
  return new PDFDocument({ size, margin: 0, autoFirstPage: true, info, compress: true, bufferPages: false });
}

// { fits, style (index), overflowLines, bodySize }
function measure(blocks) {
  let last = null;
  for (let i = 0; i < STYLES.length; i += 1) {
    const style = STYLES[i];
    const doc = newDoc([PAGE.width, 20000]);
    const end = draw(doc, blocks, style);
    doc.end();
    const bottom = PAGE.height - style.margin;
    const lineHeight = style.body * 1.2 + style.gap;
    last = { fits: end <= bottom, style: i, overflowLines: Math.max(0, Math.ceil((end - bottom) / lineHeight)), bodySize: style.body, usedRatio: Math.round(((end - style.margin) / (bottom - style.margin)) * 100) };
    if (last.fits) return last;
  }
  return last;
}

// Resolves to the PDF bytes. Call only when measure() says it fits.
function renderPdf(blocks, styleIndex, { title, author }) {
  return new Promise((resolve, reject) => {
    const doc = newDoc("LETTER", { Title: pdfText(title), Author: pdfText(author), Creator: "Personal Hub" });
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    draw(doc, blocks, STYLES[styleIndex]);
    doc.end();
  });
}

// Bullets to drop first when it's over: Claude's suggestions, then each item's last bullet, bottom up.
function trimSuggestions(content, count = 5) {
  const included = [];
  for (const section of content.sections) {
    if (!section.include || !section.items) continue;
    for (const item of section.items) {
      if (!item.include) continue;
      for (const bullet of item.bullets) if (bullet.include) included.push({ sourceId: bullet.sourceId, itemId: item.id, text: bullet.text });
    }
  }
  const byId = new Map(included.map((b) => [b.sourceId, b]));
  const picks = content.trimFirst.map((id) => byId.get(id)).filter(Boolean);
  for (const b of [...included].reverse()) if (!picks.includes(b)) picks.push(b);
  return picks.slice(0, count);
}

module.exports = { PAGE, STYLES, measure, pdfText, range, renderPdf, resumeBlocks, trimSuggestions };
