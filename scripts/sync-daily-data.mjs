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

async function syncEpaEcho(signal) {
  const searchUrl = new URL('https://echodata.epa.gov/echo/echo_rest_services.get_facilities');
  searchUrl.searchParams.set('output', 'JSON');
  searchUrl.searchParams.set('p_act', 'Y');
  searchUrl.searchParams.set('p_maj', 'Y');
  searchUrl.searchParams.set('p_pen', 'gt10000');

  const initResp = await fetch(searchUrl.toString(), { signal, headers: { Accept: 'application/json' } });
  if (!initResp.ok) throw new Error(`EPA ECHO init HTTP ${initResp.status}`);
  const initJson = await initResp.json();
  const qid = initJson?.Results?.QueryID;
  if (!qid) throw new Error('EPA ECHO returned no QueryID');

  const qidUrl = new URL('https://echodata.epa.gov/echo/echo_rest_services.get_qid');
  qidUrl.searchParams.set('output', 'JSON');
  qidUrl.searchParams.set('qid', String(qid));
  qidUrl.searchParams.set('pageno', '1');
  qidUrl.searchParams.set('responseset', '500');
  qidUrl.searchParams.set('qcolumns', EPA_QCOLUMNS);

  const pageResp = await fetch(qidUrl.toString(), { signal, headers: { Accept: 'application/json' } });
  if (!pageResp.ok) throw new Error(`EPA ECHO qid HTTP ${pageResp.status}`);
  const pageJson = await pageResp.json();
  const raw = Array.isArray(pageJson?.Results?.Facilities) ? pageJson.Results.Facilities : [];

  // Keep valid facilities with penalties > 0, up to 15 top facilities per state + top 250 national
  const byState = {};
  const national = [];

  for (const f of raw) {
    const st = String(f.FacState || '').trim().toUpperCase();
    if (!ALLOWED_STATES.has(st)) continue;
    const pen = parseUsd(f.FacTotalPenalties);
    if (pen <= 0) continue;
    if (!byState[st]) byState[st] = [];
    byState[st].push(f);
    national.push(f);
  }

  for (const st of Object.keys(byState)) {
    byState[st] = byState[st]
      .sort((a, b) => parseUsd(b.FacTotalPenalties) - parseUsd(a.FacTotalPenalties))
      .slice(0, 15);
  }

  const topNational = national
    .sort((a, b) => parseUsd(b.FacTotalPenalties) - parseUsd(a.FacTotalPenalties))
    .slice(0, 250);

  return {
    totalFetched: raw.length,
    statesCovered: Object.keys(byState).length,
    topNational,
    byState,
  };
}

async function syncOshaNewsLinks(signal) {
  const resp = await fetch('https://www.osha.gov/news/newsreleases', { signal, headers: OSHA_HEADERS });
  if (!resp.ok) throw new Error(`OSHA news HTTP ${resp.status}`);
  const html = await resp.text();
  const links = [];
  const seen = new Set();
  for (const m of html.matchAll(/<a[^>]+href="(\/news\/newsreleases\/[^"\/]+\/\d{8}[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const rel = m[1];
    if (seen.has(rel)) continue;
    seen.add(rel);
    const title = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (/cites|cited|agrees to pay|penalt|fines|hazards|violations|fatality|endangering|retaliat/i.test(title)) {
      links.push({ url: `https://www.osha.gov${rel}`, title });
    }
    if (links.length >= 25) break;
  }
  return links;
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
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  try {
    const [epaRes, newsRes, hfRes] = await Promise.allSettled([
      syncEpaEcho(controller.signal),
      syncOshaNewsLinks(controller.signal),
      checkHfCsvCounts(controller.signal),
    ]);

    const prev = fs.existsSync(SNAPSHOT_PATH)
      ? JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'))
      : {};

    const epaData = epaRes.status === 'fulfilled'
      ? epaRes.value
      : {
          totalFetched: prev.epaTotalFetched || 0,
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
      `Synced daily snapshot (${snapshot.syncedDate}): ${snapshot.epaNationalFacilities.length} national EPA facilities across ${snapshot.epaStatesCovered} states, ${snapshot.oshaNewsIndex.length} OSHA news links, smallMid=${snapshot.oshaMirrorCounts.smallMid}, repeat=${snapshot.oshaMirrorCounts.repeat}`
    );
  } finally {
    clearTimeout(timeout);
  }
}

main().catch((err) => {
  console.error('Daily sync failed:', err);
  process.exit(1);
});
