// Google Sheets through a service account (GOOGLE_SERVICE_ACCOUNT_JSON_BASE64, the
// key file base64-encoded, and GOOGLE_SHEET_ID). The key stays on the server and is
// never logged. Only the calls the Work section needs: read a tab, write cells,
// add a tab, add rows or columns at the end, and set a dropdown. Nothing here deletes rows.
const { google } = require("googleapis");

const SCOPES = ["https://www.googleapis.com/auth/spreadsheets"];

class SheetsError extends Error {
  constructor(code, message, { status = null } = {}) {
    super(message);
    this.name = "SheetsError";
    this.code = code;
    this.status = status;
  }
}

const MESSAGES = {
  not_configured: "Your Google Sheet isn't connected. Save its link in Settings → Connections (the server also needs GOOGLE_SERVICE_ACCOUNT_JSON_BASE64).",
  bad_key: "The service account key in GOOGLE_SERVICE_ACCOUNT_JSON_BASE64 can't be read.",
  forbidden: "Google refused access. Share the sheet with the service account as Editor.",
  not_found: "Google couldn't find the sheet or tab.",
  unavailable: "Google Sheets didn't answer. Try again in a minute."
};

function sheetsError(code, status = null) {
  return new SheetsError(code, MESSAGES[code], { status });
}

// Turns a Google API failure into a plain message (never includes the key).
function translate(error) {
  if (error instanceof SheetsError) return error;
  const status = Number(error?.code || error?.response?.status) || null;
  if (status === 401 || status === 403) return sheetsError("forbidden", status);
  if (status === 404) return sheetsError("not_found", status);
  return sheetsError("unavailable", status);
}

