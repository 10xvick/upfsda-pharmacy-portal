import type { StockItem } from './types.ts';
import { autoMapHeaders, parseInr } from './utils.ts';

export interface ParsedTableResult {
  headers: string[];
  rows: string[][];
  label: string;
}

/**
 * Finds the most likely header row in the first 15 rows of an ERP/Excel export
 * (skips report titles, GST headers, and blank lines above the real table).
 */
export function detectHeaderRow(rows: string[][]): number {
  const limit = Math.min(rows.length, 15);
  let bestIdx = 0;
  let bestScore = -1;

  for (let i = 0; i < limit; i++) {
    const row = rows[i].map((c) => (c ?? '').trim());
    const nonEmpty = row.filter(Boolean).length;
    if (nonEmpty < 2) continue;

    const mapping = autoMapHeaders(row);
    const matched = Object.values(mapping).filter((idx) => idx >= 0).length;
    const score = matched * 10 + Math.min(nonEmpty, 8);

    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export async function parseSpreadsheetFile(file: File): Promise<ParsedTableResult> {
  const XLSX = await import('xlsx');
  const buf = await file.arrayBuffer();
  const workbook = XLSX.read(buf, { type: 'array' });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    throw new Error('No worksheets found inside this file.');
  }
  const sheet = workbook.Sheets[sheetName];
  const rawRows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
  const stringRows = rawRows
    .map((r) => (Array.isArray(r) ? r.map((cell) => String(cell ?? '').trim()) : []))
    .filter((r) => r.some(Boolean));

  if (stringRows.length < 2) {
    throw new Error('File must contain a header row and at least one data row.');
  }

  const headerIdx = detectHeaderRow(stringRows);
  const headers = stringRows[headerIdx];
  const rows = stringRows.slice(headerIdx + 1).filter((r) => r.some(Boolean));

  return {
    headers,
    rows,
    label: `${file.name} (sheet "${sheetName}", header row ${headerIdx + 1})`,
  };
}

/**
 * Best-effort line parser for OCR output from pharmacy distributor bills.
 * Looks for lines containing a drug/brand description and at least one price.
 */
export function parseOcrBillLines(rawText: string): StockItem[] {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length >= 6);

  const items: StockItem[] = [];
  const skipPattern = /\b(total|subtotal|gst|cgst|sgst|igst|invoice|bill no|date|address|phone|license|pan|gstin|thank|page)\b/i;

  for (const line of lines) {
    if (skipPattern.test(line)) continue;
    const nums = line.match(/\b\d+(?:\.\d{1,2})\b/g) ?? [];
    if (nums.length === 0) continue;

    // Strip trailing numbers/columns to get best-effort brand description
    const firstNumIdx = line.search(/\b\d+(?:\.\d{1,2})\b/);
    const namePart = line.slice(0, firstNumIdx > 0 ? firstNumIdx : line.length).replace(/[^a-zA-Z0-9 +\-()/]/g, ' ').trim();
    if (namePart.length < 3) continue;

    const prices = nums.map(parseInr).filter((n) => n > 0 && n < 100_000).sort((a, b) => a - b);
    if (prices.length === 0) continue;

    const ptr = prices.length >= 2 ? prices[prices.length - 2] : 0;
    const ptc = prices[prices.length - 1];

    items.push({
      manufacturer_name: '',
      brand_name: namePart,
      generic_name: '',
      ptr,
      ptc,
      stock_status: 'In Stock (Verify)',
    });
  }

  return items;
}

export async function runBillImageOcr(
  file: File,
  onProgress?: (pct: number) => void,
): Promise<{ rawText: string; items: StockItem[] }> {
  const { createWorker } = await import('tesseract.js');
  const worker = await createWorker('eng', 1, {
    logger: (m) => {
      if (m.status === 'recognizing text' && typeof m.progress === 'number') {
        onProgress?.(Math.round(m.progress * 100));
      }
    },
  });

  try {
    const { data } = await worker.recognize(file);
    const rawText = data.text ?? '';
    return {
      rawText,
      items: parseOcrBillLines(rawText),
    };
  } finally {
    await worker.terminate();
  }
}
