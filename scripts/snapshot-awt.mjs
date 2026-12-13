#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const SNAPSHOT_DIR = join(REPO_ROOT, 'public', 'awt-snapshot');
const COMPETITIONS_DIR = join(SNAPSHOT_DIR, 'competitions');

const API_BASE = 'https://acroworldtour.com/api/v1';
const REQUEST_DELAY_MS = 200;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RETRIES = 3;
const VOLATILE_COMPARISON_KEYS = new Set(['last_update']);

async function main() {
  console.log(`Fetching competition list from ${API_BASE}/competitions`);
  const { items } = await fetchJson(`${API_BASE}/competitions`);
  if (!Array.isArray(items)) {
    throw new Error('Expected an items array from /competitions');
  }

  const solo = items.filter((c) => c.type === 'solo');
  console.log(`${items.length} total / ${solo.length} published solo`);

  const nonClosed = solo.filter((c) => c.state !== 'closed');
  if (nonClosed.length > 0) {
    console.log('Skipping non-closed competitions:');
    for (const c of nonClosed) {
      console.log(`  ${c.code}  state=${c.state}  ${c.name}`);
    }
  }
  const eligible = solo.filter((c) => c.state === 'closed');
  if (eligible.length === 0) {
    throw new Error('No closed solo competitions returned; keeping the current snapshot');
  }
  console.log(`${eligible.length} closed competitions selected`);

  const snapshots = new Map();
  let archivedFlights = 0;
  for (const summary of eligible) {
    if (snapshots.has(summary.id)) {
      throw new Error(`Duplicate competition ID: ${summary.id}`);
    }
    console.log(`  Fetching ${summary.code} ...`);
    const detail = await fetchCompetitionSnapshot(summary);
    const path = join(COMPETITIONS_DIR, `${detail._id}.json`);
    const previous = await readExistingSnapshot(path);
    archivedFlights += retainArchivedFlights(detail, previous);
    snapshots.set(summary.id, detail);
  }

  await mkdir(COMPETITIONS_DIR, { recursive: true });
  const stats = { added: 0, updated: 0, unchanged: 0, removed: 0 };
  for (const [id, detail] of snapshots) {
    const path = join(COMPETITIONS_DIR, `${id}.json`);
    const change = await writeIfChanged(path, detail, { pretty: false });
    stats[change] += 1;
  }

  const index = eligible.map(({ id, ...summary }) => ({ _id: id, ...summary }));
  await writeIfChanged(join(SNAPSHOT_DIR, 'index.json'), index, { pretty: true });
  stats.removed = await pruneStale(
    COMPETITIONS_DIR,
    new Set(index.map(({ _id }) => `${_id}.json`)),
  );
  const meta = {
    fetchedAt: new Date().toISOString(),
    count: index.length,
    source: API_BASE,
  };
  await writeSnapshotFile(
    join(SNAPSHOT_DIR, 'meta.json'),
    JSON.stringify(meta, null, 2) + '\n',
  );

  console.log('');
  console.log(
    `Done. added=${stats.added} updated=${stats.updated} unchanged=${stats.unchanged} removed=${stats.removed}`,
  );
  console.log(`Retained ${archivedFlights} archived flights`);
  console.log(`Snapshot at ${SNAPSHOT_DIR}`);
}

/** Fetch a v1 competition and its ordered, zero-based runs in the import format. */
export async function fetchCompetitionSnapshot(summary) {
  if (
    typeof summary.id !== 'string' || !/^[\w-]+$/.test(summary.id) ||
    typeof summary.code !== 'string' || !summary.code
  ) {
    throw new Error('Expected a competition ID and code');
  }
  const url = `${API_BASE}/competitions/${encodeURIComponent(summary.code)}`;
  const { id, runs, results, ...competition } = await fetchJson(url);
  if (
    id !== summary.id || competition.code !== summary.code ||
    competition.state !== 'closed' || !Array.isArray(runs) ||
    !results || typeof results !== 'object' || Array.isArray(results)
  ) {
    throw new Error(`Unexpected competition response from ${url}`);
  }

  const indexes = runs.map((run) => run.index).sort((a, b) => a - b);
  const runsResults = [];
  for (const [position, index] of indexes.entries()) {
    if (index !== position) throw new Error(`Unexpected run indexes from ${url}`);
    const runUrl = `${url}/runs/${index}`;
    const run = await fetchJson(runUrl);
    if (run.index !== index || !Array.isArray(run.flights)) {
      throw new Error(`Unexpected run response from ${runUrl}`);
    }
    runsResults.push({ results: { overall: run.flights } });
  }

  return {
    _id: id,
    ...competition,
    results: { results, runs_results: runsResults },
  };
}