// "A" for 0, "AA" for 26.
function columnLetter(index) {
  let n = index + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

const quoteTab = (title) => `'${String(title).replace(/'/g, "''")}'`;

function readCredentials(base64) {
  try {
    const credentials = JSON.parse(Buffer.from(base64, "base64").toString("utf8"));
    if (!credentials.client_email || !credentials.private_key) throw new Error("incomplete");
    return credentials;
  } catch {
    throw sheetsError("bad_key");
  }
}

// spreadsheetId: one person's sheet (from their connection); tabs: their tab names.
function createSheetsClient({
  credentialsBase64 = process.env.GOOGLE_SERVICE_ACCOUNT_JSON_BASE64,
  spreadsheetId = "",
  tabs = {},
  googleApi = google
} = {}) {
  const configured = Boolean(credentialsBase64 && spreadsheetId);
  let api = null;

  function sheets() {
    if (!configured) throw sheetsError("not_configured");
    if (!api) {
      const credentials = readCredentials(credentialsBase64);
      const auth = new googleApi.auth.JWT({ email: credentials.client_email, key: credentials.private_key, scopes: SCOPES });
      api = googleApi.sheets({ version: "v4", auth });
    }
    return api;
  }

  async function call(fn) {
    try {
      return await fn(sheets());
    } catch (error) {
      throw translate(error);
    }
  }

  return {
    configured,
    spreadsheetId: configured ? spreadsheetId : null,
    tabs: tabs || {},

    // -> { sheetId, title, rowCount, columnCount } or null
    async getTab(title) {
      const meta = await call((s) => s.spreadsheets.get({
        spreadsheetId,
        fields: "sheets.properties(sheetId,title,gridProperties(rowCount,columnCount))"
      }));
      const wanted = String(title).trim().toLowerCase();
      const found = meta.data.sheets.find((sheet) => sheet.properties.title.trim().toLowerCase() === wanted);
      if (!found) return null;
      const { sheetId, title: exact, gridProperties } = found.properties;
      return { sheetId, title: exact, rowCount: gridProperties.rowCount, columnCount: gridProperties.columnCount };
    },

    // Rows of cell values. Checkboxes come back as true/false, dates as their shown text.
    async readRange(range) {
      const result = await call((s) => s.spreadsheets.values.get({
        spreadsheetId,
        range,
        valueRenderOption: "UNFORMATTED_VALUE",
        dateTimeRenderOption: "FORMATTED_STRING"
      }));
      return result.data.values || [];
    },

    // Every tab -> [{ sheetId, title, rowCount, columnCount }], in the sheet's order.
    async listTabs() {
      const meta = await call((s) => s.spreadsheets.get({
        spreadsheetId,
        fields: "sheets.properties(sheetId,title,index,gridProperties(rowCount,columnCount))"
      }));
      return meta.data.sheets.map(({ properties: { sheetId, title, gridProperties } }) => (
        { sheetId, title, rowCount: gridProperties.rowCount, columnCount: gridProperties.columnCount }));
    },

    // Several ranges in one call -> one array of rows per range, in the same order.
    async readRanges(ranges) {
      if (!ranges.length) return [];
      const result = await call((s) => s.spreadsheets.values.batchGet({
        spreadsheetId,
        ranges,
        valueRenderOption: "UNFORMATTED_VALUE",
        dateTimeRenderOption: "FORMATTED_STRING"
      }));
      return (result.data.valueRanges || []).map((range) => range.values || []);
    },

    // Plain TRUE/FALSE checkboxes in column A of each tab (from row 1) ->
    // Map(title -> array, index = row - 1, of true for a plain checkbox). A checkbox
    // with custom checked/unchecked values counts as not plain.
    async columnACheckboxes(tabs) {
      if (!tabs.length) return new Map();
      const result = await call((s) => s.spreadsheets.get({
        spreadsheetId,
        ranges: tabs.map((tab) => `${quoteTab(tab.title)}!A1:A${tab.rowCount}`),
        fields: "sheets(properties(title),data(startRow,rowData(values(dataValidation(condition(type,values))))))"
      }));
      const found = new Map();
      for (const sheet of result.data.sheets || []) {
        const data = sheet.data?.[0] || {};
        const rows = Array(data.startRow || 0).fill(false);
        for (const row of data.rowData || []) {
          const condition = row.values?.[0]?.dataValidation?.condition;
          rows.push(condition?.type === "BOOLEAN" && !(condition.values || []).length);
        }
        found.set(sheet.properties.title, rows);
      }
      return found;
    },

    // The service account's address (not secret), for "share the sheet with …" messages.
    serviceAccountEmail() {
      try {
        return credentialsBase64 ? readCredentials(credentialsBase64).client_email : null;
      } catch {
        return null;
      }
    },

    // [{ range: "'Tab'!B5", value }]: values as typed in the sheet (dates become dates).
    // { raw: true } stores the values as they are (true/false stay checkbox values).
    async writeCells(cells, { raw = false } = {}) {
      if (!cells.length) return;
      await call((s) => s.spreadsheets.values.batchUpdate({
        spreadsheetId,
        requestBody: {
          valueInputOption: raw ? "RAW" : "USER_ENTERED",
          data: cells.map(({ range, value }) => ({ range, values: [[value]] }))
        }
      }));
    },

    // A new tab with a frozen header row -> { sheetId, title, rowCount, columnCount }.
    async addTab(title, columnCount) {
      const result = await call((s) => s.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [{ addSheet: { properties: { title, gridProperties: { rowCount: 200, columnCount, frozenRowCount: 1 } } } }]
        }
      }));
      const { sheetId, gridProperties } = result.data.replies[0].addSheet.properties;
      return { sheetId, title, rowCount: gridProperties.rowCount, columnCount: gridProperties.columnCount };
    },

    // Cells as typed (formulas as "=…", numbers as numbers), one array of rows per range.
    async readFormulas(ranges) {
      if (!ranges.length) return [];
      const result = await call((s) => s.spreadsheets.values.batchGet({
        spreadsheetId,
        ranges,
        valueRenderOption: "FORMULA",
        dateTimeRenderOption: "FORMATTED_STRING"
      }));
      return (result.data.valueRanges || []).map((range) => range.values || []);
    },

    // A copy of a tab, placed right after it, under a new title -> { sheetId, title }.
    async duplicateTab(sheetId, newTitle, index) {
      const result = await call((s) => s.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ duplicateSheet: { sourceSheetId: sheetId, newSheetName: newTitle, ...(index !== undefined && { insertSheetIndex: index }) } }] }
      }));
      return { sheetId: result.data.replies[0].duplicateSheet.properties.sheetId, title: newTitle };
    },

    // Empties every value in a tab (formatting stays). Only called after a backup.
    async clearTab(title) {
      await call((s) => s.spreadsheets.values.clear({ spreadsheetId, range: quoteTab(title) }));
    },

    // A block of rows from a top-left cell: [{ range: "'Tab'!A1", rows: [[...]] }], as typed
    // (formulas work, "2026-08-03" becomes a date).
    async writeRows(blocks) {
      if (!blocks.length) return;
      await call((s) => s.spreadsheets.values.batchUpdate({
        spreadsheetId,
        requestBody: { valueInputOption: "USER_ENTERED", data: blocks.map(({ range, rows }) => ({ range, values: rows })) }
      }));
    },

    // Adds empty rows or columns at the end of a tab (never removes any).
    async appendDimension(sheetId, dimension, length) {
      if (length <= 0) return;
      await call((s) => s.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ appendDimension: { sheetId, dimension, length } }] }
      }));
    },

    // A dropdown on one column from startRow (1-based) to the end of the tab.
    async setDropdown(sheetId, columnIndex, startRow, endRow, options) {
      await call((s) => s.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [{
            setDataValidation: {
              range: { sheetId, startRowIndex: startRow - 1, endRowIndex: endRow, startColumnIndex: columnIndex, endColumnIndex: columnIndex + 1 },
              rule: {
                condition: { type: "ONE_OF_LIST", values: options.map((value) => ({ userEnteredValue: value })) },
                strict: true,
                showCustomUi: true
              }
            }
          }]
        }
      }));
    },

    // Lays out a tab: bold, shaded, frozen header row; column widths in pixels;
    // long text clipped so rows stay one line high. Values are not touched.
    async formatTab(sheetId, { widths = [], headerRows = 1 } = {}) {
      const requests = [
        {
          repeatCell: {
            range: { sheetId, startRowIndex: headerRows },
            cell: { userEnteredFormat: { wrapStrategy: "CLIP", verticalAlignment: "TOP" } },
            fields: "userEnteredFormat(wrapStrategy,verticalAlignment)"
          }
        },
        {
          repeatCell: {
            range: { sheetId, startRowIndex: 0, endRowIndex: headerRows },
            cell: {
              userEnteredFormat: {
                textFormat: { bold: true },
                backgroundColor: { red: 0.91, green: 0.93, blue: 0.95 },
                wrapStrategy: "WRAP",
                verticalAlignment: "MIDDLE"
              }
            },
            fields: "userEnteredFormat(textFormat,backgroundColor,wrapStrategy,verticalAlignment)"
          }
        },
        { updateSheetProperties: { properties: { sheetId, gridProperties: { frozenRowCount: headerRows } }, fields: "gridProperties.frozenRowCount" } },
        ...widths.map((pixelSize, index) => ({
          updateDimensionProperties: {
            range: { sheetId, dimension: "COLUMNS", startIndex: index, endIndex: index + 1 },
            properties: { pixelSize },
            fields: "pixelSize"
          }
        }))
      ];
      await call((s) => s.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } }));
    },

    rowUrl(sheetId, row) {
      return `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit#gid=${sheetId}&range=A${row}`;
    }
  };
}

// The hub's service account address (not secret): people share their sheets with it.
function serviceAccountEmail(credentialsBase64 = process.env.GOOGLE_SERVICE_ACCOUNT_JSON_BASE64) {
  try {
    return credentialsBase64 ? readCredentials(credentialsBase64).client_email || null : null;
  } catch {
    return null;
  }
}

module.exports = { SheetsError, columnLetter, createSheetsClient, quoteTab, serviceAccountEmail };
