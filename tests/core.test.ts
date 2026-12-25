import assert from 'node:assert/strict';
import {
  buildCreateSpreadsheetPayload,
  deserializePharmacyInfoRows,
  deserializeStockRows,
  INFO_TAB,
  serializePharmacyInfoRows,
  serializeStockRows,
  SPREADSHEET_TITLE,
  STOCK_TAB,
} from '../src/googleApi.ts';
import { detectHeaderRow, parseOcrBillLines } from '../src/importers.ts';
import {
  buildPublicPharmacyUrl,
  extractUsernameFromPath,
  getStatusPermissions,
  isValidUsername,
  maskValue,
  normalizeStatus,
  normalizeUsername,
} from '../src/registry.ts';
import {
  autoMapHeaders,
  extractSheetId,
  mapCsvRows,
  parsePharmacyInfoFromGviz,
  parseStockFromGviz,
  stripGvizJsonp,
} from '../src/utils.ts';

// 1. Sheet ID extraction
assert.equal(
  extractSheetId('https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit#gid=0'),
  '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms',
);
assert.equal(extractSheetId('not-a-sheet'), '');

// 2. gviz JSONP stripping + HTML rejection
const gvizSample = `/*O_o*/\ngoogle.visualization.Query.setResponse({"version":"0.6","table":{"rows":[{"c":[{"v":"pharmacy_name"},{"v":"Test Pharmacy"}]},{"c":[{"v":"pharmacy_type"},{"v":"Hospital"}]}]}});`;
const info = parsePharmacyInfoFromGviz(stripGvizJsonp(gvizSample));
assert.equal(info.pharmacy_name, 'Test Pharmacy');
assert.equal(info.pharmacy_type, 'Hospital');
assert.throws(() => stripGvizJsonp('<!doctype html><html><body>Rate limit</body></html>'));

// 3. Stock parsing from gviz
const stockPayload = stripGvizJsonp(
  `google.visualization.Query.setResponse({"table":{"rows":[
    {"c":[{"v":"Manufacturer"},{"v":"Brand"},{"v":"Generic"},{"v":"PTR"},{"v":"PTC"},{"v":"Stock"}]},
    {"c":[{"v":"Cipla"},{"v":"Crocin"},{"v":"Paracetamol 500"},{"v":15.5},{"v":22.0},{"v":"In Stock (10)"}]}
  ]}});`,
);
const items = parseStockFromGviz(stockPayload);
assert.equal(items.length, 1);
assert.equal(items[0].brand_name, 'Crocin');
assert.equal(items[0].ptr, 15.5);

// 4. Fuzzy CSV header mapping + currency parsing
const mapping = autoMapHeaders(['Company', 'Item Name', 'Salt Composition', 'P.Rate', 'MRP', 'Closing Qty']);
assert.deepEqual(mapping, {
  manufacturer_name: 0,
  brand_name: 1,
  generic_name: 2,
  ptr: 3,
  ptc: 4,
  stock_status: 5,
});
const mapped = mapCsvRows([['Sun Pharma', 'Pantocid', 'Pantoprazole', '₹1,245.50', 'Rs. 155', 'In Stock']], mapping);
assert.equal(mapped[0].ptr, 1245.5);
assert.equal(mapped[0].ptc, 155);

// 5. Spreadsheet schema builder
const payload = buildCreateSpreadsheetPayload();
assert.equal(payload.properties.title, SPREADSHEET_TITLE);
assert.deepEqual(
  payload.sheets.map((s) => s.properties.title),
  [INFO_TAB, STOCK_TAB],
);

// 6. Round-trip Pharmacy_Info serialize/deserialize
const sampleInfo = {
  pharmacy_name: 'Shree Ram Medicals',
  pharmacy_type: 'Retail' as const,
  license_number: 'UP-VNS-2025-001',
  licensee_name: 'R. K. Singh',
  premises_address: 'Lanka, Varanasi, UP',
  pharmacist_name: 'Neha Verma',
  pharmacist_reg_no: 'UPPC-12345',
  pharmacist_photo_url: 'data:image/webp;base64,AAA',
  last_updated: '2026-12-26T00:00:00.000Z',
};
const roundTripInfo = deserializePharmacyInfoRows(serializePharmacyInfoRows(sampleInfo));
assert.deepEqual(roundTripInfo, sampleInfo);