/** Keep previously published flights missing from the same competition and run. */
export function retainArchivedFlights(snapshot, previous) {
  if (previous?._id !== snapshot._id) return 0;
  let retained = 0;
  for (const [index, run] of snapshot.results.runs_results.entries()) {
    const flights = run.results.overall;
    const previousFlights = previous.results?.runs_results?.[index]?.results?.overall ?? [];
    const pilotIds = new Set(flights.map((flight) => flight.pilot?.civlid));
    for (const flight of previousFlights) {
      const civlid = flight.pilot?.civlid;
      if (civlid == null || pilotIds.has(civlid)) continue;
      flights.push(flight);
      pilotIds.add(civlid);
      retained += 1;
    }
  }
  return retained;
}

async function readExistingSnapshot(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`Cannot read previous snapshot ${path}`, { cause: err });
  }
}

async function fetchJson(url) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        if (response.status >= 500 && attempt < MAX_RETRIES) {
          lastError = new Error(`HTTP ${response.status} ${response.statusText}`);
          await sleep(500 * 2 ** (attempt - 1));
          continue;
        }
        throw new Error(`HTTP ${response.status} ${response.statusText} for ${url}`);
      }
      const payload = await response.json();
      await sleep(REQUEST_DELAY_MS);
      return payload;
    } catch (err) {
      lastError = err;
      if (attempt < MAX_RETRIES) {
        await sleep(500 * 2 ** (attempt - 1));
        continue;
      }
      throw new Error(
        `Failed to fetch ${url} after ${MAX_RETRIES} attempts: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
  throw lastError ?? new Error(`Unknown fetch failure for ${url}`);
}

async function writeIfChanged(path, payload, { pretty }) {
  const next = (pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload)) + '\n';
  let prev = null;
  try {
    prev = await readFile(path, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (prev === null) {
    await writeSnapshotFile(path, next);
    return 'added';
  }
  let prevPayload;
  try {
    prevPayload = JSON.parse(prev);
  } catch {
    await writeSnapshotFile(path, next);
    return 'updated';
  }
  if (
    snapshotComparisonHash(prevPayload) === snapshotComparisonHash(payload)
  ) {
    return 'unchanged';
  }
  await writeSnapshotFile(path, next);
  return 'updated';
}

async function writeSnapshotFile(path, content) {
  const pending = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(pending, content, 'utf8');
    await rename(pending, path);
  } finally {
    await rm(pending, { force: true });
  }
}

async function pruneStale(dir, keep) {
  let removed = 0;
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    if (keep.has(entry)) continue;
    await rm(join(dir, entry));
    removed += 1;
    console.log(`  removed stale ${entry}`);
  }
  return removed;
}

function hash(s) {
  return createHash('sha1').update(s).digest('hex');
}

/** Hash a snapshot payload while excluding volatile upstream metadata. */
export function snapshotComparisonHash(payload) {
  return hash(
    JSON.stringify(normalizeForComparison(payload, VOLATILE_COMPARISON_KEYS)),
  );
}

function normalizeForComparison(value, ignoredKeys) {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForComparison(item, ignoredKeys));
  }
  if (value === null || typeof value !== 'object') return value;

  return Object.fromEntries(
    Object.keys(value)
      .filter((key) => !ignoredKeys.has(key))
      .sort()
      .map((key) => [key, normalizeForComparison(value[key], ignoredKeys)]),
  );
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
