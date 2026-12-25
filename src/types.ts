export interface PharmacyInfo {
  pharmacy_name: string;
  pharmacy_type: 'Hospital' | 'Retail';
  license_number: string;
  licensee_name: string;
  premises_address: string;
  pharmacist_name: string;
  pharmacist_reg_no: string;
  pharmacist_photo_url: string;
  last_updated: string;
}

export interface StockItem {
  manufacturer_name: string;
  brand_name: string;
  generic_name: string;
  ptr: number;
  ptc: number;
  stock_status: string;
}

export type StockColumnKey = keyof StockItem;

export const STOCK_COLUMNS: { key: StockColumnKey; label: string }[] = [
  { key: 'manufacturer_name', label: 'Manufacturer' },
  { key: 'brand_name', label: 'Brand Name' },
  { key: 'generic_name', label: 'Generic / Salt' },
  { key: 'ptr', label: 'PTR (INR)' },
  { key: 'ptc', label: 'PTC (INR)' },
  { key: 'stock_status', label: 'Stock Status' },
];

export const MAX_DATA_URL_LENGTH = 48_000;
export const DEFAULT_SHEET_CACHE_TTL_MS = 60_000;
