import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildRegistryShards, parseRegistryEntriesFromGviz, REGISTRY_TAB } from '../src/registry.ts';
import { stripGvizJsonp } from '../src/utils.ts';

const registrySheetId = (process.env.VITE_REGISTRY_SHEET_ID ?? process.env.REGISTRY_SHEET_ID ?? '').trim();
const outDir = path.resolve(process.env.REGISTRY_OUT_DIR ?? 'dist/r');
const maxAttempts = 3;

async function fetchWithRetry(url: string, attempts = maxAttempts): Promise<string> {
  let lastError: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching registry`);
      }
      const text = await res.text();
      // Validate JSONP immediately so HTML rate-limit interstitials trigger a retry
      stripGvizJsonp(text);
      return text;
    } catch (err) {
      lastError = err;
      if (i < attempts) {
        await new Promise((r) => setTimeout(r, 1500 * i));
      }
    }
  }
  throw lastError;
}

async function main(): Promise<void> {
  if (!registrySheetId) {
    throw new Error('Missing VITE_REGISTRY_SHEET_ID (or REGISTRY_SHEET_ID) environment variable.');
  }

  const url = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(registrySheetId)}/gviz/tq?tqx=out:json&sheet=${encodeURIComponent(REGISTRY_TAB)}`;
  const raw = await fetchWithRetry(url);
  const payload = stripGvizJsonp(raw);
  const entries = parseRegistryEntriesFromGviz(payload);
  const shards = buildRegistryShards(entries);

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  const shardKeys = Object.keys(shards).sort();
  let totalBytes = 0;
  let maxShardBytes = 0;

  for (const key of shardKeys) {
    const json = JSON.stringify(shards[key]);
    const bytes = Buffer.byteLength(json, 'utf8');
    totalBytes += bytes;
    if (bytes > maxShardBytes) maxShardBytes = bytes;
    await writeFile(path.join(outDir, `${key}.json`), json, 'utf8');
  }

  const meta = {
    generatedAt: new Date().toISOString(),
    count: entries.length,
    shards: shardKeys.length,
    totalBytes,
    maxShardBytes,
  };
  await writeFile(path.join(outDir, '_meta.json'), JSON.stringify(meta), 'utf8');

  console.log(
    `Exported ${entries.length} pharmacies across ${shardKeys.length} shards ` +
      `(total ${(totalBytes / 1024).toFixed(2)} KB, max ${(maxShardBytes / 1024).toFixed(2)} KB) -> ${outDir}`,
  );
}

main().catch((err) => {
  console.error('Registry export failed:', err);
  process.exit(1);
});
