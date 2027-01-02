/* Daily EPA ECHO + 3-Layer OSHA Data Sync Script (zero external dependencies)
 * Runs via GitHub Actions (.github/workflows/daily-sync.yml) or manually:
 *   node scripts/sync-daily-data.mjs
 * Outputs clean public-record JSON to data/daily-snapshot.json.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const SNAPSHOT_PATH = path.join(DATA_DIR, 'daily-snapshot.json');

const EPA_QCOLUMNS = '1,2,3,4,5,6,17,18,36,37,38,45,56,57,62,63,64,65,66,67,68,100,101,103,104,144,160,162';
const OSHA_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; PenaltyIndex-DailySync/1.0; +https://github.com)',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

const ALLOWED_STATES = new Set([
  'AL','AK','AZ','AR','CA','CO','CT','DE','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA','ME','MD',
  'MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI','SC',
  'SD','TN','TX','UT','VT','VA','WA','WV','WI','WY','DC',
]);

function parseUsd(val) {
  const num = Number(String(val || '0').replace(/[^0-9.]/g, ''));
  return Number.isFinite(num) ? Math.round(num) : 0;
}

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  const s = String(text || '');
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i += 1;
      row.push(cell);
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    if (row.some((c) => c !== '')) rows.push(row);
  }
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((cols) => {
    const obj = {};
    for (let i = 0; i < headers.length; i += 1) {
      obj[headers[i]] = cols[i] !== undefined ? cols[i].trim() : '';
    }
    return obj;
  });
}

const MAX_NATIONAL_EPA = 2500;
const MAX_PER_STATE_EPA = 45;
const MAX_OSHA_NEWS = 150;

function parseFacilityDateScore(f) {
  const s = String(f.FacDateLastPenalty || f.FacDateLastFormalAction || f.FacDateLastInspection || '').trim();
  const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return m ? Number(`${m[3]}${m[1]}${m[2]}`) : 0;
}

async function fetchEpaSweep({ majOnly, penFilter, pages, pageSize }, signal) {
  const searchUrl = new URL('https://echodata.epa.gov/echo/echo_rest_services.get_facilities');
  searchUrl.searchParams.set('output', 'JSON');
  searchUrl.searchParams.set('p_act', 'Y');
  if (majOnly) searchUrl.searchParams.set('p_maj', 'Y');
  if (penFilter) searchUrl.searchParams.set('p_pen', penFilter);

  const initResp = await fetch(searchUrl.toString(), { signal, headers: { Accept: 'application/json' } });
  if (!initResp.ok) throw new Error(`EPA ECHO init (${penFilter || 'ALL'}) HTTP ${initResp.status}`);
  const initJson = await initResp.json();
  const qid = initJson?.Results?.QueryID;
  if (!qid) throw new Error('EPA ECHO returned no QueryID');

  const collected = [];
  for (const pageno of pages) {
    const qidUrl = new URL('https://echodata.epa.gov/echo/echo_rest_services.get_qid');
    qidUrl.searchParams.set('output', 'JSON');
    qidUrl.searchParams.set('qid', String(qid));
    qidUrl.searchParams.set('pageno', String(pageno));
    qidUrl.searchParams.set('responseset', String(pageSize));
    qidUrl.searchParams.set('qcolumns', EPA_QCOLUMNS);

    const pageResp = await fetch(qidUrl.toString(), { signal, headers: { Accept: 'application/json' } });
    if (!pageResp.ok) break;
    const pageJson = await pageResp.json();
    const rows = Array.isArray(pageJson?.Results?.Facilities) ? pageJson.Results.Facilities : [];
    if (rows.length === 0) break;
    collected.push(...rows);
    if (rows.length < pageSize) break;
  }
  return collected;
}

function selectBalancedStateSlice(list) {
  const big = list
    .filter((f) => parseUsd(f.FacTotalPenalties) >= 50000)
    .sort((a, b) => parseUsd(b.FacTotalPenalties) - parseUsd(a.FacTotalPenalties));
  const mid = list
    .filter((f) => {
      const p = parseUsd(f.FacTotalPenalties);
      return p >= 10000 && p < 50000;
    })
    .sort((a, b) => parseFacilityDateScore(b) - parseFacilityDateScore(a) || parseUsd(b.FacTotalPenalties) - parseUsd(a.FacTotalPenalties));
  const small = list
    .filter((f) => {
      const p = parseUsd(f.FacTotalPenalties);
      return p > 0 && p < 10000;
    })
    .sort((a, b) => parseFacilityDateScore(b) - parseFacilityDateScore(a) || parseUsd(b.FacTotalPenalties) - parseUsd(a.FacTotalPenalties));

  const picked = new Map();
  const take = (arr, limit) => {
    for (const f of arr) {
      if (picked.size >= MAX_PER_STATE_EPA) break;
      const id = String(f.RegistryID || '').trim();
      if (!id || picked.has(id)) continue;
      picked.set(id, f);
      if (--limit <= 0) break;
    }
  };

  take(big, 20);
  take(mid, 15);
  take(small, 10);

  if (picked.size < MAX_PER_STATE_EPA) {
    take([...big, ...mid, ...small], MAX_PER_STATE_EPA - picked.size);
  }
  return Array.from(picked.values()).sort((a, b) => parseUsd(b.FacTotalPenalties) - parseUsd(a.FacTotalPenalties));
}

async function syncEpaEcho(prevSnapshot, signal) {
  const daySeed = Math.floor(Date.now() / (24 * 60 * 60 * 1000));
  const rotatingSmallPage = (daySeed % 20) + 1;

  // Sweep 1: all active major facilities > $10,000 (captures 100% of major big/midsize fines across all 50 states)
  // Sweep 2: rotating active GT0 facilities including non-major small & midsize fines ($1 - $10,000+)
  const [majorRows, smallMidRows] = await Promise.all([
    fetchEpaSweep({ majOnly: true, penFilter: 'GT10000', pages: [1, 2, 3], pageSize: 5000 }, signal),
    fetchEpaSweep({ majOnly: false, penFilter: 'GT0', pages: [rotatingSmallPage], pageSize: 1500 }, signal),
  ]);

  const raw = [...majorRows, ...smallMidRows];

  // Capped merge: seed from previously archived facilities, then upsert fresh EPA records by RegistryID
  const mergedById = new Map();
  const prevPool = [
    ...(Array.isArray(prevSnapshot?.epaNationalFacilities) ? prevSnapshot.epaNationalFacilities : []),
    ...Object.values(prevSnapshot?.epaByState || {}).flat(),
  ];
  for (const oldFac of prevPool) {
    const id = String(oldFac?.RegistryID || '').trim();
    const st = String(oldFac?.FacState || '').trim().toUpperCase();
    if (id && ALLOWED_STATES.has(st) && parseUsd(oldFac.FacTotalPenalties) > 0) {
      mergedById.set(id, oldFac);
    }
  }

  let newlyAdded = 0;
  for (const f of raw) {
    const id = String(f?.RegistryID || '').trim();
    const st = String(f?.FacState || '').trim().toUpperCase();
    if (!id || !ALLOWED_STATES.has(st) || parseUsd(f.FacTotalPenalties) <= 0) continue;
    if (!mergedById.has(id)) newlyAdded += 1;
    mergedById.set(id, f);
  }

  const byState = {};
  for (const f of mergedById.values()) {
    const st = String(f.FacState || '').trim().toUpperCase();
    if (!byState[st]) byState[st] = [];
    byState[st].push(f);
  }

  for (const st of Object.keys(byState)) {
    byState[st] = selectBalancedStateSlice(byState[st]);
  }

  // Keep every state's balanced slice first, then fill up to MAX_NATIONAL_EPA across big, midsize, and small tiers
  const cappedPool = new Map();
  for (const stList of Object.values(byState)) {
    for (const f of stList) {
      const id = String(f.RegistryID || '').trim();
      if (id && !cappedPool.has(id)) cappedPool.set(id, f);
    }
  }

  const allMerged = Array.from(mergedById.values());
  const bigAll = allMerged
    .filter((f) => parseUsd(f.FacTotalPenalties) >= 50000)
    .sort((a, b) => parseUsd(b.FacTotalPenalties) - parseUsd(a.FacTotalPenalties));
  const midAll = allMerged
    .filter((f) => {
      const p = parseUsd(f.FacTotalPenalties);
      return p >= 10000 && p < 50000;
    })
    .sort((a, b) => parseFacilityDateScore(b) - parseFacilityDateScore(a) || parseUsd(b.FacTotalPenalties) - parseUsd(a.FacTotalPenalties));
  const smallAll = allMerged
    .filter((f) => {
      const p = parseUsd(f.FacTotalPenalties);
      return p > 0 && p < 10000;
    })
    .sort((a, b) => parseFacilityDateScore(b) - parseFacilityDateScore(a) || parseUsd(b.FacTotalPenalties) - parseUsd(a.FacTotalPenalties));

  const fillTier = (arr, targetAdded) => {
    let added = 0;
    for (const f of arr) {
      if (cappedPool.size >= MAX_NATIONAL_EPA || added >= targetAdded) break;
      const id = String(f.RegistryID || '').trim();
      if (id && !cappedPool.has(id)) {
        cappedPool.set(id, f);
        added += 1;
      }
    }
  };

  fillTier(bigAll, 500);
  fillTier(midAll, 300);
  fillTier(smallAll, 300);
  fillTier([...bigAll, ...midAll, ...smallAll], MAX_NATIONAL_EPA);

  const topNational = Array.from(cappedPool.values())
    .sort((a, b) => parseUsd(b.FacTotalPenalties) - parseUsd(a.FacTotalPenalties))
    .slice(0, MAX_NATIONAL_EPA);

  const tierCounts = { big: 0, midsize: 0, small: 0 };
  for (const f of topNational) {
    const p = parseUsd(f.FacTotalPenalties);
    if (p >= 50000) tierCounts.big += 1;
    else if (p >= 10000) tierCounts.midsize += 1;
    else tierCounts.small += 1;
  }

  return {
    totalFetched: raw.length,
    newlyAdded,
    statesCovered: Object.keys(byState).length,
    tierCounts,
    topNational,
    byState,
  };
}

async function syncOshaNewsLinks(prevSnapshot, signal) {
  const resp = await fetch('https://www.osha.gov/news/newsreleases', { signal, headers: OSHA_HEADERS });
  if (!resp.ok) throw new Error(`OSHA news HTTP ${resp.status}`);
  const html = await resp.text();
  const byUrl = new Map();
  for (const m of html.matchAll(/<a[^>]+href="(\/news\/newsreleases\/[^"\/]+\/\d{8}[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = `https://www.osha.gov${m[1]}`;
    if (byUrl.has(url)) continue;
    const title = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (/cites|cited|agrees to pay|penalt|fines|hazards|violations|fatality|endangering|retaliat/i.test(title)) {
      byUrl.set(url, { url, title });
    }
    if (byUrl.size >= 40) break;
  }
  for (const oldLink of Array.isArray(prevSnapshot?.oshaNewsIndex) ? prevSnapshot.oshaNewsIndex : []) {
    if (byUrl.size >= MAX_OSHA_NEWS) break;
    if (oldLink?.url && !byUrl.has(oldLink.url)) {
      byUrl.set(oldLink.url, oldLink);
    }
  }
  return Array.from(byUrl.values()).slice(0, MAX_OSHA_NEWS);
}

async function checkHfCsvCounts(signal) {
  const sources = {
    smallMid: 'https://huggingface.co/datasets/SpecStreamAI/us-osha-safety-inspections-penalties-2026/raw/main/sample.csv',
    repeat: 'https://huggingface.co/datasets/SpecStreamAI/osha-repeat-violation-inspections/raw/main/sample.csv',
  };
  const counts = {};
  for (const [key, url] of Object.entries(sources)) {
    const resp = await fetch(url, { signal, headers: { 'User-Agent': OSHA_HEADERS['User-Agent'] } });
    if (!resp.ok) throw new Error(`HF ${key} HTTP ${resp.status}`);
    const rows = parseCsvRows(await resp.text());
    counts[key] = rows.length;
  }
  return counts;
}

async function main() {
  const prev = fs.existsSync(SNAPSHOT_PATH)
    ? JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'))
    : {};

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90000);
  try {
    const [epaRes, newsRes, hfRes] = await Promise.allSettled([
      syncEpaEcho(prev, controller.signal),
      syncOshaNewsLinks(prev, controller.signal),
      checkHfCsvCounts(controller.signal),
    ]);

    const epaData = epaRes.status === 'fulfilled'
      ? epaRes.value
      : {
          totalFetched: prev.epaTotalFetched || 0,
          newlyAdded: 0,
          statesCovered: prev.epaStatesCovered || 0,
          topNational: prev.epaNationalFacilities || [],
          byState: prev.epaByState || {},
        };

    const oshaLinks = newsRes.status === 'fulfilled'
      ? newsRes.value
      : prev.oshaNewsIndex || [];

    const hfCounts = hfRes.status === 'fulfilled'
      ? hfRes.value
      : prev.oshaMirrorCounts || { smallMid: 0, repeat: 0 };

    if (epaRes.status === 'rejected') console.warn('EPA sync warning:', epaRes.reason?.message);
    if (newsRes.status === 'rejected') console.warn('OSHA news warning:', newsRes.reason?.message);
    if (hfRes.status === 'rejected') console.warn('OSHA mirrors warning:', hfRes.reason?.message);

    const now = new Date();
    const snapshot = {
      syncedAt: now.toISOString(),
      syncedDate: now.toISOString().slice(0, 10),
      epaTotalFetched: epaData.totalFetched,
      epaStatesCovered: epaData.statesCovered,
      epaNationalFacilities: epaData.topNational,
      epaByState: epaData.byState,
      oshaNewsIndex: oshaLinks,
      oshaMirrorCounts: hfCounts,
    };

    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
    console.log(
      `Synced daily snapshot (${snapshot.syncedDate}): ${snapshot.epaNationalFacilities.length} merged EPA facilities (+${epaData.newlyAdded} new) across ${snapshot.epaStatesCovered} states, ${snapshot.oshaNewsIndex.length} OSHA news links, smallMid=${snapshot.oshaMirrorCounts.smallMid}, repeat=${snapshot.oshaMirrorCounts.repeat}`
    );
  } finally {
    clearTimeout(timeout);
  }
}

main().catch((err) => {
  console.error('Daily sync failed:', err);
  process.exit(1);
});
