// xlsx-util.js — shared Excel/CSV helpers for bulk employee upload and location/office import
// (flat structure). Uses exceljs (the npm "xlsx" package is outdated and has known CVEs).
const multer  = require('multer');
const ExcelJS = require('exceljs');
const path    = require('path');
const { Readable } = require('stream');

// ExcelJS cell values can be strings, numbers, dates, rich text, hyperlinks or formulas.
function cellText(v) {
  if (v == null) return '';
  if (typeof v === 'object') {
    if (v instanceof Date) return v.toISOString();
    if (v.richText) return v.richText.map((t) => t.text).join('').trim();
    if (v.text != null) return cellText(v.text);
    if (v.result != null) return cellText(v.result);
    if (v.hyperlink) return String(v.hyperlink).replace(/^mailto:/i, '').trim();
    return '';
  }
  return String(v).trim();
}

// "Email Address", "email_address", "Role (optional)" → emailaddress / roleoptional→role
const normHeader = (h) => String(h || '').toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]/g, '');

// Reads the first/named sheet of an uploaded .xlsx or .csv into plain row objects keyed by
// column.key. `columns` = [{ key, header, required, aliases:[normalised names] }]
// Returns { rows:[{ row:<excel row number>, ...values }], ignored:[unrecognised headers] }
async function readTable(file, columns, { sheetName, maxRows = 1000 } = {}) {
  const wb = new ExcelJS.Workbook();
  const ext = path.extname(file.originalname || '').toLowerCase();
  let ws;
  if (ext === '.csv') ws = await wb.csv.read(Readable.from(file.buffer));
  else { await wb.xlsx.load(file.buffer); ws = (sheetName && wb.getWorksheet(sheetName)) || wb.worksheets[0]; }
  if (!ws) throw Object.assign(new Error('The file has no sheets'), { userFacing: true });

  const colIndex = {}, ignored = [];
  ws.getRow(1).eachCell((cell, n) => {
    const raw = cellText(cell.value), h = normHeader(raw);
    const col = columns.find((c) => c.aliases.includes(h));
    if (col && !colIndex[col.key]) colIndex[col.key] = n;
    else if (raw) ignored.push(raw);
  });
  const missing = columns.filter((c) => c.required && !colIndex[c.key]).map((c) => c.header);
  if (missing.length)
    throw Object.assign(new Error(`Missing column(s): ${missing.join(', ')}. Please use the template.`), { userFacing: true });

  const rows = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const data = {}; let any = false;
    for (const c of columns) {
      data[c.key] = colIndex[c.key] ? cellText(ws.getRow(r).getCell(colIndex[c.key]).value) : '';
      if (data[c.key]) any = true;
    }
    if (any) {
      rows.push({ row: r, ...data });
      if (rows.length > maxRows)
        throw Object.assign(new Error(`Too many rows (more than ${maxRows}). Please split the file.`), { userFacing: true });
    }
  }
  return { rows, ignored, columnsPresent: Object.keys(colIndex) };
}

// multer middleware that answers with JSON (never an HTML error page)
function uploadSingle(maxMb = 2) {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxMb * 1024 * 1024, files: 1 } });
  return (req, res, next) => upload.single('file')(req, res, (err) => {
    if (!err) return next();
    const msg = err.code === 'LIMIT_FILE_SIZE' ? `File is too large (max ${maxMb} MB)` : 'Upload failed: ' + err.message;
    res.status(400).json({ success: false, message: msg });
  });
}

function checkFileType(file) {
  const ext = path.extname((file && file.originalname) || '').toLowerCase();
  return ['.xlsx', '.csv'].includes(ext);
}

module.exports = { cellText, normHeader, readTable, uploadSingle, checkFileType, ExcelJS };
