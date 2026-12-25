import { createEffect, createMemo, createSignal, For, onMount, Show } from 'solid-js';
import Papa from 'papaparse';
import QRCode from 'qrcode';
import {
  checkPublicSharingStatus,
  createPortalSpreadsheet,
  DRIVE_FILE_SCOPE,
  findPortalSpreadsheet,
  INFO_TAB,
  isGisLoaded,
  loadPortalDataAuthenticated,
  requestGoogleAccessToken,
  savePortalData,
  setPublicReaderPermission,
  SPREADSHEET_TITLE,
  STOCK_TAB,
} from './googleApi';
import { detectHeaderRow, parseSpreadsheetFile, runBillImageOcr } from './importers';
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

type RoleView = 'client' | 'public' | 'qr' | 'admin';

const MAPPING_STORAGE_KEY = 'upfsda_csv_mapping_v1';
const THEME_STORAGE_KEY = 'upfsda_theme';
const GOOGLE_CLIENT_ID = ((import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined) ?? '').trim();

function getInitialTheme(): 'light' | 'dark' {
  const attr = document.documentElement.getAttribute('data-theme');
  if (attr === 'dark' || attr === 'light') return attr;
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // ignore
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

const EMPTY_PHARMACY: PharmacyInfo = {
  pharmacy_name: '',
  pharmacy_type: 'Hospital',
  license_number: '',
  licensee_name: '',
  premises_address: '',
  pharmacist_name: '',
  pharmacist_reg_no: '',
  pharmacist_photo_url: '',
  last_updated: '',
};

function formatDate(iso: string): string {
  if (!iso) return 'Not saved yet';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
}

export default function App() {
  const [role, setRole] = createSignal<RoleView>('client');
  const [theme, setTheme] = createSignal<'light' | 'dark'>(getInitialTheme());

  // OAuth session state
  const [accessToken, setAccessToken] = createSignal('');
  const [tokenExpiresAt, setTokenExpiresAt] = createSignal(0);
  const [sheetId, setSheetId] = createSignal('');
  const [dirty, setDirty] = createSignal(false);
  const [isPublicShared, setIsPublicShared] = createSignal<boolean | null>(null);

  // Public viewer state (reads strictly via gviz/tq, zero auth)
  const [publicSheetInput, setPublicSheetInput] = createSignal('');
  const [publicSheetId, setPublicSheetId] = createSignal('');
  const [publicInfo, setPublicInfo] = createSignal<PharmacyInfo | null>(null);
  const [publicStock, setPublicStock] = createSignal<StockItem[]>([]);
  const [publicFromCache, setPublicFromCache] = createSignal(false);
  const [publicSearch, setPublicSearch] = createSignal('');
  const [publicFilter, setPublicFilter] = createSignal<'all' | 'in' | 'out'>('all');

  // Client editor state (synced with real Google Sheet via Sheets API)
  const [info, setInfo] = createSignal<PharmacyInfo>({ ...EMPTY_PHARMACY });
  const [stock, setStock] = createSignal<StockItem[]>([]);

  // Feedback
  const [busy, setBusy] = createSignal(false);
  const [statusMsg, setStatusMsg] = createSignal('');
  const [errorMsg, setErrorMsg] = createSignal('');

  // Add row form
  const [newRow, setNewRow] = createSignal<StockItem>({
    manufacturer_name: '',
    brand_name: '',
    generic_name: '',
    ptr: 0,
    ptc: 0,
    stock_status: 'In Stock',
  });

  // Spreadsheet & OCR bill importer state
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
  const [ocrProgress, setOcrProgress] = createSignal<number | null>(null);
  const [ocrRawText, setOcrRawText] = createSignal('');
  const [ocrReviewItems, setOcrReviewItems] = createSignal<StockItem[]>([]);

  // QR poster
  const [qrDataUrl, setQrDataUrl] = createSignal('');

  const origin = () => window.location.origin;
  const activeShareSheetId = createMemo(() => sheetId() || publicSheetId());
  const publicPortalUrl = createMemo(() => {
    const base = window.location.href.split('?')[0].split('#')[0];
    const id = activeShareSheetId();
    return id ? `${base}?id=${encodeURIComponent(id)}` : base;
  });

  const isSignedIn = createMemo(() => Boolean(accessToken()) && Date.now() < tokenExpiresAt());

  const filteredPublicStock = createMemo(() => {
    const q = publicSearch().trim().toLowerCase();
    const f = publicFilter();
    return publicStock().filter((item) => {
      const isOut = item.stock_status.toLowerCase().includes('out');
      if (f === 'in' && isOut) return false;
      if (f === 'out' && !isOut) return false;
      if (!q) return true;
      return (
        item.brand_name.toLowerCase().includes(q) ||
        item.generic_name.toLowerCase().includes(q) ||
        item.manufacturer_name.toLowerCase().includes(q) ||
        item.stock_status.toLowerCase().includes(q)
      );
    });
  });

  function clearMessages() {
    setStatusMsg('');
    setErrorMsg('');
  }

  async function loadPublicById(id: string, bypassCache = false) {
    setBusy(true);
    clearMessages();
    try {
      if (bypassCache) {
        try {
          sessionStorage.removeItem(`upfsda_sheet_${id}`);
        } catch {
          // ignore
        }
      }
      const res = await fetchPublicSheetData(id);
      setPublicSheetId(id);
      setPublicInfo(res.info);
      setPublicStock(res.stock);
      setPublicFromCache(res.fromCache);
      setStatusMsg(
        `Public gviz/tq read succeeded (${res.stock.length} items${res.fromCache ? ', served from 60s cache' : ', live'}).`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to fetch public Google Sheet.');
      setPublicInfo(null);
      setPublicStock([]);
    } finally {
      setBusy(false);
    }
  }

  onMount(() => {
    const params = new URLSearchParams(window.location.search);
    const idParam = params.get('id');
    if (idParam) {
      const clean = extractSheetId(idParam);
      if (clean) {
        setPublicSheetInput(clean);
        setRole('public');
        void loadPublicById(clean);
      }
    }
  });

  createEffect(() => {
    const current = theme();
    document.documentElement.setAttribute('data-theme', current);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, current);
    } catch {
      // ignore
    }
  });

  function toggleTheme() {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }

  createEffect(() => {
    const url = publicPortalUrl();
    if (!url) return;
    void QRCode.toDataURL(url, { width: 440, margin: 2, errorCorrectionLevel: 'M' }).then(setQrDataUrl);
  });

  async function signInWithGoogle() {
    clearMessages();
    if (!GOOGLE_CLIENT_ID) {
      setErrorMsg('VITE_GOOGLE_CLIENT_ID is missing from the build configuration.');
      return;
    }
    setBusy(true);
    try {
      const { accessToken: token, expiresAt } = await requestGoogleAccessToken(GOOGLE_CLIENT_ID, 'select_account');
      setAccessToken(token);
      setTokenExpiresAt(expiresAt);

      const existing = await findPortalSpreadsheet(token);
      if (existing) {
        setSheetId(existing.id);
        setPublicSheetInput(existing.id);
        const data = await loadPortalDataAuthenticated(token, existing.id);
        setInfo(data.info);
        setStock(data.stock);
        setDirty(false);
        const shared = await checkPublicSharingStatus(token, existing.id).catch(() => null);
        setIsPublicShared(shared);
        setStatusMsg(`Signed in. Found existing sheet "${existing.name}" (${data.stock.length} items).`);
      } else {
        setSheetId('');
        setIsPublicShared(null);
        setStatusMsg(`Signed in. No "${SPREADSHEET_TITLE}" sheet found yet — click "Create My Portal Sheet".`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Google Sign-In failed.');
    } finally {
      setBusy(false);
    }
  }

  function signOut() {
    const token = accessToken();
    if (token && window.google?.accounts?.oauth2?.revoke) {
      window.google.accounts.oauth2.revoke(token, () => {});
    }
    setAccessToken('');
    setTokenExpiresAt(0);
    setSheetId('');
    setDirty(false);
    setIsPublicShared(null);
    clearMessages();
    setStatusMsg('Signed out.');
  }

  async function initializeNewSheet() {
    clearMessages();
    const token = accessToken();
    if (!token) {
      setErrorMsg('Sign in with Google first.');
      return;
    }
    setBusy(true);
    try {
      const initialInfo: PharmacyInfo = {
        ...info(),
        pharmacy_name: info().pharmacy_name || 'New UP Pharmacy',
        last_updated: new Date().toISOString(),
      };
      const newId = await createPortalSpreadsheet(token, initialInfo, stock());
      setSheetId(newId);
      setPublicSheetInput(newId);
      setInfo(initialInfo);
      setDirty(false);
      setIsPublicShared(true);
      setStatusMsg(`Created "${SPREADSHEET_TITLE}" (${newId}) and set sharing to Anyone with the link: Viewer.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create Google Sheet.');
    } finally {
      setBusy(false);
    }
  }

  async function saveChangesToSheet() {
    clearMessages();
    const token = accessToken();
    const id = sheetId();
    if (!token || !id) {
      setErrorMsg('Sign in and initialize your portal sheet before saving.');
      return;
    }
    setBusy(true);
    try {
      const updatedInfo: PharmacyInfo = { ...info(), last_updated: new Date().toISOString() };
      await savePortalData(token, id, updatedInfo, stock());
      setInfo(updatedInfo);
      setDirty(false);
      setStatusMsg(`Saved profile + ${stock().length} stock rows to Google Sheet. Opening your QR Poster…`);
      setRole('qr');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save to Google Sheet.');
    } finally {
      setBusy(false);
    }
  }

  async function repairPublicSharing() {
    clearMessages();
    const token = accessToken();
    const id = sheetId();
    if (!token || !id) return;
    setBusy(true);
    try {
      await setPublicReaderPermission(token, id);
      setIsPublicShared(true);
      setStatusMsg('Applied "Anyone with the link: Viewer" permission.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update sharing permissions.');
    } finally {
      setBusy(false);
    }
  }

  function updateInfo<K extends keyof PharmacyInfo>(key: K, value: PharmacyInfo[K]) {
    setInfo((prev) => ({ ...prev, [key]: value }));
    setDirty(true);
  }

  async function handlePhotoUpload(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    clearMessages();
    try {
      const dataUrl = await compressPhotoToDataUrl(file, MAX_DATA_URL_LENGTH);
      updateInfo('pharmacist_photo_url', dataUrl);
      setStatusMsg(`Compressed photo to ${dataUrl.length.toLocaleString()} chars (≤ 50k cell limit). Click Save.`);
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
    setDirty(true);
    setNewRow({
      manufacturer_name: '',
      brand_name: '',
      generic_name: '',
      ptr: 0,
      ptc: 0,
      stock_status: 'In Stock',
    });
    setErrorMsg('');
    setStatusMsg(`Added "${row.brand_name}" locally. Click "Save to Google Sheet" to persist.`);
  }

  function removeRow(index: number) {
    setStock((prev) => prev.filter((_, i) => i !== index));
    setDirty(true);
  }

  function applyHeadersAndRows(headers: string[], rows: string[][], sourceLabel: string) {
    const auto = autoMapHeaders(headers);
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
      // ignore
    }
    setCsvHeaders(headers);
    setCsvRows(rows);
    setCsvMapping(auto);
    setStatusMsg(`Loaded ${sourceLabel}: ${headers.length} columns, ${rows.length} rows. Verify mapping below.`);
  }

  async function handleUniversalBillUpload(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    clearMessages();
    setOcrRawText('');
    setOcrReviewItems([]);

    const lower = file.name.toLowerCase();
    const isImage = file.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp)$/.test(lower);
    const isSpreadsheet = /\.(xlsx|xls|ods|tsv)$/.test(lower);

    try {
      if (isImage) {
        setBusy(true);
        setOcrProgress(0);
        const { rawText, items } = await runBillImageOcr(file, (pct) => setOcrProgress(pct));
        setOcrRawText(rawText);
        setOcrReviewItems(items);
        setOcrProgress(null);
        setStatusMsg(
          items.length
            ? `OCR extracted ${items.length} candidate rows. Verify PTR/PTC carefully before staging.`
            : 'OCR finished, but no clean price lines were auto-detected. Check raw text below.',
        );
      } else if (isSpreadsheet) {
        setBusy(true);
        const parsed = await parseSpreadsheetFile(file);
        applyHeadersAndRows(parsed.headers, parsed.rows, parsed.label);
      } else {
        const text = await file.text();
        const result = Papa.parse<string[]>(text, { skipEmptyLines: true });
        if (result.data.length < 2) {
          setErrorMsg('File needs a header row and at least one data row.');
          return;
        }
        const cleaned = result.data.map((r) => r.map((c) => String(c ?? '').trim()));
        const headerIdx = detectHeaderRow(cleaned);
        applyHeadersAndRows(
          cleaned[headerIdx],
          cleaned.slice(headerIdx + 1),
          `${file.name} (header row ${headerIdx + 1})`,
        );
      }
    } catch (err) {
      setOcrProgress(null);
      setErrorMsg(err instanceof Error ? err.message : 'Failed to parse uploaded file.');
    } finally {
      setBusy(false);
      input.value = '';
    }
  }

  function updateOcrItem<K extends keyof StockItem>(index: number, key: K, value: StockItem[K]) {
    setOcrReviewItems((prev) => prev.map((row, i) => (i === index ? { ...row, [key]: value } : row)));
  }

  function stageOcrItems() {
    const items = ocrReviewItems().filter((r) => r.brand_name.trim().length > 0);
    if (!items.length) {
      setErrorMsg('No OCR rows to stage.');
      return;
    }
    setStock((prev) => [...items, ...prev]);
    setDirty(true);
    setOcrReviewItems([]);
    setOcrRawText('');
    setStatusMsg(`Staged ${items.length} OCR rows. Click "Save to Google Sheet" to persist.`);
  }

  function applyCsvImport() {
    const mapping = csvMapping();
    const headers = csvHeaders();
    const imported = mapCsvRows(csvRows(), mapping);
    if (!imported.length) {
      setErrorMsg('No valid rows found in CSV.');
      return;
    }
    try {
      const saved: Record<string, string> = {};
      (Object.keys(mapping) as StockColumnKey[]).forEach((k) => {
        if (mapping[k] >= 0 && headers[mapping[k]]) saved[k] = headers[mapping[k]];
      });
      localStorage.setItem(MAPPING_STORAGE_KEY, JSON.stringify(saved));
    } catch {
      // ignore
    }
    setStock((prev) => [...imported, ...prev]);
    setDirty(true);
    setCsvHeaders([]);
    setCsvRows([]);
    setStatusMsg(`Staged ${imported.length} rows from CSV. Click "Save to Google Sheet" to persist.`);
  }

  function openPublicFromInput(e: Event) {
    e.preventDefault();
    const clean = extractSheetId(publicSheetInput());
    if (!clean) {
      setErrorMsg('Enter a valid Google Sheet URL or Sheet ID.');
      return;
    }
    void loadPublicById(clean, true);
  }

  return (
    <div class="app">
      <header class="topbar no-print">
        <div class="brand">
          <div class="brand-badge">Rx</div>
          <div>
            <h1>UPFSDA Pharmacy Portal</h1>
            <p>Zero-Backend Google Drive + Sheets (End-to-End)</p>
          </div>
        </div>
        <div class="header-actions">
          <nav class="tabs" aria-label="Role views">
            <button class={`tab ${role() === 'client' ? 'active' : ''}`} onClick={() => setRole('client')}>
              Client
            </button>
            <button class={`tab ${role() === 'public' ? 'active' : ''}`} onClick={() => setRole('public')}>
              Public
            </button>
            <button class={`tab ${role() === 'qr' ? 'active' : ''}`} onClick={() => setRole('qr')}>
              QR Poster
            </button>
            <button class={`tab ${role() === 'admin' ? 'active' : ''}`} onClick={() => setRole('admin')}>
              Admin
            </button>
          </nav>
          <button
            type="button"
            class="btn theme-toggle"
            aria-label={theme() === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            title={theme() === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            onClick={toggleTheme}
          >
            {theme() === 'dark' ? 'Light' : 'Dark'}
          </button>
        </div>
      </header>

      <Show when={errorMsg()}>
        <div class="banner error no-print">{errorMsg()}</div>
      </Show>
      <Show when={statusMsg()}>
        <div class="banner ok no-print">{statusMsg()}</div>
      </Show>

      {/* ==================== CLIENT VIEW ==================== */}
      <Show when={role() === 'client'}>
        <Show when={!isSignedIn()}>
          <section class="card">
            <h2 style={{ margin: '0 0 8px' }}>Pharmacy Owner Sign-In</h2>
            <p class="muted" style={{ margin: '0 0 14px' }}>
              Signs in with Google using <code>{DRIVE_FILE_SCOPE}</code> to create or load your isolated{' '}
              <code>{SPREADSHEET_TITLE}</code> spreadsheet inside your own Google Drive.
            </p>
            <div class="row-inline">
              <button class="btn primary" disabled={busy()} onClick={() => void signInWithGoogle()}>
                {busy() ? 'Connecting…' : 'Sign in with Google'}
              </button>
            </div>
          </section>
        </Show>

        <Show when={isSignedIn()}>
          <section class="card">
            <div class="row-inline" style={{ 'justify-content': 'space-between' }}>
              <div>
                <strong>Signed in</strong>
                <div class="muted">
                  Sheet ID: <code>{sheetId() || 'Not created yet'}</code>
                  <Show when={isPublicShared() === true}> &bull; Publicly readable</Show>
                  <Show when={isPublicShared() === false}> &bull; NOT publicly shared</Show>
                </div>
              </div>
              <div class="row-inline">
                <Show when={!sheetId()}>
                  <button class="btn primary" disabled={busy()} onClick={() => void initializeNewSheet()}>
                    Create My Portal Sheet
                  </button>
                </Show>
                <Show when={sheetId()}>
                  <button class="btn primary" disabled={busy()} onClick={() => void saveChangesToSheet()}>
                    {dirty() ? 'Save Changes to Sheet *' : 'Save to Google Sheet'}
                  </button>
                  <button class="btn" onClick={() => setRole('qr')}>
                    View QR Poster
                  </button>
                  <button
                    class="btn"
                    onClick={() => {
                      setPublicSheetInput(sheetId());
                      setRole('public');
                      void loadPublicById(sheetId(), true);
                    }}
                  >
                    Open Public View
                  </button>
                </Show>
                <button class="btn" onClick={signOut}>
                  Sign Out
                </button>
              </div>
            </div>
          </section>

          <Show when={sheetId()}>
            <section class="card">
              <h3 style={{ margin: '0 0 12px' }}>Tab 1: {INFO_TAB}</h3>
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
                  <label>Pharmacy Type</label>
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
                  <label>Appointed Pharmacist Name</label>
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
                    Pharmacist Photo (compressed data URL &le; {MAX_DATA_URL_LENGTH.toLocaleString()} chars)
                  </label>
                  <div class="row-inline">
                    <input type="file" accept="image/*" onChange={handlePhotoUpload} />
                    <Show when={info().pharmacist_photo_url}>
                      <img
                        src={info().pharmacist_photo_url}
                        alt="Preview"
                        style={{ width: '48px', height: '56px', 'object-fit': 'cover', 'border-radius': '6px' }}
                      />
                      <span class="muted">
                        {info().pharmacist_photo_url.length.toLocaleString()} chars
                      </span>
                      <button type="button" class="btn" onClick={() => updateInfo('pharmacist_photo_url', '')}>
                        Clear
                      </button>
                    </Show>
                  </div>
                </div>
              </div>
            </section>

            <section class="card">
              <h3 style={{ margin: '0 0 8px' }}>Universal Bill / Inventory Importer ({STOCK_TAB})</h3>
              <p class="muted" style={{ margin: '0 0 10px' }}>
                Accepts <strong>Excel</strong> (<code>.xlsx</code>, <code>.xls</code>, <code>.ods</code>),{' '}
                <strong>CSV / TSV</strong> (Marg, Vyapar, Busy, Tally, GoFrugal), and{' '}
                <strong>Bill Images</strong> (<code>.jpg</code>, <code>.png</code>, <code>.webp</code> via local in-browser OCR).
              </p>
              <input
                type="file"
                accept=".csv,.tsv,.xlsx,.xls,.ods,text/csv,text/tab-separated-values,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,image/*"
                disabled={busy()}
                onChange={(e) => void handleUniversalBillUpload(e)}
              />

              <Show when={ocrProgress() !== null}>
                <div class="banner warn" style={{ 'margin-top': '12px' }}>
                  Running local OCR on bill image… {ocrProgress()}% (first run downloads ~15 MB English model).
                </div>
              </Show>

              <Show when={ocrReviewItems().length > 0}>
                <div class="banner warn" style={{ 'margin-top': '12px' }}>
                  <strong>Verify OCR numbers before saving:</strong> Local browser OCR can misread faded or skewed
                  pharmacy bills. Check brand, PTR, PTC, and stock below.
                </div>
                <div class="table-wrap" style={{ 'margin-bottom': '12px' }}>
                  <table>
                    <thead>
                      <tr>
                        <th>Brand</th>
                        <th>Generic / Salt</th>
                        <th>Manufacturer</th>
                        <th>PTR</th>
                        <th>PTC</th>
                        <th>Stock</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={ocrReviewItems()}>
                        {(item, i) => (
                          <tr>
                            <td>
                              <input
                                type="text"
                                value={item.brand_name}
                                onInput={(e) => updateOcrItem(i(), 'brand_name', e.currentTarget.value)}
                              />
                            </td>
                            <td>
                              <input
                                type="text"
                                value={item.generic_name}
                                onInput={(e) => updateOcrItem(i(), 'generic_name', e.currentTarget.value)}
                              />
                            </td>
                            <td>
                              <input
                                type="text"
                                value={item.manufacturer_name}
                                onInput={(e) => updateOcrItem(i(), 'manufacturer_name', e.currentTarget.value)}
                              />
                            </td>
                            <td>
                              <input
                                type="number"
                                step="0.01"
                                style={{ width: '90px' }}
                                value={item.ptr}
                                onInput={(e) => updateOcrItem(i(), 'ptr', parseFloat(e.currentTarget.value) || 0)}
                              />
                            </td>
                            <td>
                              <input
                                type="number"
                                step="0.01"
                                style={{ width: '90px' }}
                                value={item.ptc}
                                onInput={(e) => updateOcrItem(i(), 'ptc', parseFloat(e.currentTarget.value) || 0)}
                              />
                            </td>
                            <td>
                              <input
                                type="text"
                                style={{ width: '130px' }}
                                value={item.stock_status}
                                onInput={(e) => updateOcrItem(i(), 'stock_status', e.currentTarget.value)}
                              />
                            </td>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </div>
                <div class="row-inline">
                  <button type="button" class="btn primary" onClick={stageOcrItems}>
                    Stage {ocrReviewItems().length} Verified OCR Rows
                  </button>
                  <button
                    type="button"
                    class="btn"
                    onClick={() => {
                      setOcrReviewItems([]);
                      setOcrRawText('');
                    }}
                  >
                    Discard
                  </button>
                </div>
              </Show>

              <Show when={ocrRawText()}>
                <details style={{ 'margin-top': '10px' }}>
                  <summary class="muted" style={{ cursor: 'pointer' }}>View raw OCR text</summary>
                  <pre class="poster-url" style={{ 'white-space': 'pre-wrap', 'text-align': 'left', 'margin-top': '6px' }}>
                    {ocrRawText()}
                  </pre>
                </details>
              </Show>

              <Show when={csvHeaders().length > 0}>
                <div class="form-grid" style={{ margin: '12px 0' }}>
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
                          <option value={-1}>— Skip —</option>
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
                    Stage {csvRows().length} Rows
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
              <h3 style={{ margin: '0 0 10px' }}>Tab 2: {STOCK_TAB} ({stock().length} rows)</h3>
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
                  <button type="submit" class="btn primary">Add Row</button>
                </div>
              </form>

              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Brand</th>
                      <th>Generic</th>
                      <th>Manufacturer</th>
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
                          <td>{item.manufacturer_name}</td>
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
        </Show>
      </Show>

      {/* ==================== PUBLIC VIEW ==================== */}
      <Show when={role() === 'public'}>
        <section class="card no-print">
          <form class="row-inline" onSubmit={openPublicFromInput}>
            <input
              type="text"
              style={{ flex: '1 1 320px' }}
              placeholder="Paste public Google Sheet ID or URL to simulate QR scan"
              value={publicSheetInput()}
              onInput={(e) => setPublicSheetInput(e.currentTarget.value)}
            />
            <button type="submit" class="btn primary" disabled={busy()}>
              {busy() ? 'Fetching…' : 'Fetch Public Sheet'}
            </button>
          </form>
        </section>

        <Show when={publicInfo()}>
          {(infoData) => (
            <>
              <section class="card">
                <div class="profile-grid">
                  <Show
                    when={infoData().pharmacist_photo_url}
                    fallback={<div class="avatar">No<br />Photo</div>}
                  >
                    <img class="avatar" src={infoData().pharmacist_photo_url} alt={infoData().pharmacist_name} />
                  </Show>
                  <div>
                    <div class="profile-title">
                      <h2>{infoData().pharmacy_name || 'Unnamed Pharmacy'}</h2>
                      <span class="pill">{infoData().pharmacy_type} Pharmacy</span>
                      <span class="pill">{publicFromCache() ? '60s Cache' : 'Live gviz/tq'}</span>
                    </div>
                    <div class="meta-grid">
                      <div class="meta-item">
                        <span>License Number</span>
                        <strong>{infoData().license_number || '—'}</strong>
                      </div>
                      <div class="meta-item">
                        <span>Licensee Name</span>
                        <strong>{infoData().licensee_name || '—'}</strong>
                      </div>
                      <div class="meta-item">
                        <span>Appointed Pharmacist</span>
                        <strong>{infoData().pharmacist_name || '—'}</strong>
                      </div>
                      <div class="meta-item">
                        <span>Pharmacist Reg. No.</span>
                        <strong>{infoData().pharmacist_reg_no || '—'}</strong>
                      </div>
                      <div class="meta-item">
                        <span>Premises Address</span>
                        <strong>{infoData().premises_address || '—'}</strong>
                      </div>
                      <div class="meta-item">
                        <span>Last Updated</span>
                        <strong>{formatDate(infoData().last_updated)}</strong>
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
                    value={publicSearch()}
                    onInput={(e) => setPublicSearch(e.currentTarget.value)}
                  />
                  <select
                    aria-label="Stock filter"
                    value={publicFilter()}
                    onChange={(e) => setPublicFilter(e.currentTarget.value as 'all' | 'in' | 'out')}
                  >
                    <option value="all">All Stock ({publicStock().length})</option>
                    <option value="in">In Stock</option>
                    <option value="out">Out of Stock</option>
                  </select>
                </div>

                <div class="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Brand</th>
                        <th>Generic / Salt</th>
                        <th>Manufacturer</th>
                        <Show when={infoData().pharmacy_type === 'Hospital'}>
                          <th class="num">PTR (₹)</th>
                        </Show>
                        <th class="num">PTC (₹)</th>
                        <th>Stock</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={filteredPublicStock()}>
                        {(item) => {
                          const isOut = () => item.stock_status.toLowerCase().includes('out');
                          return (
                            <tr>
                              <td><strong>{item.brand_name}</strong></td>
                              <td>{item.generic_name}</td>
                              <td>{item.manufacturer_name}</td>
                              <Show when={infoData().pharmacy_type === 'Hospital'}>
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
                  <Show when={filteredPublicStock().length === 0}>
                    <p class="muted" style={{ 'text-align': 'center', padding: '16px 0 6px' }}>
                      No matching medicines found.
                    </p>
                  </Show>
                </div>
              </section>
            </>
          )}
        </Show>
      </Show>

      {/* ==================== QR POSTER ==================== */}
      <Show when={role() === 'qr'}>
        <section class="card">
          <Show
            when={activeShareSheetId()}
            fallback={
              <p class="muted" style={{ 'text-align': 'center' }}>
                Sign in as a Client and create your sheet (or load a public Sheet ID) to generate a live QR poster.
              </p>
            }
          >
            <div class="poster">
              <div class="pill" style={{ 'margin-bottom': '8px' }}>UPFSDA Compliance Portal</div>
              <h2>{(sheetId() ? info().pharmacy_name : publicInfo()?.pharmacy_name) || 'Pharmacy'}</h2>
              <p class="muted" style={{ margin: '0 0 6px' }}>
                License No:{' '}
                <strong>{(sheetId() ? info().license_number : publicInfo()?.license_number) || '—'}</strong>
              </p>
              <Show when={qrDataUrl()}>
                <img src={qrDataUrl()} alt="Pharmacy QR Code" />
              </Show>
              <p style={{ margin: '0 0 8px', 'font-weight': 600, 'font-size': '14px' }}>
                Scan for live medicine stock, PTR &amp; PTC prices
              </p>
              <div class="poster-url">{publicPortalUrl()}</div>
            </div>
            <div class="row-inline no-print" style={{ 'justify-content': 'center', 'margin-top': '16px' }}>
              <button
                type="button"
                class="btn"
                onClick={() => {
                  void navigator.clipboard?.writeText(publicPortalUrl());
                  setStatusMsg('Copied public QR link to clipboard.');
                }}
              >
                Copy Public Link
              </button>
              <a class="btn" href={publicPortalUrl()} target="_blank" rel="noreferrer">
                Open Public Page
              </a>
              <button type="button" class="btn primary" onClick={() => window.print()}>
                Print Poster
              </button>
              <Show when={qrDataUrl()}>
                <a class="btn" href={qrDataUrl()} download="upfsda-qr-poster.png">
                  Download QR PNG
                </a>
              </Show>
            </div>
          </Show>
        </section>
      </Show>

      {/* ==================== ADMIN VIEW ==================== */}
      <Show when={role() === 'admin'}>
        <section class="card">
          <h3 style={{ margin: '0 0 10px' }}>Diagnostics &amp; Sheet Controls</h3>
          <div class="meta-grid" style={{ 'margin-bottom': '14px' }}>
            <div class="meta-item">
              <span>Current Origin</span>
              <code>{origin()}</code>
            </div>
            <div class="meta-item">
              <span>OAuth Configured</span>
              <strong>{GOOGLE_CLIENT_ID ? 'Yes (build-time)' : 'Missing'}</strong>
            </div>
            <div class="meta-item">
              <span>GIS Script Loaded</span>
              <strong>{isGisLoaded() ? 'Yes' : 'Not yet'}</strong>
            </div>
            <div class="meta-item">
              <span>OAuth Scope</span>
              <code>{DRIVE_FILE_SCOPE}</code>
            </div>
            <div class="meta-item">
              <span>Session Status</span>
              <strong>{isSignedIn() ? 'Authenticated' : 'Signed out'}</strong>
            </div>
            <div class="meta-item">
              <span>Active Sheet ID</span>
              <code>{activeShareSheetId() || 'None'}</code>
            </div>
            <div class="meta-item">
              <span>Public Link Sharing</span>
              <strong>
                {isPublicShared() === null ? 'Unknown' : isPublicShared() ? 'Anyone: Viewer' : 'Restricted'}
              </strong>
            </div>
          </div>

          <Show when={sheetId()}>
            <div class="row-inline">
              <a
                class="btn"
                href={`https://docs.google.com/spreadsheets/d/${sheetId()}/edit`}
                target="_blank"
                rel="noreferrer"
              >
                Open Sheet in Google Drive
              </a>
              <button type="button" class="btn" disabled={busy()} onClick={() => void repairPublicSharing()}>
                Re-apply Public Viewer Permission
              </button>
              <button type="button" class="btn primary" disabled={busy()} onClick={() => void initializeNewSheet()}>
                Re-initialize New Sheet
              </button>
            </div>
          </Show>
        </section>
      </Show>
    </div>
  );
}
