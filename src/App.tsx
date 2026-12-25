import { createEffect, createMemo, createSignal, For, onMount, Show } from 'solid-js';
import Papa from 'papaparse';
import QRCode from 'qrcode';
import { DEMO_PHARMACY, DEMO_STOCK, SAMPLE_CSV } from './data/demo';
import { compressPhotoToDataUrl } from './photo';
import { fetchPublicSheetData } from './sheets';
import {
  MAX_DATA_URL_LENGTH,
  STOCK_COLUMNS,
  type PharmacyInfo,
  type StockColumnKey,
  type StockItem,
} from './types';
import { autoMapHeaders, extractSheetId, mapCsvRows } from './utils';

type Tab = 'viewer' | 'owner' | 'qr';
const MAPPING_STORAGE_KEY = 'upfsda_csv_mapping_v1';

function formatDate(iso: string): string {
  if (!iso) return 'Not recorded';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
}

export default function App() {
  const [tab, setTab] = createSignal<Tab>('viewer');
  const [sheetId, setSheetId] = createSignal('');
  const [sheetInput, setSheetInput] = createSignal('');
  const [sourceMode, setSourceMode] = createSignal<'demo' | 'live'>('demo');
  const [loading, setLoading] = createSignal(false);
  const [statusMsg, setStatusMsg] = createSignal('');
  const [errorMsg, setErrorMsg] = createSignal('');

  const [info, setInfo] = createSignal<PharmacyInfo>({ ...DEMO_PHARMACY });
  const [stock, setStock] = createSignal<StockItem[]>(DEMO_STOCK.map((x) => ({ ...x })));

  // Public viewer filters
  const [search, setSearch] = createSignal('');
  const [stockFilter, setStockFilter] = createSignal<'all' | 'in' | 'out'>('all');

  // Owner add-row form
  const [newRow, setNewRow] = createSignal<StockItem>({
    manufacturer_name: '',
    brand_name: '',
    generic_name: '',
    ptr: 0,
    ptc: 0,
    stock_status: 'In Stock',
  });

  // CSV importer state
  const [csvHeaders, setCsvHeaders] = createSignal<string[]>([]);
  const [csvRows, setCsvRows] = createSignal<string[][]>([]);
  const [csvMapping, setCsvMapping] = createSignal<Record<StockColumnKey, number>>({
    manufacturer_name: -1,
    brand_name: -1,
    generic_name: -1,
    ptr: -1,
    ptc: -1,
    stock_status: -1,
  });

  // QR poster
  const [qrDataUrl, setQrDataUrl] = createSignal('');

  const portalUrl = createMemo(() => {
    const base = window.location.href.split('?')[0].split('#')[0];
    return sheetId() ? `${base}?id=${encodeURIComponent(sheetId())}` : base;
  });

  const filteredStock = createMemo(() => {
    const q = search().trim().toLowerCase();
    const filter = stockFilter();
    return stock().filter((item) => {
      const isOut = item.stock_status.toLowerCase().includes('out');
      if (filter === 'in' && isOut) return false;
      if (filter === 'out' && !isOut) return false;
      if (!q) return true;
      return (
        item.brand_name.toLowerCase().includes(q) ||
        item.generic_name.toLowerCase().includes(q) ||
        item.manufacturer_name.toLowerCase().includes(q) ||
        item.stock_status.toLowerCase().includes(q)
      );
    });
  });

  async function loadSheet(id: string) {
    setLoading(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await fetchPublicSheetData(id);
      setInfo(res.info);
      setStock(res.stock);
      setSheetId(id);
      setSourceMode('live');
      setStatusMsg(
        `Loaded live sheet (${res.stock.length} items)${res.fromCache ? ' from 60s session cache' : ''}.`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load public Google Sheet.');
    } finally {
      setLoading(false);
    }
  }

  onMount(() => {
    const params = new URLSearchParams(window.location.search);
    const idParam = params.get('id');
    if (idParam) {
      const clean = extractSheetId(idParam);
      if (clean) {
        setSheetInput(clean);
        void loadSheet(clean);
      }
    }
  });

  createEffect(() => {
    const url = portalUrl();
    void QRCode.toDataURL(url, { width: 440, margin: 2, errorCorrectionLevel: 'M' }).then(setQrDataUrl);
  });

  function updateInfo<K extends keyof PharmacyInfo>(key: K, value: PharmacyInfo[K]) {
    setInfo((prev) => ({ ...prev, [key]: value, last_updated: new Date().toISOString() }));
  }

  async function handlePhotoUpload(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    setErrorMsg('');
    setStatusMsg('');
    try {
      const dataUrl = await compressPhotoToDataUrl(file, MAX_DATA_URL_LENGTH);
      updateInfo('pharmacist_photo_url', dataUrl);
      setStatusMsg(`Photo compressed to ${dataUrl.length.toLocaleString()} chars (fits Google Sheet 50k cell limit).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Photo compression failed.');
    }
  }

  function addMedicineRow(e: Event) {
    e.preventDefault();
    const row = newRow();
    if (!row.brand_name.trim()) {
      setErrorMsg('Brand name is required.');
      return;
    }
    setStock((prev) => [{ ...row }, ...prev]);
    updateInfo('last_updated', new Date().toISOString());
    setNewRow({
      manufacturer_name: '',
      brand_name: '',
      generic_name: '',
      ptr: 0,
      ptc: 0,
      stock_status: 'In Stock',
    });
    setErrorMsg('');
    setStatusMsg(`Added "${row.brand_name}".`);
  }

  function removeRow(index: number) {
    setStock((prev) => prev.filter((_, i) => i !== index));
    updateInfo('last_updated', new Date().toISOString());
  }

  function parseCsvText(text: string) {
    setErrorMsg('');
    const result = Papa.parse<string[]>(text, { skipEmptyLines: true });
    if (result.data.length < 2) {
      setErrorMsg('CSV needs a header row and at least one data row.');
      return;
    }
    const headers = result.data[0].map((h) => h.trim());
    const rows = result.data.slice(1);
    const auto = autoMapHeaders(headers);

    // Apply saved mapping if matching header count and previously saved
    try {
      const saved = localStorage.getItem(MAPPING_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as Record<string, string>;
        (Object.keys(auto) as StockColumnKey[]).forEach((field) => {
          if (auto[field] === -1 && parsed[field]) {
            const idx = headers.indexOf(parsed[field]);
            if (idx !== -1) auto[field] = idx;
          }
        });
      }
    } catch {
      // Ignore storage errors
    }

    setCsvHeaders(headers);
    setCsvRows(rows);
    setCsvMapping(auto);
    setStatusMsg(`Detected ${headers.length} columns and ${rows.length} rows. Verify mapping below.`);
  }

  function handleCsvFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    void file.text().then(parseCsvText);
  }

  function applyCsvImport() {
    const mapping = csvMapping();
    const headers = csvHeaders();
    const imported = mapCsvRows(csvRows(), mapping);
    if (!imported.length) {
      setErrorMsg('No valid rows found in CSV.');
      return;
    }
    // Persist header-name mapping for next upload
    try {
      const saved: Record<string, string> = {};
      (Object.keys(mapping) as StockColumnKey[]).forEach((k) => {
        if (mapping[k] >= 0 && headers[mapping[k]]) saved[k] = headers[mapping[k]];
      });
      localStorage.setItem(MAPPING_STORAGE_KEY, JSON.stringify(saved));
    } catch {
      // Ignore storage errors
    }
    setStock((prev) => [...imported, ...prev]);
    updateInfo('last_updated', new Date().toISOString());
    setCsvHeaders([]);
    setCsvRows([]);
    setStatusMsg(`Imported ${imported.length} rows and saved column mapping.`);
  }

  function loadLiveFromInput(e: Event) {
    e.preventDefault();
    const clean = extractSheetId(sheetInput());
    if (!clean) {
      setErrorMsg('Enter a valid Google Sheet URL or Sheet ID.');
      return;
    }
    void loadSheet(clean);
  }

  function resetToDemo() {
    setSheetId('');
    setSheetInput('');
    setSourceMode('demo');
    setInfo({ ...DEMO_PHARMACY, last_updated: new Date().toISOString() });
    setStock(DEMO_STOCK.map((x) => ({ ...x })));
    setErrorMsg('');
    setStatusMsg('Switched back to Demo Mode.');
  }

  return (
    <div class="app">
      <header class="topbar no-print">
        <div class="brand">
          <div class="brand-badge">Rx</div>
          <div>
            <h1>UPFSDA Pharmacy Portal</h1>
            <p>Zero-Backend Demo &bull; Vite + SolidJS + TS</p>
          </div>
        </div>
        <nav class="tabs" aria-label="Portal sections">
          <button class={`tab ${tab() === 'viewer' ? 'active' : ''}`} onClick={() => setTab('viewer')}>
            Public Viewer
          </button>
          <button class={`tab ${tab() === 'owner' ? 'active' : ''}`} onClick={() => setTab('owner')}>
            Owner Dashboard
          </button>
          <button class={`tab ${tab() === 'qr' ? 'active' : ''}`} onClick={() => setTab('qr')}>
            QR Poster
          </button>
        </nav>
      </header>

      <Show when={sourceMode() === 'demo'}>
        <div class="banner warn no-print">
          <strong>Demo Mode:</strong> Showing local sample data. Connect any public Google Sheet ID in the{' '}
          <strong>Owner Dashboard</strong> (or pass <code>?id=SHEET_ID</code> in the URL) to test live{' '}
          <code>gviz/tq</code> reads.
        </div>
      </Show>

      <Show when={errorMsg()}>
        <div class="banner error no-print">{errorMsg()}</div>
      </Show>

      <Show when={statusMsg()}>
        <div class="banner ok no-print">{statusMsg()}</div>
      </Show>

      <Show when={tab() === 'viewer'}>
        <section class="card">
          <div class="profile-grid">
            <Show
              when={info().pharmacist_photo_url}
              fallback={<div class="avatar">Pharmacist<br />Photo</div>}
            >
              <img class="avatar" src={info().pharmacist_photo_url} alt={info().pharmacist_name} />
            </Show>
            <div>
              <div class="profile-title">
                <h2>{info().pharmacy_name}</h2>
                <span class="pill">{info().pharmacy_type} Pharmacy</span>
                <Show when={sourceMode() === 'live'}>
                  <span class="pill">Live Sheet</span>
                </Show>
              </div>
              <div class="meta-grid">
                <div class="meta-item">
                  <span>License Number</span>
                  <strong>{info().license_number || '—'}</strong>
                </div>
                <div class="meta-item">
                  <span>Licensee Name</span>
                  <strong>{info().licensee_name || '—'}</strong>
                </div>
                <div class="meta-item">
                  <span>Appointed Pharmacist</span>
                  <strong>{info().pharmacist_name || '—'}</strong>
                </div>
                <div class="meta-item">
                  <span>Pharmacist Reg. No.</span>
                  <strong>{info().pharmacist_reg_no || '—'}</strong>
                </div>
                <div class="meta-item">
                  <span>Premises Address</span>
                  <strong>{info().premises_address || '—'}</strong>
                </div>
                <div class="meta-item">
                  <span>Last Updated</span>
                  <strong>{formatDate(info().last_updated)}</strong>
                </div>
              </div>
            </div>
          </div>
        </section>

        <section class="card">
          <div class="controls">
            <input
              type="search"
              placeholder="Search brand, generic salt, or manufacturer..."
              value={search()}
              onInput={(e) => setSearch(e.currentTarget.value)}
            />
            <select
              aria-label="Stock filter"
              value={stockFilter()}
              onChange={(e) => setStockFilter(e.currentTarget.value as 'all' | 'in' | 'out')}
            >
              <option value="all">All Stock ({stock().length})</option>
              <option value="in">In Stock</option>
              <option value="out">Out of Stock</option>
            </select>
            <Show when={loading()}>
              <span class="muted">Loading…</span>
            </Show>
          </div>

          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Brand</th>
                  <th>Generic / Salt</th>
                  <th>Manufacturer</th>
                  <Show when={info().pharmacy_type === 'Hospital'}>
                    <th class="num">PTR (₹)</th>
                  </Show>
                  <th class="num">PTC (₹)</th>
                  <th>Stock</th>
                </tr>
              </thead>
              <tbody>
                <For each={filteredStock()}>
                  {(item) => {
                    const isOut = () => item.stock_status.toLowerCase().includes('out');
                    return (
                      <tr>
                        <td><strong>{item.brand_name}</strong></td>
                        <td>{item.generic_name}</td>
                        <td>{item.manufacturer_name}</td>
                        <Show when={info().pharmacy_type === 'Hospital'}>
                          <td class="num">₹{item.ptr.toFixed(2)}</td>
                        </Show>
                        <td class="num">₹{item.ptc.toFixed(2)}</td>
                        <td>
                          <span class={`pill ${isOut() ? 'out' : ''}`}>{item.stock_status}</span>
                        </td>
                      </tr>
                    );
                  }}
                </For>
              </tbody>
            </table>
            <Show when={filteredStock().length === 0}>
              <p class="muted" style={{ 'text-align': 'center', padding: '18px 0 6px' }}>
                No matching medicines found.
              </p>
            </Show>
          </div>
        </section>
      </Show>

      <Show when={tab() === 'owner'}>
        <section class="card">
          <h3 style={{ margin: '0 0 10px' }}>Connect Live Public Google Sheet (Optional)</h3>
          <p class="muted" style={{ margin: '0 0 10px' }}>
            Paste any Google Sheet URL or ID shared as <em>Anyone with the link: Viewer</em> with tabs{' '}
            <code>Pharmacy_Info</code> and <code>Stock_And_Pricing</code>.
          </p>
          <form class="row-inline" onSubmit={loadLiveFromInput}>
            <input
              type="text"
              style={{ flex: '1 1 320px' }}
              placeholder="https://docs.google.com/spreadsheets/d/SHEET_ID/edit"
              value={sheetInput()}
              onInput={(e) => setSheetInput(e.currentTarget.value)}
            />
            <button class="btn primary" type="submit" disabled={loading()}>
              Load Live Sheet
            </button>
            <Show when={sourceMode() === 'live'}>
              <button class="btn" type="button" onClick={resetToDemo}>
                Reset Demo
              </button>
            </Show>
          </form>
        </section>

        <section class="card">
          <h3 style={{ margin: '0 0 12px' }}>Pharmacy Profile &amp; Compressed Photo</h3>
          <div class="form-grid">
            <div class="field">
              <label>Pharmacy Name</label>
              <input
                type="text"
                value={info().pharmacy_name}
                onInput={(e) => updateInfo('pharmacy_name', e.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label>Pharmacy Type (controls PTR column)</label>
              <select
                value={info().pharmacy_type}
                onChange={(e) => updateInfo('pharmacy_type', e.currentTarget.value as 'Hospital' | 'Retail')}
              >
                <option value="Hospital">Hospital (shows PTR)</option>
                <option value="Retail">Retail</option>
              </select>
            </div>
            <div class="field">
              <label>License Number</label>
              <input
                type="text"
                value={info().license_number}
                onInput={(e) => updateInfo('license_number', e.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label>Licensee Name</label>
              <input
                type="text"
                value={info().licensee_name}
                onInput={(e) => updateInfo('licensee_name', e.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label>Pharmacist Name</label>
              <input
                type="text"
                value={info().pharmacist_name}
                onInput={(e) => updateInfo('pharmacist_name', e.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label>Pharmacist Reg. No.</label>
              <input
                type="text"
                value={info().pharmacist_reg_no}
                onInput={(e) => updateInfo('pharmacist_reg_no', e.currentTarget.value)}
              />
            </div>
            <div class="field" style={{ 'grid-column': '1 / -1' }}>
              <label>Premises Address</label>
              <input
                type="text"
                value={info().premises_address}
                onInput={(e) => updateInfo('premises_address', e.currentTarget.value)}
              />
            </div>
            <div class="field" style={{ 'grid-column': '1 / -1' }}>
              <label>
                Pharmacist Photo (auto-compressed data URL &le; {MAX_DATA_URL_LENGTH.toLocaleString()} chars)
              </label>
              <div class="row-inline">
                <input type="file" accept="image/*" onChange={handlePhotoUpload} />
                <Show when={info().pharmacist_photo_url}>
                  <span class="muted">
                    Current size: {info().pharmacist_photo_url.length.toLocaleString()} chars
                  </span>
                  <button
                    type="button"
                    class="btn"
                    onClick={() => updateInfo('pharmacist_photo_url', '')}
                  >
                    Clear
                  </button>
                </Show>
              </div>
            </div>
          </div>
        </section>

        <section class="card">
          <h3 style={{ margin: '0 0 8px' }}>Smart CSV Importer (Auto-Maps Headers Once)</h3>
          <p class="muted" style={{ margin: '0 0 12px' }}>
            Upload any CSV export from Marg, Vyapar, Busy, or Excel. Headers are auto-matched and remembered.
          </p>
          <div class="row-inline" style={{ 'margin-bottom': '12px' }}>
            <input type="file" accept=".csv,text/csv" onChange={handleCsvFile} />
            <button type="button" class="btn" onClick={() => parseCsvText(SAMPLE_CSV)}>
              Load Sample CSV
            </button>
          </div>

          <Show when={csvHeaders().length > 0}>
            <div class="form-grid" style={{ 'margin-bottom': '12px' }}>
              <For each={STOCK_COLUMNS}>
                {(col) => (
                  <div class="field">
                    <label>{col.label}</label>
                    <select
                      value={csvMapping()[col.key]}
                      onChange={(e) =>
                        setCsvMapping((prev) => ({
                          ...prev,
                          [col.key]: Number(e.currentTarget.value),
                        }))
                      }
                    >
                      <option value={-1}>— Skip / Unmapped —</option>
                      <For each={csvHeaders()}>
                        {(h, i) => <option value={i()}>{h}</option>}
                      </For>
                    </select>
                  </div>
                )}
              </For>
            </div>
            <div class="row-inline">
              <button type="button" class="btn primary" onClick={applyCsvImport}>
                Import {csvRows().length} Rows
              </button>
              <button
                type="button"
                class="btn"
                onClick={() => {
                  setCsvHeaders([]);
                  setCsvRows([]);
                }}
              >
                Cancel
              </button>
            </div>
          </Show>
        </section>

        <section class="card">
          <h3 style={{ margin: '0 0 10px' }}>Add / Manage Stock Rows ({stock().length})</h3>
          <form class="form-grid" style={{ 'margin-bottom': '14px' }} onSubmit={addMedicineRow}>
            <div class="field">
              <label>Brand Name</label>
              <input
                type="text"
                required
                value={newRow().brand_name}
                onInput={(e) => setNewRow((r) => ({ ...r, brand_name: e.currentTarget.value }))}
              />
            </div>
            <div class="field">
              <label>Generic / Salt</label>
              <input
                type="text"
                value={newRow().generic_name}
                onInput={(e) => setNewRow((r) => ({ ...r, generic_name: e.currentTarget.value }))}
              />
            </div>
            <div class="field">
              <label>Manufacturer</label>
              <input
                type="text"
                value={newRow().manufacturer_name}
                onInput={(e) => setNewRow((r) => ({ ...r, manufacturer_name: e.currentTarget.value }))}
              />
            </div>
            <div class="field">
              <label>PTR (INR)</label>
              <input
                type="number"
                step="0.01"
                value={newRow().ptr}
                onInput={(e) => setNewRow((r) => ({ ...r, ptr: parseFloat(e.currentTarget.value) || 0 }))}
              />
            </div>
            <div class="field">
              <label>PTC (INR)</label>
              <input
                type="number"
                step="0.01"
                value={newRow().ptc}
                onInput={(e) => setNewRow((r) => ({ ...r, ptc: parseFloat(e.currentTarget.value) || 0 }))}
              />
            </div>
            <div class="field">
              <label>Stock Status</label>
              <input
                type="text"
                value={newRow().stock_status}
                onInput={(e) => setNewRow((r) => ({ ...r, stock_status: e.currentTarget.value }))}
              />
            </div>
            <div style={{ 'grid-column': '1 / -1' }}>
              <button type="submit" class="btn primary">
                Add Medicine Row
              </button>
            </div>
          </form>

          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Brand</th>
                  <th>Generic</th>
                  <th class="num">PTR</th>
                  <th class="num">PTC</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                <For each={stock()}>
                  {(item, i) => (
                    <tr>
                      <td><strong>{item.brand_name}</strong></td>
                      <td>{item.generic_name}</td>
                      <td class="num">₹{item.ptr.toFixed(2)}</td>
                      <td class="num">₹{item.ptc.toFixed(2)}</td>
                      <td>{item.stock_status}</td>
                      <td class="num">
                        <button type="button" class="btn danger" onClick={() => removeRow(i())}>
                          Delete
                        </button>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </section>
      </Show>

      <Show when={tab() === 'qr'}>
        <section class="card">
          <div class="poster">
            <div class="pill" style={{ 'margin-bottom': '8px' }}>UPFSDA Compliance Portal</div>
            <h2>{info().pharmacy_name}</h2>
            <p class="muted" style={{ margin: '0 0 6px' }}>
              License No: <strong>{info().license_number || '—'}</strong>
            </p>
            <p class="muted" style={{ margin: 0 }}>
              Pharmacist: {info().pharmacist_name || '—'} ({info().pharmacist_reg_no || '—'})
            </p>
            <Show when={qrDataUrl()}>
              <img src={qrDataUrl()} alt="Pharmacy Stock & Pricing QR Code" />
            </Show>
            <p style={{ margin: '0 0 8px', 'font-weight': 600, 'font-size': '14px' }}>
              Scan for live medicine stock, PTR &amp; PTC prices
            </p>
            <div class="poster-url">{portalUrl()}</div>
          </div>
          <div class="row-inline no-print" style={{ 'justify-content': 'center', 'margin-top': '16px' }}>
            <button type="button" class="btn primary" onClick={() => window.print()}>
              Print Poster
            </button>
            <Show when={qrDataUrl()}>
              <a class="btn" href={qrDataUrl()} download="upfsda-qr-poster.png">
                Download QR PNG
              </a>
            </Show>
          </div>
        </section>
      </Show>
    </div>
  );
}
