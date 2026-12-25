import assert from 'node:assert/strict';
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
assert.equal(
  extractSheetId('1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'),
  '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms',
);
assert.equal(extractSheetId('not-a-sheet'), '');

// 2. gviz JSONP stripping
const gvizSample = `/*O_o*/\ngoogle.visualization.Query.setResponse({"version":"0.6","table":{"rows":[{"c":[{"v":"pharmacy_name"},{"v":"Test Pharmacy"}]},{"c":[{"v":"pharmacy_type"},{"v":"Hospital"}]}]}});`;
const parsed = stripGvizJsonp(gvizSample);
const info = parsePharmacyInfoFromGviz(parsed);
assert.equal(info.pharmacy_name, 'Test Pharmacy');
assert.equal(info.pharmacy_type, 'Hospital');

// 3. Rejects HTML interstitial / CAPTCHA pages
assert.throws(() => stripGvizJsonp('<!doctype html><html><body>Rate limit</body></html>'));

// 4. Stock parsing from gviz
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
assert.equal(items[0].ptc, 22);

// 5. Auto-mapping fuzzy headers (Marg/Vyapar style)
const mapping = autoMapHeaders(['Company', 'Item Name', 'Salt Composition', 'P.Rate', 'MRP', 'Closing Qty']);
assert.deepEqual(mapping, {
  manufacturer_name: 0,
  brand_name: 1,
  generic_name: 2,
  ptr: 3,
  ptc: 4,
  stock_status: 5,
});

// 6. Mapping CSV rows with currency symbols & commas
const mapped = mapCsvRows([['Sun Pharma', 'Pantocid', 'Pantoprazole', '₹1,245.50', 'Rs. 155', 'In Stock']], mapping);
assert.equal(mapped.length, 1);
assert.equal(mapped[0].ptr, 1245.5);
assert.equal(mapped[0].ptc, 155);

console.log('ALL TESTS PASSED (6/6)');