// 7. Round-trip Stock_And_Pricing serialize/deserialize
const stockRows = serializeStockRows(mapped).map((r) => r.map(String));
const roundTripStock = deserializeStockRows(stockRows);
assert.equal(roundTripStock.length, 1);
assert.equal(roundTripStock[0].brand_name, 'Pantocid');
assert.equal(roundTripStock[0].ptr, 1245.5);
assert.equal(roundTripStock[0].ptc, 155);

// 8. Auto-detect ERP header row skipping report banner lines
const erpRows = [
  ['JEEVAN JYOTI MEDICAL STORE'],
  ['Stock Summary Report - Dec 2026'],
  [''],
  ['Company', 'Item Name', 'Salt', 'P.Rate', 'MRP', 'Closing Qty'],
  ['Cipla', 'Augmentin 625', 'Amoxycillin', '168.00', '223.50', '48'],
];
assert.equal(detectHeaderRow(erpRows), 3);

// 9. Best-effort OCR bill line parsing
const ocrText = `
TAX INVOICE
Bill No: 12345
Pantocid 40mg Tab 98.50 155.00
Dolo 650 Strip 22.40 33.80
Grand Total 188.80
`;
const ocrItems = parseOcrBillLines(ocrText);
assert.equal(ocrItems.length, 2);
assert.equal(ocrItems[0].ptr, 98.5);
assert.equal(ocrItems[0].ptc, 155);
assert.equal(ocrItems[1].ptc, 33.8);

// 10. Username normalization & validation
assert.equal(normalizeUsername('  Sharma Medical Store!  '), 'sharma-medical-store');
assert.equal(isValidUsername('sharma-medical'), true);
assert.equal(isValidUsername('ab'), false);

// 11. Clean path-based QR URL builder (no ?u= needed, works on root & subpath)
assert.equal(
  buildPublicPharmacyUrl({ username: 'Jyoti Pharma', origin: 'https://upfsda.10xvick.workers.dev', basePath: '/' }),
  'https://upfsda.10xvick.workers.dev/jyoti-pharma',
);
assert.equal(
  buildPublicPharmacyUrl({
    username: 'jyotipharma',
    origin: 'https://10xvick.github.io',
    basePath: '/upfsda-pharmacy-portal/',
  }),
  'https://10xvick.github.io/upfsda-pharmacy-portal/jyotipharma',
);
assert.equal(buildPublicPharmacyUrl({ username: '', origin: 'https://example.com', basePath: '/' }), '');

// 12. Clean path username extraction + status + masking
assert.equal(extractUsernameFromPath('/jyotipharma', '/'), 'jyotipharma');
assert.equal(extractUsernameFromPath('/upfsda-pharmacy-portal/jyotipharma', '/upfsda-pharmacy-portal/'), 'jyotipharma');
assert.equal(extractUsernameFromPath('/upfsda-pharmacy-portal/', '/upfsda-pharmacy-portal/'), null);
assert.equal(normalizeStatus('overdue'), 'overdue');
assert.equal(normalizeStatus('due'), 'overdue');
assert.equal(normalizeStatus('suspended'), 'suspended');
assert.equal(normalizeStatus('reset'), 'reset');
assert.equal(normalizeStatus(''), 'active');
assert.equal(maskValue('UP-LKO-2024-11982'), 'UP••••••••82');

// 13. Verify gating permissions for every status level
const activePerms = getStatusPermissions('active');
assert.equal(activePerms.publicVisible, true);
assert.equal(activePerms.blurPhoto, false);
assert.equal(activePerms.maskSensitiveFields, false);
assert.equal(activePerms.canSave, true);
assert.equal(activePerms.requiresReset, false);

const overduePerms = getStatusPermissions('overdue');
assert.equal(overduePerms.publicVisible, true);
assert.equal(overduePerms.blurPhoto, true);
assert.equal(overduePerms.maskSensitiveFields, true);
assert.equal(overduePerms.canSave, false);
assert.equal(overduePerms.requiresReset, false);

const suspendedPerms = getStatusPermissions('suspended');
assert.equal(suspendedPerms.publicVisible, false);
assert.equal(suspendedPerms.canSave, false);
assert.equal(suspendedPerms.requiresReset, false);

const resetPerms = getStatusPermissions('reset');
assert.equal(resetPerms.publicVisible, false);
assert.equal(resetPerms.canSave, false);
assert.equal(resetPerms.requiresReset, true);

console.log('ALL TESTS PASSED (13/13)');
