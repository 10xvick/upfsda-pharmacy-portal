import { DEFAULT_SHEET_CACHE_TTL_MS, type PharmacyInfo, type StockItem } from './types';
import { parsePharmacyInfoFromGviz, parseStockFromGviz, stripGvizJsonp } from './utils';

interface CachedSheet {
  fetchedAt: number;
  info: PharmacyInfo;
  stock: StockItem[];
}

function gvizUrl(sheetId: string, tab: string): string {
  return `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=out:json&sheet=${encodeURIComponent(tab)}`;
}

async function fetchTab(sheetId: string, tab: string): Promise<Record<string, unknown>> {
  const res = await fetch(gvizUrl(sheetId, tab));
  if (res.status === 429) {
    throw new Error('Google Sheets temporarily rate-limited requests (HTTP 429). Retry in a few seconds.');
  }
  if (!res.ok) {
    throw new Error(`Could not read "${tab}" (HTTP ${res.status}). Ensure sharing is "Anyone with the link: Viewer".`);
  }
  const text = await res.text();
  return stripGvizJsonp(text);
}

export async function fetchPublicSheetData(
  sheetId: string,
  cacheTtlMs = DEFAULT_SHEET_CACHE_TTL_MS,
): Promise<{ info: PharmacyInfo; stock: StockItem[]; fromCache: boolean }> {
  const cacheKey = `upfsda_sheet_${sheetId}`;
  try {
    const raw = sessionStorage.getItem(cacheKey);
    if (raw) {
      const parsed = JSON.parse(raw) as CachedSheet;
      if (Date.now() - parsed.fetchedAt < cacheTtlMs) {
        return { info: parsed.info, stock: parsed.stock, fromCache: true };
      }
    }
  } catch {
    // Ignore sessionStorage errors (private browsing, quota)
  }

  const [infoPayload, stockPayload] = await Promise.all([
    fetchTab(sheetId, 'Pharmacy_Info'),
    fetchTab(sheetId, 'Stock_And_Pricing'),
  ]);

  const info = parsePharmacyInfoFromGviz(infoPayload);
  const stock = parseStockFromGviz(stockPayload);

  try {
    const entry: CachedSheet = { fetchedAt: Date.now(), info, stock };
    sessionStorage.setItem(cacheKey, JSON.stringify(entry));
  } catch {
    // Ignore cache write errors
  }

  return { info, stock, fromCache: false };
}
