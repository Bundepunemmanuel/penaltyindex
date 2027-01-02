import express from 'express';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, 'public');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const ALLOWED_STATES = new Map([
  ['AL', 'Alabama'], ['AK', 'Alaska'], ['AZ', 'Arizona'], ['AR', 'Arkansas'],
  ['CA', 'California'], ['CO', 'Colorado'], ['CT', 'Connecticut'], ['DE', 'Delaware'],
  ['FL', 'Florida'], ['GA', 'Georgia'], ['HI', 'Hawaii'], ['ID', 'Idaho'],
  ['IL', 'Illinois'], ['IN', 'Indiana'], ['IA', 'Iowa'], ['KS', 'Kansas'],
  ['KY', 'Kentucky'], ['LA', 'Louisiana'], ['ME', 'Maine'], ['MD', 'Maryland'],
  ['MA', 'Massachusetts'], ['MI', 'Michigan'], ['MN', 'Minnesota'], ['MS', 'Mississippi'],
  ['MO', 'Missouri'], ['MT', 'Montana'], ['NE', 'Nebraska'], ['NV', 'Nevada'],
  ['NH', 'New Hampshire'], ['NJ', 'New Jersey'], ['NM', 'New Mexico'], ['NY', 'New York'],
  ['NC', 'North Carolina'], ['ND', 'North Dakota'], ['OH', 'Ohio'], ['OK', 'Oklahoma'],
  ['OR', 'Oregon'], ['PA', 'Pennsylvania'], ['RI', 'Rhode Island'], ['SC', 'South Carolina'],
  ['SD', 'South Dakota'], ['TN', 'Tennessee'], ['TX', 'Texas'], ['UT', 'Utah'],
  ['VT', 'Vermont'], ['VA', 'Virginia'], ['WA', 'Washington'], ['WV', 'West Virginia'],
  ['WI', 'Wisconsin'], ['WY', 'Wyoming'], ['DC', 'District of Columbia'],
]);

const EPA_QCOLUMNS = '1,2,3,4,5,6,17,18,36,37,38,45,56,57,62,63,64,65,66,67,68,100,101,103,104,144,160,162';

function parseUsd(val) {
  const num = Number(String(val || '0').replace(/[^0-9.]/g, ''));
  return Number.isFinite(num) ? Math.round(num) : 0;
}

function toIsoDate(mmddyyyy) {
  const s = String(mmddyyyy || '').trim();
  const match = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!match) return s || 'N/A';
  return `${match[3]}-${match[1]}-${match[2]}`;
}

function cleanNaicsDesc(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'Industrial Facility';
  const first = s.split(',')[0].trim();
  const colonIdx = first.indexOf(':');
  return colonIdx >= 0 ? first.slice(colonIdx + 1).trim() : first;
}

function makeSlugPart(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function buildCompanySlug(name, stateCode, uniqueToken) {
  const base = makeSlugPart(name).slice(0, 56).replace(/-+$/, '') || 'facility';
  const st = makeSlugPart(stateCode || 'us');
  const tok = makeSlugPart(uniqueToken).slice(-24).replace(/^-+/, '') || 'rec';
  return `${base}-${st}-${tok}`;
}

function mapEpaFacilityToProfile(f, fallbackState) {
  const regId = String(f.RegistryID || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const stateCode = String(f.FacState || fallbackState).trim().toUpperCase();
  const totalPen = parseUsd(f.FacTotalPenalties);
  const caaPen = parseUsd(f.CAAPenalties);
  const cwaPen = parseUsd(f.CWAPenalties);
  const rcraPen = parseUsd(f.RCRAPenalties);
  const lastPenDate = toIsoDate(f.FacDateLastPenalty || f.FacDateLastFormalAction || f.FacDateLastInspection);
  const lastInspDate = toIsoDate(f.FacDateLastInspection);
  const qtrsNc = Number(f.FacQtrsWithNC || 0);
  const formalCount = Number(f.FacFormalActionCount || 0);
  const penaltyCount = Number(f.FacPenaltyCount || 0);
  const lastPenAmt = parseUsd(f.FacLastPenaltyAmt);
  const isSv = f.CurrSvFlag === '1' || f.FacSNCFlg === 'Y';
  const isVio = f.CurrVioFlag === '1';

  const status = isSv ? 'Open' : isVio ? 'Open' : 'Reported';
  const severity = isSv
    ? 'Significant Non-Compliance'
    : totalPen >= 100000
      ? 'High Priority'
      : 'Serious';

  const violations = [];

  if (caaPen > 0) {
    violations.push({
      id: `caa-${regId}`,
      agency: 'EPA',
      caseNumber: `ECHO-CAA-${regId}`,
      code: 'EPA CAA Title V',
      statuteTitle: 'Clean Air Act Penalties & Enforcement (5-Year Total)',
      severity,
      penaltyUsd: caaPen,
      issuedDate: lastPenDate,
      abatementDeadline: '',
      status,
      plainEnglishSummary: `${qtrsNc} quarter(s) with non-compliance across monitored periods. Last inspection: ${lastInspDate}.`,
      requiredAction: 'Review EPA Detailed Facility Report (DFR) for Clean Air Act permit deviations and compliance schedule.',
    });
  }

  if (cwaPen > 0) {
    violations.push({
      id: `cwa-${regId}`,
      agency: 'EPA',
      caseNumber: `ECHO-CWA-${regId}`,
      code: 'EPA CWA NPDES',
      statuteTitle: 'Clean Water Act NPDES Penalties (5-Year Total)',
      severity,
      penaltyUsd: cwaPen,
      issuedDate: lastPenDate,
      abatementDeadline: '',
      status,
      plainEnglishSummary: `${formalCount} formal EPA/state enforcement action(s) recorded. Last inspection: ${lastInspDate}.`,
      requiredAction: 'Inspect Discharge Monitoring Reports (DMRs) and SWPPP obligations in the EPA Detailed Facility Report.',
    });
  }

  if (rcraPen > 0) {
    violations.push({
      id: `rcra-${regId}`,
      agency: 'EPA',
      caseNumber: `ECHO-RCRA-${regId}`,
      code: 'EPA RCRA Subtitle C',
      statuteTitle: 'Hazardous Waste (RCRA) Penalties (5-Year Total)',
      severity,
      penaltyUsd: rcraPen,
      issuedDate: lastPenDate,
      abatementDeadline: '',
      status,
      plainEnglishSummary: `Hazardous waste generator/TSDF compliance actions tracked under RCRAInfo. Last inspection: ${lastInspDate}.`,
      requiredAction: 'Audit EPA Detailed Facility Report for hazardous waste manifest and containment corrective orders.',
    });
  }

  const itemizedSum = caaPen + cwaPen + rcraPen;
  const remainder = Math.max(0, totalPen - itemizedSum);

  if (violations.length === 0 || remainder >= 1000) {
    const flags = [];
    if (f.AIRFlag === 'Y') flags.push('CAA');
    if (f.NPDESFlag === 'Y') flags.push('CWA');
    if (f.RCRAFlag === 'Y') flags.push('RCRA');
    if (f.TRIFlag === 'Y') flags.push('TRI');
    const codeLabel = flags.length > 0 ? `EPA ${flags.join('/')}` : 'EPA ECHO';

    violations.push({
      id: `gen-${regId}`,
      agency: 'EPA',
      caseNumber: `ECHO-${regId}`,
      code: codeLabel,
      statuteTitle: String(f.FacComplianceStatus || 'EPA Multi-Media Enforcement History'),
      severity,
      penaltyUsd: violations.length === 0 ? totalPen : remainder,
      issuedDate: lastPenDate,
      abatementDeadline: '',
      status,
      plainEnglishSummary: `${qtrsNc} non-compliant quarter(s) (3-yr history), ${formalCount} formal enforcement action(s). Last inspection: ${lastInspDate}.`,
      requiredAction: 'Review the official EPA Detailed Facility Report for full docket and settlement records.',
    });
  }

  const facName = String(f.FacName || 'Unnamed Facility').trim();
  const dfrUrl = `https://echo.epa.gov/detailed-facility-report?fid=${encodeURIComponent(regId)}`;
  const naicsCodes = String(f.FacNAICSCodes || '').trim().split(/\s+/).filter(Boolean);
  const naicsDescriptions = String(f.FacNAICSDescs || '')
    .split(/\s*,\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    id: `epa-live-${regId}`,
    slug: buildCompanySlug(facName, stateCode, regId),
    isLive: true,
    registryId: regId,
    dataFreshness: 'EPA ECHO (echodata.epa.gov, weekly)',
    name: facName,
    city: String(f.FacCity || ''),
    state: stateCode,
    stateName: ALLOWED_STATES.get(stateCode) || stateCode,
    address: [f.FacStreet, f.FacCity, stateCode, f.FacZip].filter(Boolean).join(', '),
    phone: 'Not in EPA ECHO feed',
    website: dfrUrl,
    industry: cleanNaicsDesc(f.FacNAICSDescs),
    naics: naicsCodes[0] || 'N/A',
    employeeEstimate: 'Major EPA-Regulated Site',
    overview: `Official EPA ECHO record (FRS Registry ID: ${regId}). Compliance status: ${String(f.FacComplianceStatus || 'Active Registry')}. ${formalCount} formal enforcement action(s) and ${qtrsNc} quarter(s) with non-compliance recorded; last inspection ${lastInspDate}.`,
    recommendedBuyers: ['Environmental Remediation', 'Commercial Insurance Brokers'],
    govDetails: {
      agency: 'EPA',
      sourceSystem: 'EPA ECHO (FRS / ICIS)',
      registryId: regId,
      dfrUrl,
      street: String(f.FacStreet || '').trim(),
      city: String(f.FacCity || '').trim(),
      state: stateCode,
      zip: String(f.FacZip || '').trim(),
      complianceStatus: String(f.FacComplianceStatus || 'Active Registry').trim(),
      significantNonCompliance: isSv,
      currentViolationFlag: isVio,
      qtrsWithNC: qtrsNc,
      formalActionCount: formalCount,
      penaltyCount,
      totalPenaltiesUsd: totalPen,
      lastPenaltyUsd: lastPenAmt,
      lastPenaltyDate: lastPenDate,
      lastFormalActionDate: toIsoDate(f.FacDateLastFormalAction),
      lastInspectionDate: lastInspDate,
      mediaPenalties: { caa: caaPen, cwa: cwaPen, rcra: rcraPen },
      programFlags: {
        air: f.AIRFlag === 'Y',
        water: f.NPDESFlag === 'Y',
        waste: f.RCRAFlag === 'Y',
        tri: f.TRIFlag === 'Y',
      },
      naicsCodes,
      naicsDescriptions,
    },
    violations,
  };
}

// Security headers
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Lightweight bounded per-IP rate limiter protecting upstream EPA/OSHA proxies
const apiRateHits = new Map();
const API_RATE_WINDOW_MS = 60 * 1000;
const API_RATE_MAX = 120;
app.use('/api', (req, res, next) => {
  if (req.path === '/status' || req.path === '/health') return next();
  const now = Date.now();
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64);
  const rec = apiRateHits.get(ip);
  if (!rec || now >= rec.resetAt) {
    if (apiRateHits.size >= 5000) {
      const oldestKey = apiRateHits.keys().next().value;
      if (oldestKey !== undefined) apiRateHits.delete(oldestKey);
    }
    apiRateHits.set(ip, { count: 1, resetAt: now + API_RATE_WINDOW_MS });
    return next();
  }
  rec.count += 1;
  if (rec.count > API_RATE_MAX) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((rec.resetAt - now) / 1000))));
    return res.status(429).json({ error: 'Too many requests. Please slow down and try again shortly.' });
  }
  return next();
});

// Health & status endpoints
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    uptimeSec: Math.round(process.uptime()),
    snapshotLoaded: epaNationalCache.facilities.length > 0 || epaStateCache.size > 0,
    lastRealDataDate,
  });
});

app.get('/api/status', (_req, res) => {
  res.json({
    epaEchoEnabled: true,
    osha3LayerEnabled: true,
    oshaApiEnabled: Boolean(process.env.DOL_API_KEY),
  });
});

// Live EPA ECHO public API proxy (no API key required)
app.get('/api/epa-search', async (req, res) => {
  const rawState = String(req.query.state || 'OH').trim().toUpperCase();
  const rawMinPenalty = Number(req.query.minPenalty ?? 5000);
  const rawLimit = Number(req.query.limit ?? 25);

  if (!ALLOWED_STATES.has(rawState)) {
    return res.status(400).json({ error: 'Please select a valid 2-letter US state code.' });
  }

  const minPenalty = Number.isFinite(rawMinPenalty)
    ? Math.max(0, Math.min(100000000, Math.floor(rawMinPenalty)))
    : 5000;
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(50, Math.floor(rawLimit)))
    : 25;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 18000);

  try {
    // Query active major facilities (high-fine industrial sites) for the state
    const searchUrl = new URL('https://echodata.epa.gov/echo/echo_rest_services.get_facilities');
    searchUrl.searchParams.set('output', 'JSON');
    searchUrl.searchParams.set('p_st', rawState);
    searchUrl.searchParams.set('p_act', 'Y');
    searchUrl.searchParams.set('p_maj', 'Y');

    const initResp = await fetch(searchUrl.toString(), {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!initResp.ok) {
      throw new Error(`EPA ECHO returned HTTP ${initResp.status}`);
    }

    const initJson = await initResp.json();
    const results = initJson?.Results;
    const qid = results?.QueryID;
    const totalRows = Number(results?.QueryRows || 0);
    const totalStatePenalties = String(results?.TotalPenalties || '$0');

    if (!qid || totalRows === 0) {
      return res.json({
        source: 'EPA ECHO',
        state: rawState,
        stateName: ALLOWED_STATES.get(rawState),
        totalRows: 0,
        totalStatePenalties,
        records: [],
      });
    }

    // Fetch a batch of 150 major facilities so we can rank the highest-penalty real fines
    const qidUrl = new URL('https://echodata.epa.gov/echo/echo_rest_services.get_qid');
    qidUrl.searchParams.set('output', 'JSON');
    qidUrl.searchParams.set('qid', String(qid));
    qidUrl.searchParams.set('pageno', '1');
    qidUrl.searchParams.set('responseset', '150');
    qidUrl.searchParams.set('qcolumns', EPA_QCOLUMNS);

    const pageResp = await fetch(qidUrl.toString(), {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!pageResp.ok) {
      throw new Error(`EPA ECHO page fetch returned HTTP ${pageResp.status}`);
    }

    const pageJson = await pageResp.json();
    const rawFacilities = Array.isArray(pageJson?.Results?.Facilities)
      ? pageJson.Results.Facilities
      : [];

    const records = rawFacilities
      .map((f) => mapEpaFacilityToProfile(f, rawState))
      .filter((c) => c.violations.reduce((s, v) => s + v.penaltyUsd, 0) >= minPenalty)
      .sort(
        (a, b) =>
          b.violations.reduce((s, v) => s + v.penaltyUsd, 0) -
          a.violations.reduce((s, v) => s + v.penaltyUsd, 0)
      )
      .slice(0, limit);

    return res.json({
      source: 'EPA ECHO',
      state: rawState,
      stateName: ALLOWED_STATES.get(rawState),
      totalRows,
      totalStatePenalties,
      fetchedAt: new Date().toISOString(),
      records,
    });
  } catch (err) {
    const isAbort = err && err.name === 'AbortError';
    return res.status(502).json({
      error: isAbort
        ? 'EPA ECHO timed out. Try again or import a downloaded CSV.'
        : 'Unable to reach echodata.epa.gov right now. Please try again in a moment.',
    });
  } finally {
    clearTimeout(timeout);
  }
});

// --- Shared EPA ECHO helpers with bounded 6h crawl cache (official weekly-updated federal fines, no API key required) ---
const SEO_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const epaStateCache = new Map();
const epaNationalCache = { ts: 0, facilities: [] };
const epaDfrCache = new Map();
const seoHtmlCache = new Map();
const MAX_STATE_CACHE = 160;
const MAX_DFR_CACHE = 800;
const MAX_HTML_CACHE = 600;
const DAILY_SNAPSHOT_PATH = path.resolve(__dirname, 'data', 'daily-snapshot.json');
let lastRealDataDate = '2027-01-01';

function boundedCacheSet(cacheMap, key, value, maxSize) {
  if (cacheMap.has(key)) cacheMap.delete(key);
  while (cacheMap.size >= maxSize) {
    const oldest = cacheMap.keys().next().value;
    if (oldest === undefined) break;
    cacheMap.delete(oldest);
  }
  cacheMap.set(key, value);
}

function markRealDataSynced(dateStr) {
  lastRealDataDate = dateStr || new Date().toISOString().slice(0, 10);
}

async function fetchEpaDfrDetails(regId, outerSignal) {
  const cleanId = String(regId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanId) return null;
  const cached = epaDfrCache.get(cleanId);
  if (cached && Date.now() - cached.ts < SEO_CACHE_TTL_MS) {
    return cached.data;
  }

  const subCtrl = new AbortController();
  const subTimeout = setTimeout(() => subCtrl.abort(), 6500);
  const onOuterAbort = () => subCtrl.abort();
  if (outerSignal) {
    if (outerSignal.aborted) subCtrl.abort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }

  try {
    const url = `https://echodata.epa.gov/echo/dfr_rest_services.get_dfr?output=JSON&p_id=${encodeURIComponent(cleanId)}`;
    const resp = await fetch(url, { signal: subCtrl.signal, headers: { Accept: 'application/json' } });
    if (!resp.ok) return null;
    const json = await resp.json();
    const res = json?.Results || {};

    const permitsRaw = Array.isArray(res.Permits) ? res.Permits : [];
    const seenPermits = new Set();
    const permits = [];
    let county = '';
    let epaRegion = '';
    let facilityStatus = '';
    let latitude = '';
    let longitude = '';

    for (const p of permitsRaw) {
      if (!county && p.FacilityCountyName) county = String(p.FacilityCountyName).trim();
      if (!epaRegion && p.EPARegion) epaRegion = String(p.EPARegion).trim();
      if (!facilityStatus && p.FacilityStatus) facilityStatus = String(p.FacilityStatus).trim();
      if (!latitude && p.Latitude) latitude = String(p.Latitude).trim();
      if (!longitude && p.Longitude) longitude = String(p.Longitude).trim();
      const key = `${p.Statute || ''}:${p.EPASystem || ''}:${p.SourceID || ''}`;
      if (p.SourceID && !seenPermits.has(key)) {
        seenPermits.add(key);
        permits.push({
          statute: String(p.Statute || '').trim(),
          epaSystem: String(p.EPASystem || '').trim(),
          sourceId: String(p.SourceID || '').trim(),
          facilityStatus: String(p.FacilityStatus || '').trim(),
          universe: String(p.Universe || '').trim(),
        });
      }
      if (permits.length >= 12) break;
    }

    const complianceSummaries = (Array.isArray(res.EnforcementComplianceSummaries?.Summaries)
      ? res.EnforcementComplianceSummaries.Summaries
      : []
    ).map((s) => ({
      statute: String(s.Statute || '').trim(),
      inspections: s.Inspections != null ? Number(s.Inspections) : null,
      lastInspection: toIsoDate(s.LastInspection),
      currentStatus: String(s.CurrentStatus || '').trim(),
      qtrsInNC: Number(s.QtrsInNC || 0),
      qtrsInSNC: Number(s.QtrsInSNC || 0),
      informalActions: Number(s.InformalActions || 0),
      formalActions: Number(s.FormalActions || 0),
      totalPenaltiesUsd: parseUsd(s.TotalPenalties),
    }));

    const caseActions = Array.isArray(res.CaseFormalActions?.Action) ? res.CaseFormalActions.Action : [];
    const icisActions = Array.isArray(res.ICISFormalActions?.Action) ? res.ICISFormalActions.Action : [];
    const seenCases = new Set();
    const formalActions = [];
    for (const a of [...caseActions, ...icisActions]) {
      const cid = String(a.CaseID || a.ActivityID || a.EnfIdentifier || '').trim();
      const dedupeKey = `${cid}:${a.IssueDate || a.SettlementDate || ''}`;
      if (seenCases.has(dedupeKey)) continue;
      seenCases.add(dedupeKey);
      const settlements = Array.isArray(a.Settlements?.Settlement) ? a.Settlements.Settlement : [];
      const firstSet = settlements[0] || {};
      const fedPen = parseUsd(firstSet.FederalPenalty);
      const stPen = parseUsd(firstSet.StateLocalPenalty);
      const collected = parseUsd(firstSet.PenaltyAmountCollected);
      const sepCost = parseUsd(firstSet.SepCost);
      const compCost = parseUsd(firstSet.CompActionCost);
      const costRec = parseUsd(firstSet.TotalCostRecovery);
      formalActions.push({
        caseId: cid || 'ECHO Action',
        activityId: String(a.ActivityID || '').trim(),
        statute: String(a.StatuteCode || a.Statute || '').trim(),
        lawSection: String(a.LawSectionCode || '').trim(),
        epaSystem: String(a.EPASystem || '').trim(),
        leadAgency: String(a.LeadAgency || '').trim(),
        caseType: String(a.CaseType || '').trim(),
        caseName: String(a.CaseName || a.ActivityName || 'Enforcement Action').trim(),
        issueDate: toIsoDate(a.IssueDate || firstSet.SettlementDate),
        settlementDate: toIsoDate(firstSet.SettlementDate),
        federalPenaltyUsd: fedPen,
        stateLocalPenaltyUsd: stPen,
        penaltyCollectedUsd: collected,
        sepCostUsd: sepCost,
        compActionCostUsd: compCost,
        costRecoveryUsd: costRec,
      });
      if (formalActions.length >= 15) break;
    }

    const notices = (Array.isArray(res.Notices?.Notice) ? res.Notices.Notice : [])
      .slice(0, 10)
      .map((n) => ({
        statute: String(n.Statute || '').trim(),
        actionType: String(n.ActionType || '').trim(),
        leadAgency: String(n.LeadAgency || '').trim(),
        noticeDate: toIsoDate(n.NoticeDate),
        enfIdentifier: String(n.EnfIdentifier || '').trim(),
      }));

    const triHeader = Array.isArray(res.TRIReleases?.Header) ? res.TRIReleases.Header[0] : null;
    const latestTriYear = triHeader?.Year10 || '';
    const triChemicals = (Array.isArray(res.TRIReleases?.Chemicals) ? res.TRIReleases.Chemicals : [])
      .map((ch) => ({
        name: String(ch.ChemicalName || '').trim(),
        latestPounds: String(ch.Year10Pounds || ch.Year9Pounds || '').trim(),
        prevPounds: String(ch.Year9Pounds || '').trim(),
      }))
      .filter((ch) => ch.name && ch.latestPounds && ch.latestPounds !== '0' && ch.latestPounds !== 'A')
      .slice(0, 10);

    const data = {
      registryId: cleanId,
      county,
      epaRegion,
      facilityStatus,
      latitude,
      longitude,
      permits,
      complianceSummaries,
      formalActions,
      notices,
      triReleases: { latestYear: latestTriYear, chemicals: triChemicals },
    };
    boundedCacheSet(epaDfrCache, cleanId, { ts: Date.now(), data }, MAX_DFR_CACHE);
    return data;
  } catch (_e) {
    return cached ? cached.data : null;
  } finally {
    clearTimeout(subTimeout);
    if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
  }
}

app.get('/api/company-gov-detail', async (req, res) => {
  const type = String(req.query.type || 'epa').trim().toLowerCase();
  const id = String(req.query.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Missing id parameter.' });

  if (type === 'epa') {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const dfr = await fetchEpaDfrDetails(id, controller.signal);
      if (!dfr) return res.status(404).json({ error: 'EPA Detailed Facility Report unavailable right now.' });
      return res.json({ source: 'EPA ECHO DFR', dfr });
    } finally {
      clearTimeout(timeout);
    }
  }
  return res.status(400).json({ error: 'Unsupported detail type.' });
});

function hydrateFromDailySnapshot() {
  try {
    if (!fs.existsSync(DAILY_SNAPSHOT_PATH)) return;
    const snap = JSON.parse(fs.readFileSync(DAILY_SNAPSHOT_PATH, 'utf8'));
    const ts = Date.parse(snap.syncedAt || '') || Date.now();
    if (Array.isArray(snap.epaNationalFacilities) && snap.epaNationalFacilities.length > 0) {
      epaNationalCache.ts = ts;
      epaNationalCache.facilities = snap.epaNationalFacilities;
    }
    if (snap.epaByState && typeof snap.epaByState === 'object') {
      for (const [st, rawList] of Object.entries(snap.epaByState)) {
        if (!ALLOWED_STATES.has(st) || !Array.isArray(rawList) || rawList.length === 0) continue;
        const mapped = rawList
          .map((f) => mapEpaFacilityToProfile(f, st))
          .sort((a, b) => b.violations.reduce((s, v) => s + v.penaltyUsd, 0) - a.violations.reduce((s, v) => s + v.penaltyUsd, 0));
        boundedCacheSet(epaStateCache, `${st}:0:12`, { ts, records: mapped.slice(0, 12) }, MAX_STATE_CACHE);
        boundedCacheSet(epaStateCache, `${st}:0:25`, { ts, records: mapped.slice(0, 25) }, MAX_STATE_CACHE);
      }
    }
    if (snap.syncedDate) markRealDataSynced(snap.syncedDate);
  } catch (_e) {
    // Graceful fallback to live upstream queries if snapshot is absent or invalid
  }
}

hydrateFromDailySnapshot();

async function fetchEpaFacilitiesForState(rawState, minPenalty, limit, signal) {
  const key = `${rawState}:${minPenalty}:${limit}`;
  const now = Date.now();
  const cached = epaStateCache.get(key);
  if (cached && now - cached.ts < SEO_CACHE_TTL_MS) {
    return cached.records;
  }

  // Reuse full 0-min base pool when fresh so minPenalty changes filter instantaneously
  const baseKey = `${rawState}:0:25`;
  const baseCached = epaStateCache.get(baseKey);
  if (baseCached && now - baseCached.ts < SEO_CACHE_TTL_MS && limit <= 25) {
    return baseCached.records
      .filter((c) => c.violations.reduce((s, v) => s + v.penaltyUsd, 0) >= minPenalty)
      .slice(0, limit);
  }

  const searchUrl = new URL('https://echodata.epa.gov/echo/echo_rest_services.get_facilities');
  searchUrl.searchParams.set('output', 'JSON');
  searchUrl.searchParams.set('p_st', rawState);
  searchUrl.searchParams.set('p_act', 'Y');
  searchUrl.searchParams.set('p_maj', 'Y');
  const initResp = await fetch(searchUrl.toString(), { signal, headers: { Accept: 'application/json' } });
  if (!initResp.ok) return cached ? cached.records : [];
  const initJson = await initResp.json();
  const qid = initJson?.Results?.QueryID;
  if (!qid) return [];

  const qidUrl = new URL('https://echodata.epa.gov/echo/echo_rest_services.get_qid');
  qidUrl.searchParams.set('output', 'JSON');
  qidUrl.searchParams.set('qid', String(qid));
  qidUrl.searchParams.set('pageno', '1');
  qidUrl.searchParams.set('responseset', '120');
  qidUrl.searchParams.set('qcolumns', EPA_QCOLUMNS);
  const pageResp = await fetch(qidUrl.toString(), { signal, headers: { Accept: 'application/json' } });
  if (!pageResp.ok) return cached ? cached.records : [];
  const pageJson = await pageResp.json();
  const rawFacilities = Array.isArray(pageJson?.Results?.Facilities) ? pageJson.Results.Facilities : [];
  const allMapped = rawFacilities
    .map((f) => mapEpaFacilityToProfile(f, rawState))
    .filter((c) => c.violations.reduce((s, v) => s + v.penaltyUsd, 0) > 0)
    .sort((a, b) => b.violations.reduce((s, v) => s + v.penaltyUsd, 0) - a.violations.reduce((s, v) => s + v.penaltyUsd, 0));

  if (allMapped.length > 0) {
    boundedCacheSet(epaStateCache, baseKey, { ts: now, records: allMapped.slice(0, 25) }, MAX_STATE_CACHE);
    markRealDataSynced();
  }

  const records = allMapped
    .filter((c) => c.violations.reduce((s, v) => s + v.penaltyUsd, 0) >= minPenalty)
    .slice(0, limit);

  if (records.length > 0) {
    boundedCacheSet(epaStateCache, key, { ts: now, records }, MAX_STATE_CACHE);
  }
  return records;
}

async function fetchEpaNationalSample(signal) {
  const now = Date.now();
  if (epaNationalCache.facilities.length > 0 && now - epaNationalCache.ts < SEO_CACHE_TTL_MS) {
    return epaNationalCache.facilities;
  }

  const searchUrl = new URL('https://echodata.epa.gov/echo/echo_rest_services.get_facilities');
  searchUrl.searchParams.set('output', 'JSON');
  searchUrl.searchParams.set('p_act', 'Y');
  searchUrl.searchParams.set('p_maj', 'Y');
  searchUrl.searchParams.set('p_fcv', '1');
  searchUrl.searchParams.set('p_pen', 'gt10000');

  const initResp = await fetch(searchUrl.toString(), { signal, headers: { Accept: 'application/json' } });
  if (!initResp.ok) return epaNationalCache.facilities;
  const initJson = await initResp.json();
  const qid = initJson?.Results?.QueryID;
  if (!qid) return epaNationalCache.facilities;

  const qidUrl = new URL('https://echodata.epa.gov/echo/echo_rest_services.get_qid');
  qidUrl.searchParams.set('output', 'JSON');
  qidUrl.searchParams.set('qid', String(qid));
  qidUrl.searchParams.set('pageno', '1');
  qidUrl.searchParams.set('responseset', '200');
  qidUrl.searchParams.set('qcolumns', EPA_QCOLUMNS);

  const pageResp = await fetch(qidUrl.toString(), { signal, headers: { Accept: 'application/json' } });
  if (!pageResp.ok) return epaNationalCache.facilities;
  const pageJson = await pageResp.json();
  const rawFacilities = Array.isArray(pageJson?.Results?.Facilities) ? pageJson.Results.Facilities : [];
  if (rawFacilities.length > 0) {
    epaNationalCache.ts = now;
    epaNationalCache.facilities = rawFacilities;
    markRealDataSynced();
  }
  return epaNationalCache.facilities;
}

async function fetchEpaFacilitiesByCode(guideCode, limit, signal) {
  const rawFacilities = await fetchEpaNationalSample(signal);
  const code = String(guideCode || '');
  const matched = [];

  for (const f of rawFacilities) {
    const stateCode = String(f.FacState || '').trim().toUpperCase();
    if (!ALLOWED_STATES.has(stateCode)) continue;
    const caaPen = parseUsd(f.CAAPenalties);
    const cwaPen = parseUsd(f.CWAPenalties);
    const rcraPen = parseUsd(f.RCRAPenalties);
    const totalPen = parseUsd(f.FacTotalPenalties);
    const hasTri = f.TRIFlag === 'Y';

    let hit = false;
    if (code.includes('CAA') && caaPen > 0) hit = true;
    else if (code.includes('CWA') && cwaPen > 0) hit = true;
    else if (code.includes('RCRA') && rcraPen > 0) hit = true;
    else if (code.includes('EPCRA') && hasTri && totalPen > 0) hit = true;

    if (!hit) continue;
    const profile = mapEpaFacilityToProfile(f, stateCode);
    const statuteVio = profile.violations.find((v) => v.code === code) || profile.violations[0];
    if (!statuteVio || statuteVio.penaltyUsd <= 0) continue;
    matched.push({
      ...profile,
      violations: [statuteVio],
    });
  }

  return matched
    .sort((a, b) => {
      const da = String(a.violations[0]?.issuedDate || '');
      const db = String(b.violations[0]?.issuedDate || '');
      if (db !== da) return db.localeCompare(da);
      return (b.violations[0]?.penaltyUsd || 0) - (a.violations[0]?.penaltyUsd || 0);
    })
    .slice(0, limit);
}

// --- RFC-4180 CSV parser for verified CC BY 4.0 OSHA snapshot mirrors ---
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

// Allowlisted CC BY 4.0 fresh OSHA mirrors (updated Dec 26-28, 2026) — skips outdated Q1/2025 mirrors
const OSHA_HF_SOURCES = {
  smallMid: {
    url: 'https://huggingface.co/datasets/SpecStreamAI/us-osha-safety-inspections-penalties-2026/raw/main/sample.csv',
    layerLabel: 'Small/Mid Fines',
    sourceTag: 'SpecStreamAI CC BY 4.0 (updated Dec 28, 2026)',
    idPrefix: 'osha-sm',
  },
  repeat: {
    url: 'https://huggingface.co/datasets/SpecStreamAI/osha-repeat-violation-inspections/raw/main/sample.csv',
    layerLabel: 'Repeat Cases',
    sourceTag: 'SpecStreamAI CC BY 4.0 (updated Dec 26, 2026)',
    idPrefix: 'osha-rp',
  },
};

const hfOshaCache = {
  smallMid: { ts: 0, records: [] },
  repeat: { ts: 0, records: [] },
};

function mapHfOshaRowToProfile(row, cfg, idx) {
  const inspNum = String(row['Inspection number'] || idx).replace(/[^0-9]/g, '');
  const stateCode = String(row.State || '').trim().toUpperCase();
  if (!ALLOWED_STATES.has(stateCode)) return null;

  const currentPen = Math.max(0, Math.round(Number(row['Current penalty'] || 0) || 0));
  const initialPen = Math.max(0, Math.round(Number(row['Initial penalty'] || 0) || 0));
  const penaltyUsd = currentPen > 0 ? currentPen : initialPen;
  const willful = Number(row.Willful || 0) || 0;
  const repeat = Number(row.Repeat || 0) || 0;
  const serious = Number(row.Serious || 0) || 0;
  const other = Number(row['Other than serious'] || 0) || 0;
  const totalVio = Number(row.Violations || 0) || (willful + repeat + serious + other);
  const employees = Number(row['Employees at the site'] || 0) || 0;

  const severity =
    willful > 0 ? 'Willful' : repeat > 0 ? 'Repeat' : serious > 0 ? 'Serious' : 'Other';

  const standardsRaw = String(row['Standards cited'] || '').trim();
  const allStandardsRaw = standardsRaw
    ? standardsRaw.split(/\s*;\s*/).map((s) => s.trim()).filter(Boolean)
    : [];
  const standardsFormatted = allStandardsRaw.map((s) => (/^29\s*CFR/i.test(s) ? s.replace(/\s+/g, ' ') : `29 CFR ${s}`));
  const primaryCode = standardsFormatted[0] || 'OSHA Inspection';
  const opened = String(row.Opened || 'N/A').trim();
  const closed = String(row.Closed || '').trim();
  const latestCited = String(row['Latest citation issued'] || opened).trim();
  const safeOshaUrl = inspNum
    ? `https://www.osha.gov/ords/imis/establishment.inspection_detail?id=${encodeURIComponent(inspNum)}`
    : '';

  const city = String(row.City || '').trim();
  const industry = String(row.Industry || 'General Industry').trim();
  const inspType = String(row['Inspection type'] || 'Inspection').trim();
  const inspScope = String(row.Scope || 'N/A').trim();
  const inspFocus = String(row.Focus || 'Safety').trim();
  const ownership = String(row.Ownership || 'Private').trim();
  const estName = String(row.Establishment || 'OSHA Inspected Employer').trim();

  return {
    id: `${cfg.idPrefix}-${inspNum || idx}`,
    slug: buildCompanySlug(estName, stateCode, inspNum || idx),
    inspectionNumber: inspNum,
    isLive: true,
    oshaLayer: cfg.layerLabel,
    dataFreshness: cfg.sourceTag,
    name: estName,
    city,
    state: stateCode,
    stateName: ALLOWED_STATES.get(stateCode) || stateCode,
    address: [city, stateCode].filter(Boolean).join(', '),
    phone: 'Not in OSHA feed',
    website: safeOshaUrl,
    industry,
    naics: String(row.NAICS || 'N/A').trim(),
    employeeEstimate: employees > 0 ? `${employees.toLocaleString('en-US')} employees at site (${ownership})` : ownership,
    overview: `${cfg.layerLabel} (${inspType} · ${inspScope} · ${inspFocus}) — ${totalVio} violation(s): ${willful} willful, ${repeat} repeat, ${serious} serious, ${other} other. Inspection #${inspNum || 'N/A'}, opened ${opened}${closed ? `, closed ${closed}` : ' (open)'}.`,
    recommendedBuyers: ['Safety & EHS Consultants', 'Commercial Insurance Brokers', 'Industrial Equipment & PPE'],
    govDetails: {
      agency: 'OSHA',
      sourceSystem: cfg.sourceTag,
      inspectionNumber: inspNum,
      oshaDetailUrl: safeOshaUrl,
      establishment: estName,
      city,
      state: stateCode,
      ownership,
      employeesAtSite: employees,
      naicsCode: String(row.NAICS || 'N/A').trim(),
      naicsIndustry: industry,
      inspectionType: inspType,
      inspectionScope: inspScope,
      inspectionFocus: inspFocus,
      openedDate: opened,
      closedDate: closed || 'Open / Pending',
      latestCitationDate: latestCited || opened,
      initialPenaltyUsd: initialPen,
      currentPenaltyUsd: currentPen,
      totalViolations: totalVio,
      breakdown: { willful, repeat, serious, other },
      standardsCited: standardsFormatted,
    },
    violations: [
      {
        id: `${cfg.idPrefix}-v-${inspNum || idx}`,
        agency: 'OSHA',
        caseNumber: inspNum ? `OSHA-${inspNum}` : `OSHA-ROW-${idx}`,
        code: primaryCode,
        statuteTitle: `${cfg.layerLabel}: ${standardsFormatted.slice(0, 4).join(', ') || `${inspType} inspection`}`,
        severity,
        penaltyUsd,
        issuedDate: latestCited || opened,
        abatementDeadline: '',
        status: closed ? 'Abated' : 'Open',
        plainEnglishSummary: `Opened ${opened}${closed ? `, closed ${closed}` : ' (still open)'}. Initial penalty: $${initialPen.toLocaleString('en-US')}; current penalty: $${currentPen.toLocaleString('en-US')}.${standardsRaw ? ` Cited: ${standardsRaw.slice(0, 180)}${standardsRaw.length > 180 ? '…' : ''}.` : ''}`,
        requiredAction: 'Open official OSHA inspection detail page to verify abatement deadlines and current docket status.',
      },
    ],
  };
}

async function fetchHfOshaLayer(layerKey, signal) {
  const cfg = OSHA_HF_SOURCES[layerKey];
  const cached = hfOshaCache[layerKey];
  // Cache for 6 hours since upstream snapshots refresh periodically (not every minute)
  if (cached && cached.records.length > 0 && Date.now() - cached.ts < 6 * 60 * 60 * 1000) {
    return cached.records;
  }
  const resp = await fetch(cfg.url, {
    signal,
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; PenaltyIndex-DataSync/1.0; +https://penaltyindex.vercel.app)',
      Accept: 'text/csv,text/plain,*/*',
    },
  });
  if (!resp.ok) {
    throw new Error(`OSHA mirror (${layerKey}) returned HTTP ${resp.status}`);
  }
  const csvText = await resp.text();
  const parsed = parseCsvRows(csvText);
  const records = parsed
    .map((r, i) => mapHfOshaRowToProfile(r, cfg, i))
    .filter(Boolean);
  hfOshaCache[layerKey] = { ts: Date.now(), records };
  return records;
}

// Helper so /api/osha-news, /api/osha-3layer, and /api/live-combined share the cached live releases
async function fetchOshaNewsCached(signal) {
  if (oshaNewsCache.records.length > 0 && Date.now() - oshaNewsCache.ts < 30 * 60 * 1000) {
    return { cached: true, records: oshaNewsCache.records };
  }
  const listResp = await fetch('https://www.osha.gov/news/newsreleases', {
    signal,
    headers: OSHA_HEADERS,
  });
  if (!listResp.ok) {
    throw new Error(`OSHA returned HTTP ${listResp.status}`);
  }
  const listHtml = await listResp.text();
  const seen = new Set();
  const candidates = [];

  for (const m of listHtml.matchAll(/<a[^>]+href="(\/news\/newsreleases\/[^"\/]+\/\d{8}[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const rel = m[1];
    if (seen.has(rel)) continue;
    seen.add(rel);
    const title = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' '));
    if (/cites|cited|agrees to pay|penalt|fines|hazards|violations|fatality|endangering|retaliat|terminated/i.test(title)) {
      candidates.push({
        url: `https://www.osha.gov${rel}`,
        rel,
        title,
        date: parseDateFromSlug(rel),
      });
    }
    if (candidates.length >= 10) break;
  }

  const detailed = await Promise.allSettled(
    candidates.map(async (item, idx) => {
      const resp = await fetch(item.url, { signal, headers: OSHA_HEADERS });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const html = await resp.text();
      const bodyNoScripts = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ');
      const paragraphs = [...bodyNoScripts.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
        .map((p) => decodeHtmlEntities(p[1].replace(/<[^>]+>/g, ' ')))
        .filter(
          (p) =>
            p.length > 50 &&
            !/official website|federal government|sensitive information|please note: information|notice: information|visit osha's website/i.test(p)
        );

      const fullText = `${item.title} ${paragraphs.slice(0, 5).join(' ')}`;
      const loc = parseLocationFromArticle(paragraphs);
      const penaltyUsd = parsePenaltyFromText(item.title) || parsePenaltyFromText(paragraphs.slice(0, 4).join(' '));
      const severity = parseSeverityFromText(fullText);

      let companyName = item.title.replace(/\s+(agrees to pay|cites|cited).*$/i, '').trim();
      if (/^US\s+(Department of Labor|Labor Department)/i.test(companyName)) {
        const empMatch = paragraphs.slice(0, 4).join(' ').match(/(?:inspection[^.]{0,80}\bthat\s+|cited\s+|employer\s+)([A-Z][A-Za-z0-9&.,'’\- ]{3,55}?(?:LLC|Inc\.?|Corp\.?|Corporation|Co\.?|Company|LP|LLP))/);
        if (empMatch) companyName = empMatch[1].trim();
        else companyName = item.title.slice(0, 72) + (item.title.length > 72 ? '…' : '');
      }

      const slugId = item.rel.replace(/[^a-zA-Z0-9_-]/g, '-');
      const rawSummary = paragraphs.slice(1, 3).join(' ').trim() || item.title;
      const summary =
        rawSummary.length > 260
          ? rawSummary.slice(0, 260).replace(/\s+\S*$/, '') + '…'
          : rawSummary;
      const industryText = `${item.title} ${paragraphs.slice(0, 2).join(' ')}`;

      return {
        id: `osha-news-${slugId}-${idx}`,
        slug: buildCompanySlug(companyName, loc.state, `${item.date}-${idx}`),
        isLive: true,
        oshaLayer: 'Live Release',
        dataFreshness: 'osha.gov live news releases (cached 30 min)',
        name: companyName,
        city: loc.city,
        state: loc.state,
        stateName: ALLOWED_STATES.get(loc.state) || 'United States',
        address: [loc.city, loc.state].filter(Boolean).join(', ') || 'See OSHA release',
        phone: 'See official release',
        website: item.url,
        industry: /glass|powder|coat|manufactur|pastry|food|automotive/i.test(industryText)
          ? 'Manufacturing'
          : /trench|excavat|construct|roof|plumb|utility|pipeline/i.test(industryText)
            ? 'Construction'
            : /railroad|warehouse|logistics|transport/i.test(industryText)
              ? 'Logistics & Transport'
              : 'OSHA Enforcement Case',
        naics: 'OSHA',
        employeeEstimate: 'OSHA Enforcement Release',
        overview: item.title,
        recommendedBuyers: ['Safety & EHS Consultants', 'Commercial Insurance Brokers', 'Industrial Equipment & PPE'],
        govDetails: {
          agency: 'OSHA',
          sourceSystem: 'OSHA Official Enforcement Release (osha.gov)',
          releaseDate: item.date,
          newsReleaseUrl: item.url,
          headline: item.title,
          city: loc.city,
          state: loc.state,
          severityClassified: severity,
          proposedPenaltyUsd: penaltyUsd,
          officialExcerpts: paragraphs.slice(0, 4),
        },
        violations: [
          {
            id: `osha-nr-v-${idx}`,
            agency: 'OSHA',
            caseNumber: `NR-${item.date}`,
            code: 'OSHA Live Release',
            statuteTitle: item.title,
            severity,
            penaltyUsd,
            issuedDate: item.date,
            abatementDeadline: '',
            status: 'Open',
            plainEnglishSummary: summary,
            requiredAction: 'Review official OSHA news release (employer typically has 15 business days to comply or contest).',
          },
        ],
      };
    })
  );

  const records = detailed
    .filter((r) => r.status === 'fulfilled')
    .map((r) => r.value)
    .sort((a, b) =>
      String(b.violations[0]?.issuedDate || '').localeCompare(String(a.violations[0]?.issuedDate || ''))
    );

  oshaNewsCache = { ts: Date.now(), records };
  return { cached: false, records };
}

// Unified 3-layer zero-key OSHA endpoint:
//   Layer 1: Live major releases (osha.gov/news/newsreleases)
//   Layer 2: Recent small & mid-size fines (SpecStreamAI CC BY 4.0, 2,500 rows, updated Dec 28, 2026)
//   Layer 3: High-severity repeat inspections (SpecStreamAI CC BY 4.0, 200 rows, updated Dec 26, 2026)
app.get('/api/osha-3layer', async (req, res) => {
  const rawState = String(req.query.state || 'ALL').trim().toUpperCase();
  const filterState = rawState !== 'ALL' && ALLOWED_STATES.has(rawState) ? rawState : null;
  const rawLayer = String(req.query.layer || 'all').trim().toLowerCase();
  const rawMinPen = Number(req.query.minPenalty ?? 0);
  const rawMaxPen = Number(req.query.maxPenalty ?? 0);
  const minPen = Number.isFinite(rawMinPen) ? Math.max(0, Math.floor(rawMinPen)) : 0;
  const maxPen = Number.isFinite(rawMaxPen) && rawMaxPen > 0 ? Math.floor(rawMaxPen) : Infinity;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 22000);

  try {
    const tasks = [
      rawLayer === 'all' || rawLayer === 'news' ? fetchOshaNewsCached(controller.signal) : Promise.resolve({ records: [] }),
      rawLayer === 'all' || rawLayer === 'small' ? fetchHfOshaLayer('smallMid', controller.signal) : Promise.resolve([]),
      rawLayer === 'all' || rawLayer === 'repeat' ? fetchHfOshaLayer('repeat', controller.signal) : Promise.resolve([]),
    ];

    const [newsRes, smallRes, repeatRes] = await Promise.allSettled(tasks);
    const newsRaw = newsRes.status === 'fulfilled' ? newsRes.value.records || [] : [];
    const smallRaw = smallRes.status === 'fulfilled' ? smallRes.value : [];
    const repeatRaw = repeatRes.status === 'fulfilled' ? repeatRes.value : [];

    const matchPen = (c) => {
      const p = c.violations.reduce((s, v) => s + v.penaltyUsd, 0);
      return p >= minPen && p <= maxPen;
    };

    const newsFiltered = newsRaw
      .filter((c) => (!filterState || c.state === filterState) && matchPen(c));

    // For small/mid fines, sort by newest citation date first so freshest fines surface at the top
    const smallFiltered = smallRaw
      .filter((c) => (!filterState || c.state === filterState) && matchPen(c))
      .filter((c) => c.violations[0].penaltyUsd > 0)
      .sort((a, b) => String(b.violations[0].issuedDate).localeCompare(String(a.violations[0].issuedDate)))
      .slice(0, 40);

    const repeatFiltered = repeatRaw
      .filter((c) => (!filterState || c.state === filterState) && matchPen(c))
      .sort((a, b) => b.violations[0].penaltyUsd - a.violations[0].penaltyUsd)
      .slice(0, 20);

    const records = [...newsFiltered, ...smallFiltered, ...repeatFiltered];

    return res.json({
      source: 'OSHA 3-Layer (Live Releases + Small/Mid + Repeat)',
      state: filterState || 'ALL',
      counts: {
        news: newsFiltered.length,
        smallMid: smallFiltered.length,
        repeat: repeatFiltered.length,
        totalPoolSmallMid: smallRaw.length,
        totalPoolRepeat: repeatRaw.length,
      },
      fetchedAt: new Date().toISOString(),
      records,
    });
  } catch (_err) {
    return res.status(502).json({ error: 'Unable to fetch OSHA 3-layer sources right now.' });
  } finally {
    clearTimeout(timeout);
  }
});

// Combined EPA ECHO + 3-Layer No-Key OSHA endpoint (EPA & OSHA ONLY)
app.get('/api/live-combined', async (req, res) => {
  const rawState = String(req.query.state || 'OH').trim().toUpperCase();
  const rawMinPenalty = Number(req.query.minPenalty ?? 0);

  if (!ALLOWED_STATES.has(rawState)) {
    return res.status(400).json({ error: 'Please select a valid 2-letter US state code.' });
  }

  const minPenalty = Number.isFinite(rawMinPenalty)
    ? Math.max(0, Math.min(100000000, Math.floor(rawMinPenalty)))
    : 0;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 22000);

  try {
    const [epaRes, newsRes, smallRes, repeatRes] = await Promise.allSettled([
      fetchEpaFacilitiesForState(rawState, minPenalty, 18, controller.signal),
      fetchOshaNewsCached(controller.signal),
      fetchHfOshaLayer('smallMid', controller.signal),
      fetchHfOshaLayer('repeat', controller.signal),
    ]);

    const epaRecords = epaRes.status === 'fulfilled' ? epaRes.value : [];
    const newsRaw = newsRes.status === 'fulfilled' ? newsRes.value.records || [] : [];
    const smallRaw = smallRes.status === 'fulfilled' ? smallRes.value : [];
    const repeatRaw = repeatRes.status === 'fulfilled' ? repeatRes.value : [];

    const matchPen = (c) => c.violations.reduce((s, v) => s + (v.penaltyUsd || 0), 0) >= minPenalty;

    // Only include live OSHA news releases that strictly belong to the selected state
    const oshaNews = newsRaw.filter((c) => c.state === rawState && matchPen(c));

    // Recent small/mid OSHA fines in this state with real penalties (sorted newest first)
    const oshaSmall = smallRaw
      .filter((c) => c.state === rawState && c.violations[0].penaltyUsd > 0 && matchPen(c))
      .sort((a, b) => String(b.violations[0].issuedDate).localeCompare(String(a.violations[0].issuedDate)))
      .slice(0, 18);

    // High-severity repeat OSHA cases in this state (sorted highest fine first)
    const oshaRepeat = repeatRaw
      .filter((c) => c.state === rawState && matchPen(c))
      .sort((a, b) => b.violations[0].penaltyUsd - a.violations[0].penaltyUsd)
      .slice(0, 8);

    const oshaRecords = [...oshaNews, ...oshaRepeat, ...oshaSmall];

    return res.json({
      source: 'EPA ECHO + OSHA 3-Layer',
      state: rawState,
      stateName: ALLOWED_STATES.get(rawState),
      epaCount: epaRecords.length,
      oshaCount: oshaRecords.length,
      oshaBreakdown: {
        liveReleases: oshaNews.length,
        smallMid: oshaSmall.length,
        repeat: oshaRepeat.length,
      },
      fetchedAt: new Date().toISOString(),
      records: [...epaRecords, ...oshaRecords],
    });
  } catch (_err) {
    return res.status(502).json({ error: 'Unable to fetch combined EPA + OSHA records right now.' });
  } finally {
    clearTimeout(timeout);
  }
});

// Optional live DOL OSHA v4 API proxy (activates automatically when DOL_API_KEY is set)
app.get('/api/osha-search', async (req, res) => {
  const apiKey = process.env.DOL_API_KEY;
  if (!apiKey) {
    return res.status(503).json({
      error: 'Live OSHA API requires a free DOL_API_KEY from dataportal.dol.gov configured in server secrets.',
      needsKey: true,
    });
  }

  const rawState = String(req.query.state || 'OH').trim().toUpperCase();
  if (!ALLOWED_STATES.has(rawState)) {
    return res.status(400).json({ error: 'Invalid US state code.' });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const filter = JSON.stringify({
      field: 'site_state',
      operator: 'eq',
      value: rawState,
    });
    const url = new URL('https://apiprod.dol.gov/v4/get/osha/inspection/json');
    url.searchParams.set('limit', '25');
    url.searchParams.set('filter_object', filter);

    const resp = await fetch(url.toString(), {
      signal: controller.signal,
      headers: {
        'X-API-KEY': apiKey,
        Accept: 'application/json',
      },
    });
    if (!resp.ok) {
      throw new Error(`DOL OSHA API returned HTTP ${resp.status}`);
    }
    const json = await resp.json();
    const rows = Array.isArray(json?.data) ? json.data : [];

    const records = rows.map((row, idx) => {
      const actNum = String(row.activity_nr || idx).replace(/[^a-zA-Z0-9_-]/g, '');
      const st = String(row.site_state || rawState).toUpperCase();
      return {
        id: `osha-live-${actNum}`,
        isLive: true,
        name: String(row.estab_name || 'OSHA Inspected Establishment'),
        city: String(row.site_city || ''),
        state: st,
        stateName: ALLOWED_STATES.get(st) || st,
        address: [row.site_address, row.site_city, st, row.site_zip].filter(Boolean).join(', '),
        phone: 'Not in OSHA feed',
        website: `https://www.osha.gov/ords/imis/establishment.inspection_detail?id=${encodeURIComponent(actNum)}`,
        industry: String(row.naics_code ? `NAICS ${row.naics_code}` : 'OSHA Inspection'),
        naics: String(row.naics_code || 'N/A'),
        employeeEstimate: 'DOL OSHA Record',
        overview: `Live OSHA inspection pulled from apiprod.dol.gov (Activity #${actNum}).`,
        recommendedBuyers: ['Safety & EHS Consultants', 'Industrial Equipment & PPE'],
        violations: [
          {
            id: `osha-v-${actNum}`,
            agency: 'OSHA',
            caseNumber: `OSHA-${actNum}`,
            code: String(row.insp_type || 'OSHA Inspection'),
            statuteTitle: `Inspection Type ${String(row.insp_type || 'N/A')}`,
            severity: 'Serious',
            penaltyUsd: 0,
            issuedDate: String(row.open_date || 'N/A').slice(0, 10),
            abatementDeadline: '',
            status: row.close_case_date ? 'Abated' : 'Open',
            plainEnglishSummary: `Owner type: ${String(row.owner_type || 'Private')}. Scope: ${String(row.insp_scope || 'Full')}. Open official OSHA inspection detail for citation amounts.`,
            requiredAction: 'Review linked OSHA inspection detail page for cited standards and penalties.',
          },
        ],
      };
    });

    return res.json({ source: 'DOL OSHA', state: rawState, records });
  } catch (_err) {
    return res.status(502).json({ error: 'Unable to fetch from DOL OSHA API right now.' });
  } finally {
    clearTimeout(timeout);
  }
});

// Polite User-Agent header for public OSHA.gov enforcement releases (no API key or Login.gov required)
const OSHA_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; PenaltyIndex-DataSync/1.0; +https://penaltyindex.vercel.app)',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
};

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parsePenaltyFromText(text) {
  const s = String(text || '');
  // Match "$1.6 million", "$1.6M", "$400K", "$400,000", etc.
  const milMatch = s.match(/\$([0-9]+(?:\.[0-9]+)?)\s*(?:million|M)\b/i);
  if (milMatch) return Math.round(Number(milMatch[1]) * 1000000);
  const kMatch = s.match(/\$([0-9]+(?:\.[0-9]+)?)\s*K\b/i);
  if (kMatch) return Math.round(Number(kMatch[1]) * 1000);
  const rawMatch = s.match(/\$([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{5,})/);
  if (rawMatch) return Number(rawMatch[1].replace(/,/g, '')) || 0;
  return 0;
}

function parseDateFromSlug(href) {
  const m = String(href || '').match(/\/(\d{4})(\d{2})(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : 'N/A';
}

function parseLocationFromArticle(paragraphs) {
  for (const p of paragraphs.slice(0, 6)) {
    const m = p.match(/^([A-Z][A-Z\s.'-]+),\s*([A-Z]{2})\s*[–—-]/);
    if (m && ALLOWED_STATES.has(m[2])) {
      const cityRaw = m[1].trim();
      const city = cityRaw
        .toLowerCase()
        .replace(/\b\w/g, (ch) => ch.toUpperCase());
      return { city, state: m[2] };
    }
  }
  return { city: '', state: 'US' };
}

function parseSeverityFromText(text) {
  const lower = String(text || '').toLowerCase();
  if (lower.includes('willful')) return 'Willful';
  if (lower.includes('repeat')) return 'Repeat';
  return 'Serious';
}

// Live no-key OSHA Enforcement News Releases endpoint (polite User-Agent header)
let oshaNewsCache = { ts: 0, records: [] };

app.get('/api/osha-news', async (_req, res) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const result = await fetchOshaNewsCached(controller.signal);
    return res.json({
      source: 'OSHA News Releases',
      cached: result.cached,
      fetchedAt: new Date().toISOString(),
      records: result.records,
    });
  } catch (_err) {
    return res.status(502).json({
      error: 'Unable to reach osha.gov news releases right now. Please try again shortly.',
    });
  } finally {
    clearTimeout(timeout);
  }
});

// --- Stateless Server-Rendered pSEO & Trust Pages (no DB, no auth, zero paywall) ---
function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function fmtUsd(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return '—';
  return `$${Math.round(num).toLocaleString('en-US')}`;
}

function safeBaseUrl(req) {
  const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
  const cleanProto = proto === 'http' || proto === 'https' ? proto : 'https';
  const host = String(req.get('host') || 'localhost:3000').replace(/[^a-zA-Z0-9.:-]/g, '');
  return `${cleanProto}://${host}`;
}

// Single source of truth: load VIOLATION_GUIDES once from public/js/data.js
const SHARED_GUIDES = (() => {
  try {
    const src = fs.readFileSync(path.join(PUBLIC_DIR, 'js', 'data.js'), 'utf8');
    const ctx = { window: {} };
    vm.runInNewContext(src, ctx, { timeout: 1000 });
    return Array.isArray(ctx.window?.PENALTYINDEX_DATA?.VIOLATION_GUIDES)
      ? ctx.window.PENALTYINDEX_DATA.VIOLATION_GUIDES
      : [];
  } catch (_e) {
    return [];
  }
})();

const STATE_BY_SLUG = new Map();
for (const [code, name] of ALLOWED_STATES.entries()) {
  if (code !== 'DC') STATE_BY_SLUG.set(slugify(name), { code, name });
}
const GUIDE_BY_SLUG = new Map();
for (const g of SHARED_GUIDES) {
  GUIDE_BY_SLUG.set(slugify(g.code), g);
}

function clampWordBoundary(str, maxLen) {
  const clean = String(str || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean.replace(/[,;:\-]+$/, '').trim();
  const sliced = clean.slice(0, maxLen - 1);
  const lastSpace = sliced.lastIndexOf(' ');
  return (lastSpace > Math.floor(maxLen * 0.6) ? sliced.slice(0, lastSpace) : sliced)
    .replace(/[,;:\-]+$/, '')
    .trim();
}

function buildSeoTitle(primary, fallbackShort) {
  const p = String(primary || '').replace(/\s+/g, ' ').trim();
  if (p.length <= 60) return p;
  if (fallbackShort) {
    const f = String(fallbackShort).replace(/\s+/g, ' ').trim();
    if (f.length <= 60) return f;
  }
  return clampWordBoundary(p, 60);
}

function buildSeoDescription(primary, fallbackShort) {
  const p = String(primary || '').replace(/\s+/g, ' ').trim();
  if (p.length <= 155) return p;
  if (fallbackShort) {
    const f = String(fallbackShort).replace(/\s+/g, ' ').trim();
    if (f.length <= 155) return f;
  }
  const clipped = clampWordBoundary(p, 154);
  return /[.!?]$/.test(clipped) ? clipped : `${clipped}.`;
}

function renderSeoShell({
  title,
  shortTitle,
  description,
  shortDescription,
  canonicalUrl,
  breadcrumbs,
  crumbLabel,
  jsonLd,
  bodyHtml,
}) {
  const finalTitle = buildSeoTitle(title, shortTitle);
  const finalDesc = buildSeoDescription(description, shortDescription);
  const safeTitle = escapeHtml(finalTitle);
  const safeDesc = escapeHtml(finalDesc);
  const safeCanon = escapeHtml(canonicalUrl);
  const origin = canonicalUrl ? new URL(canonicalUrl).origin : '';
  const ogImage = origin ? `${origin}/og-image.png` : '/og-image.png';

  const trail = Array.isArray(breadcrumbs) && breadcrumbs.length > 0
    ? breadcrumbs
    : [
        { label: 'Home', href: '/' },
        { label: crumbLabel || 'Public Directory' },
      ];
  const lastCrumb = trail[trail.length - 1];

  const breadcrumbSchema = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: trail.map((item, idx) => {
      const entry = {
        '@type': 'ListItem',
        position: idx + 1,
        name: item.label,
      };
      if (item.href && origin) entry.item = `${origin}${item.href}`;
      else if (idx === trail.length - 1 && canonicalUrl) entry.item = canonicalUrl;
      return entry;
    }),
  };

  const ldItems = [
    ...(Array.isArray(jsonLd) ? jsonLd.filter(Boolean) : jsonLd ? [jsonLd] : []),
    breadcrumbSchema,
  ];
  const ldBlock = ldItems
    .map((item) => `<script type="application/ld+json">${JSON.stringify(item).replace(/</g, '\\u003c')}</script>`)
    .join('\n  ');

  const topTrailHtml = trail
    .map((item, idx) => {
      const isLast = idx === trail.length - 1;
      if (isLast) return `<span class="crumb-current" aria-current="page">${escapeHtml(item.label)}</span>`;
      const link = idx === 0
        ? `<a href="${escapeHtml(item.href || '/')}" class="brand-btn" style="color:#111827;text-decoration:none;"><img src="/favicon.svg" alt="" width="22" height="22" class="brand-mark" /><span>PenaltyIndex</span></a>`
        : `<a href="${escapeHtml(item.href || '/')}" class="crumb-root" style="text-decoration:none;">${escapeHtml(item.label)}</a>`;
      return `${link}<span class="crumb-sep" aria-hidden="true">/</span>`;
    })
    .join('');

  const pageTrailHtml = `
    <nav class="breadcrumb-bar" aria-label="Breadcrumb">
      <ol class="breadcrumb-list">
        ${trail
          .map((item, idx) => {
            const isLast = idx === trail.length - 1;
            return isLast
              ? `<li><span aria-current="page">${escapeHtml(item.label)}</span></li>`
              : `<li><a href="${escapeHtml(item.href || '/')}">${escapeHtml(item.label)}</a></li>`;
          })
          .join('')}
      </ol>
    </nav>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle}</title>
  <meta name="description" content="${safeDesc}" />
  <meta name="robots" content="index, follow" />
  <link rel="canonical" href="${safeCanon}" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="PenaltyIndex" />
  <meta property="og:title" content="${safeTitle}" />
  <meta property="og:description" content="${safeDesc}" />
  <meta property="og:url" content="${safeCanon}" />
  <meta property="og:image" content="${escapeHtml(ogImage)}" />
  <meta property="og:image:type" content="image/png" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta property="og:image:alt" content="PenaltyIndex — US EPA and OSHA Public Penalty Directory" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${safeTitle}" />
  <meta name="twitter:description" content="${safeDesc}" />
  <meta name="twitter:image" content="${escapeHtml(ogImage)}" />
  <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
  <link rel="icon" href="/favicon-32x32.png" type="image/png" sizes="32x32" />
  <link rel="shortcut icon" href="/favicon.ico" />
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="/styles.css" />
  ${ldBlock}
</head>
<body>
  <header class="topbar">
    <div class="topbar-left">
      <nav class="breadcrumb" aria-label="Breadcrumb">${topTrailHtml || `<span class="crumb-current">${escapeHtml(lastCrumb.label)}</span>`}</nav>
    </div>
    <div class="topbar-actions">
      <a href="/directory" class="btn btn-secondary" style="text-decoration:none;">All 50 States</a>
      <a href="/" class="btn btn-primary" style="text-decoration:none;">Open Live App</a>
    </div>
  </header>
  <main class="main-content" style="max-width:1160px;">
    ${pageTrailHtml}
    ${bodyHtml}
  </main>
  <footer class="site-footer" style="max-width:1160px;margin:0 auto;width:100%;">
    <div class="site-footer-links">
      <a href="/">Home</a>
      <a href="/directory">All 50 States &amp; Codes</a>
      <a href="/top-fines-2027">2027 Top Fines</a>
      <a href="/osha-top-10-2027">2027 OSHA Top Standards</a>
      <a href="/sources">Data Sources &amp; Attribution</a>
      <a href="/sources#privacy">Privacy Policy</a>
      <a href="/sources#terms">Terms of Use</a>
      <a href="/sitemap.xml">Sitemap</a>
    </div>
    <p class="site-footer-note">Free public compliance directory. EPA data from echodata.epa.gov; OSHA data from osha.gov and SpecStreamAI (CC BY 4.0).</p>
  </footer>
</body>
</html>`;
}

function buildStateFaqItems(entry, stats) {
  const { totalRecords, epaCount, oshaCount, totalUsd, topIndustry, topCode } = stats;
  const splitText = totalRecords > 0
    ? `${epaCount} EPA ECHO facility record(s) and ${oshaCount} OSHA inspection citation(s), totaling ${fmtUsd(totalUsd)} in listed penalties`
    : 'federal EPA ECHO facility enforcement history and OSHA workplace safety citations across public releases and inspection mirrors';
  return [
    {
      q: `How many EPA and OSHA enforcement records are listed for ${entry.name}?`,
      a: `This ${entry.name} (${entry.code}) summary currently lists ${totalRecords} recent records: ${splitText}. You can open the live interactive directory to search all ${entry.name} facilities and export free CSV files.`,
    },
    {
      q: `Which industries and codes are most cited in ${entry.name}?`,
      a: topIndustry
        ? `In recent ${entry.name} filings, ${topIndustry} appears most frequently${topCode ? `, with ${topCode} among the top cited regulatory standards` : ''}.`
        : `${entry.name} citations span manufacturing, construction, chemical processing, and logistics under federal EPA and OSHA standards.`,
    },
    {
      q: `How often does ${entry.name} EPA and OSHA data refresh?`,
      a: `Official EPA ECHO facility penalties refresh weekly from echodata.epa.gov, OSHA major enforcement releases update as published on osha.gov, and small/mid ($350–$25K+) and repeat OSHA inspection mirrors come from periodic CC BY 4.0 snapshots.`,
    },
  ];
}

function buildCodeFaqItems(guide, matchCount, topStates) {
  const statesText = topStates.length > 0
    ? `Recent cited cases include employers in ${topStates.slice(0, 3).map((s) => s.name).join(', ')}.`
    : 'Employers across manufacturing, construction, and industrial sectors are regularly inspected under this standard.';
  return [
    {
      q: `What is the typical penalty for ${guide.code} (${guide.shortTitle})?`,
      a: `Penalties for ${guide.code} typically range from ${guide.typicalFineRange}, depending on whether the violation is classified as Serious, Repeat, Willful, or Significant Non-Compliance.`,
    },
    {
      q: `What triggers ${guide.code} citations during inspections?`,
      a: `Common triggers include ${(guide.commonTriggers || []).join('; ')}. Facilities usually have ${guide.typicalAbatementWindow} to document corrective action.`,
    },
    {
      q: `How many cited companies are shown for ${guide.code}?`,
      a: `This page currently lists ${matchCount} recent ${guide.agency} enforcement records matching ${guide.code}. ${statesText}`,
    },
  ];
}

function renderFaqSection(faqs) {
  return `
    <section class="panel panel-pad">
      <h2 class="panel-title" style="margin-bottom:14px;">Frequently Asked Questions</h2>
      <div class="seo-faq-list">
        ${faqs
          .map(
            (f) => `<article class="seo-faq-item">
              <h3>${escapeHtml(f.q)}</h3>
              <p class="docket-body">${escapeHtml(f.a)}</p>
            </article>`
          )
          .join('')}
      </div>
    </section>`;
}

function toFaqJsonLd(faqs) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faqs.map((f) => ({
      '@type': 'Question',
      name: f.q,
      acceptedAnswer: {
        '@type': 'Answer',
        text: f.a,
      },
    })),
  };
}

function renderAllStatesDirectoryGrid(activeSlug) {
  return Array.from(STATE_BY_SLUG.entries())
    .sort((a, b) => a[1].name.localeCompare(b[1].name))
    .map(([slug, st]) => `<a href="/state/${escapeHtml(slug)}" class="seo-chip${slug === activeSlug ? ' active' : ''}">${escapeHtml(st.name)} (${escapeHtml(st.code)})</a>`)
    .join('');
}

function renderAllCodeGuidesGrid(activeSlug) {
  return SHARED_GUIDES.map((g) => {
    const slug = slugify(g.code);
    const cls = g.agency === 'OSHA' ? 'stamp-osha' : 'stamp-epa';
    return `<a href="/code/${escapeHtml(slug)}" class="seo-code-card${slug === activeSlug ? ' active' : ''}">
      <div class="seo-code-top">
        <span class="mono" style="font-size:12px;font-weight:600;color:var(--accent);">${escapeHtml(g.code)}</span>
        <span class="stamp ${cls}">${escapeHtml(g.agency)}</span>
      </div>
      <div class="seo-code-title">${escapeHtml(g.shortTitle)}</div>
      <div class="seo-code-meta">${escapeHtml(g.typicalFineRange)}</div>
    </a>`;
  }).join('');
}

function renderCompanyCell(c) {
  const href = c.slug ? `/company/${escapeHtml(c.slug)}` : '';
  const titleHtml = href ? `<a href="${href}">${escapeHtml(c.name)}</a>` : escapeHtml(c.name);
  const officialLink = c.website && /^https?:\/\//i.test(c.website)
    ? ` · <a href="${escapeHtml(c.website)}" target="_blank" rel="noopener noreferrer" class="docket-note">Official Docket ↗</a>`
    : '';
  return `<div class="cell-title">${titleHtml}</div><div class="cell-sub">${escapeHtml(c.industry)}${officialLink}</div>`;
}

function getSnapshotEpaProfiles() {
  const bySlug = new Map();
  if (Array.isArray(epaNationalCache.facilities)) {
    for (const f of epaNationalCache.facilities) {
      const st = String(f.FacState || '').trim().toUpperCase();
      if (!ALLOWED_STATES.has(st)) continue;
      const p = mapEpaFacilityToProfile(f, st);
      if (p.slug && !bySlug.has(p.slug)) bySlug.set(p.slug, p);
    }
  }
  for (const entry of epaStateCache.values()) {
    if (!Array.isArray(entry.records)) continue;
    for (const p of entry.records) {
      if (p.slug && !bySlug.has(p.slug)) bySlug.set(p.slug, p);
    }
  }
  return Array.from(bySlug.values());
}

async function getSitemapCompanies(signal) {
  const epaList = getSnapshotEpaProfiles();
  const extraPromises = [];
  if (hfOshaCache.repeat.records.length === 0) {
    extraPromises.push(fetchHfOshaLayer('repeat', signal).catch(() => []));
  }
  if (hfOshaCache.smallMid.records.length === 0) {
    extraPromises.push(fetchHfOshaLayer('smallMid', signal).catch(() => []));
  }
  if (extraPromises.length > 0) {
    await Promise.race([
      Promise.allSettled(extraPromises),
      new Promise((resolve) => setTimeout(resolve, 4500)),
    ]);
  }
  const bySlug = new Map();
  for (const c of epaList) {
    if (c.slug) bySlug.set(c.slug, c);
  }
  for (const c of oshaNewsCache.records || []) {
    if (c.slug && !bySlug.has(c.slug)) bySlug.set(c.slug, c);
  }
  for (const c of hfOshaCache.repeat.records || []) {
    if (c.slug && !bySlug.has(c.slug)) bySlug.set(c.slug, c);
  }
  const topSmall = [...(hfOshaCache.smallMid.records || [])]
    .filter((c) => (c.violations[0]?.penaltyUsd || 0) > 0)
    .sort((a, b) => (b.violations[0]?.penaltyUsd || 0) - (a.violations[0]?.penaltyUsd || 0))
    .slice(0, 1000);
  for (const c of topSmall) {
    if (c.slug && !bySlug.has(c.slug)) bySlug.set(c.slug, c);
  }
  return Array.from(bySlug.values()).slice(0, 2500);
}

async function fetchEpaFacilityByFrs(regId, fallbackState, signal) {
  const cleanId = String(regId || '').replace(/[^0-9]/g, '');
  if (!cleanId) return null;
  const searchUrl = new URL('https://echodata.epa.gov/echo/echo_rest_services.get_facilities');
  searchUrl.searchParams.set('output', 'JSON');
  searchUrl.searchParams.set('p_frs', cleanId);
  const initResp = await fetch(searchUrl.toString(), { signal, headers: { Accept: 'application/json' } });
  if (!initResp.ok) return null;
  const initJson = await initResp.json();
  const qid = initJson?.Results?.QueryID;
  if (!qid) return null;

  const qidUrl = new URL('https://echodata.epa.gov/echo/echo_rest_services.get_qid');
  qidUrl.searchParams.set('output', 'JSON');
  qidUrl.searchParams.set('qid', String(qid));
  qidUrl.searchParams.set('pageno', '1');
  qidUrl.searchParams.set('responseset', '5');
  qidUrl.searchParams.set('qcolumns', EPA_QCOLUMNS);
  const pageResp = await fetch(qidUrl.toString(), { signal, headers: { Accept: 'application/json' } });
  if (!pageResp.ok) return null;
  const pageJson = await pageResp.json();
  const fac = Array.isArray(pageJson?.Results?.Facilities) ? pageJson.Results.Facilities[0] : null;
  if (!fac) return null;
  const st = String(fac.FacState || fallbackState || 'US').trim().toUpperCase();
  return mapEpaFacilityToProfile(fac, st);
}

async function findCompanyBySlug(targetSlug, signal) {
  const cleanSlug = String(targetSlug || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (!cleanSlug) return null;

  // 1. Check in-memory EPA snapshot + cached EPA state lists immediately
  const epaPool = getSnapshotEpaProfiles();
  const epaHit = epaPool.find((c) => c.slug === cleanSlug);
  if (epaHit) return epaHit;

  // 2. Check warm OSHA caches
  const warmOsha = [
    ...(oshaNewsCache.records || []),
    ...(hfOshaCache.repeat.records || []),
    ...(hfOshaCache.smallMid.records || []),
  ];
  const warmHit = warmOsha.find((c) => c.slug === cleanSlug);
  if (warmHit) return warmHit;

  // 3. Load cold OSHA layers on demand (cached 6h once fetched)
  const [rpRes, smRes, newsRes] = await Promise.allSettled([
    hfOshaCache.repeat.records.length > 0 ? Promise.resolve(hfOshaCache.repeat.records) : fetchHfOshaLayer('repeat', signal),
    hfOshaCache.smallMid.records.length > 0 ? Promise.resolve(hfOshaCache.smallMid.records) : fetchHfOshaLayer('smallMid', signal),
    oshaNewsCache.records.length > 0 ? Promise.resolve({ records: oshaNewsCache.records }) : fetchOshaNewsCached(signal),
  ]);
  const loadedPool = [
    ...(rpRes.status === 'fulfilled' ? rpRes.value : []),
    ...(smRes.status === 'fulfilled' ? smRes.value : []),
    ...(newsRes.status === 'fulfilled' ? newsRes.value.records || [] : []),
  ];
  const oshaHit = loadedPool.find((c) => c.slug === cleanSlug);
  if (oshaHit) return oshaHit;

  // 4. Live EPA FRS Registry ID lookup for any state facility clicked from the homepage
  const frsMatch = cleanSlug.match(/-([a-z]{2})-(\d{10,14})$/);
  if (frsMatch) {
    const stUpper = frsMatch[1].toUpperCase();
    const regId = frsMatch[2];
    const directEpa = await fetchEpaFacilityByFrs(regId, stUpper, signal).catch(() => null);
    if (directEpa) return directEpa;
    if (ALLOWED_STATES.has(stUpper)) {
      const stList = await fetchEpaFacilitiesForState(stUpper, 0, 25, signal).catch(() => []);
      const hit = stList.find((c) => c.slug === cleanSlug || c.registryId === regId);
      if (hit) return hit;
    }
  }

  return null;
}

app.get('/robots.txt', (req, res) => {
  const base = safeBaseUrl(req);
  res.type('text/plain').send(`User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${base}/sitemap.xml\n`);
});

app.get('/sitemap.xml', async (req, res) => {
  const base = safeBaseUrl(req);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  let companies = [];
  try {
    companies = await getSitemapCompanies(controller.signal);
  } catch (_e) {
    companies = getSnapshotEpaProfiles();
  } finally {
    clearTimeout(timeout);
  }

  const urls = [
    { loc: `${base}/`, lastmod: lastRealDataDate, changefreq: 'daily', priority: '1.0' },
    { loc: `${base}/directory`, lastmod: lastRealDataDate, changefreq: 'daily', priority: '0.9' },
    { loc: `${base}/top-fines-2027`, lastmod: lastRealDataDate, changefreq: 'daily', priority: '0.9' },
    { loc: `${base}/osha-top-10-2027`, lastmod: lastRealDataDate, changefreq: 'weekly', priority: '0.9' },
    { loc: `${base}/sources`, lastmod: lastRealDataDate, changefreq: 'monthly', priority: '0.5' },
    ...Array.from(STATE_BY_SLUG.keys()).map((s) => ({
      loc: `${base}/state/${s}`,
      lastmod: lastRealDataDate,
      changefreq: 'weekly',
      priority: '0.8',
    })),
    ...Array.from(GUIDE_BY_SLUG.keys()).map((s) => ({
      loc: `${base}/code/${s}`,
      lastmod: lastRealDataDate,
      changefreq: 'weekly',
      priority: '0.8',
    })),
    ...companies.map((c) => ({
      loc: `${base}/company/${c.slug}`,
      lastmod: lastRealDataDate,
      changefreq: 'weekly',
      priority: '0.7',
    })),
  ];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n${urls
    .map((u) => `  <url><loc>${escapeHtml(u.loc)}</loc><lastmod>${escapeHtml(u.lastmod)}</lastmod><changefreq>${u.changefreq}</changefreq><priority>${u.priority}</priority></url>`)
    .join('\n')}\n</urlset>`;
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('application/xml').send(xml);
});

app.get('/directory', async (req, res) => {
  const base = safeBaseUrl(req);
  const canonicalUrl = `${base}/directory`;
  const cached = seoHtmlCache.get(canonicalUrl);
  if (cached && Date.now() - cached.ts < SEO_CACHE_TTL_MS) {
    res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
    return res.type('html').send(cached.html);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 14000);
  let recentRecords = [];
  try {
    const [epaNat, newsRes, repeatRes] = await Promise.allSettled([
      fetchEpaNationalSample(controller.signal),
      fetchOshaNewsCached(controller.signal),
      fetchHfOshaLayer('repeat', controller.signal),
    ]);
    const epaMapped = epaNat.status === 'fulfilled'
      ? epaNat.value
          .map((f) => mapEpaFacilityToProfile(f, String(f.FacState || 'US').toUpperCase()))
          .filter((c) => ALLOWED_STATES.has(c.state) && c.violations.reduce((s, v) => s + v.penaltyUsd, 0) > 0)
          .slice(0, 10)
      : [];
    const news = newsRes.status === 'fulfilled' ? (newsRes.value.records || []).slice(0, 5) : [];
    const repeat = repeatRes.status === 'fulfilled' ? repeatRes.value.slice(0, 10) : [];
    recentRecords = [...news, ...epaMapped, ...repeat].slice(0, 20);
  } catch (_e) {
    // Render directory index even if upstream sample times out
  } finally {
    clearTimeout(timeout);
  }

  const rowsHtml = recentRecords.length === 0
    ? '<tr><td colspan="5" class="docket-note" style="text-align:center;padding:24px;">Open any state or violation code link above to inspect records.</td></tr>'
    : recentRecords.map((c) => {
        const v = c.violations[0] || {};
        const pen = c.violations.reduce((s, x) => s + (x.penaltyUsd || 0), 0);
        const ag = String(v.agency || 'EPA').toUpperCase();
        const stSlug = slugify(ALLOWED_STATES.get(c.state) || '');
        const stateLink = stSlug && STATE_BY_SLUG.has(stSlug)
          ? `<a href="/state/${escapeHtml(stSlug)}">${escapeHtml([c.city, c.state].filter(Boolean).join(', '))}</a>`
          : escapeHtml([c.city, c.state].filter(Boolean).join(', '));
        return `<tr>
          <td>${renderCompanyCell(c)}</td>
          <td><span class="stamp ${ag === 'OSHA' ? 'stamp-osha' : 'stamp-epa'}">${escapeHtml(ag)}</span> <span class="mono" style="margin-left:6px;font-size:12px;">${escapeHtml(v.code || '')}</span></td>
          <td>${stateLink}</td>
          <td class="mono">${escapeHtml(v.issuedDate || 'N/A')}</td>
          <td class="right ${pen >= 100000 ? 'penalty-val penalty-major' : 'penalty-val'}">${escapeHtml(fmtUsd(pen))}</td>
        </tr>`;
      }).join('');

  const statePenMap = new Map();
  let snapshotTotalUsd = 0;
  for (const c of recentRecords) {
    const pen = c.violations.reduce((s, x) => s + (x.penaltyUsd || 0), 0);
    snapshotTotalUsd += pen;
    if (ALLOWED_STATES.has(c.state)) {
      const prev = statePenMap.get(c.state) || { code: c.state, name: ALLOWED_STATES.get(c.state) || c.state, total: 0, count: 0 };
      prev.total += pen;
      prev.count += 1;
      statePenMap.set(c.state, prev);
    }
  }
  const topDirStates = Array.from(statePenMap.values()).sort((a, b) => b.total - a.total).slice(0, 6);
  const maxDirStateTotal = Math.max(1, ...topDirStates.map((s) => s.total));
  const dirStateBarsHtml = topDirStates.length > 0
    ? topDirStates.map((s) => {
        const pct = Math.max(4, Math.round((s.total / maxDirStateTotal) * 100));
        const stSlug = slugify(s.name);
        const labelHtml = STATE_BY_SLUG.has(stSlug)
          ? `<a href="/state/${escapeHtml(stSlug)}" class="bar-label">${escapeHtml(s.name)}</a>`
          : `<span class="bar-label">${escapeHtml(s.name)}</span>`;
        return `<div class="bar-row">
          ${labelHtml}
          <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
          <span class="bar-val">${escapeHtml(fmtUsd(s.total))}</span>
        </div>`;
      }).join('')
    : '<p class="docket-note">Select any state below to inspect regional enforcement metrics.</p>';

  const dirFaqs = [
    {
      q: 'How do you look up a company’s OSHA violations or EPA fines in 2027?',
      a: 'Search any company name, 29 CFR standard, or EPA statute in the PenaltyIndex live feed, or browse the state directories and company pages below to inspect exact inspection numbers, FRS Registry IDs, and settlement totals.',
    },
    {
      q: 'Are OSHA inspection records and EPA ECHO enforcement fines public record?',
      a: 'Yes. US EPA ECHO facility enforcement data (echodata.epa.gov) and US Department of Labor OSHA inspection citations and press releases (osha.gov) are public records accessible without paywalls or logins.',
    },
    {
      q: 'What official government fields appear on each company profile page?',
      a: 'EPA company pages show Registry ID, compliance status, quarters in non-compliance, formal action counts, CAA/CWA/RCRA penalty splits, active permits, settlements, notices, and TRI chemical releases. OSHA pages show inspection number, ownership, site employees, inspection scope/focus, initial vs. current penalties, severity counts, and every cited 29 CFR code.',
    },
  ];

  const html = renderSeoShell({
    title: '2027 OSHA & EPA Fines by State (All 50) | PenaltyIndex',
    description: 'Search 2027 US EPA environmental fines and OSHA citations across all 50 states, 29 CFR standards, and individual company dockets with free CSV downloads.',
    canonicalUrl,
    breadcrumbs: [
      { label: 'Home', href: '/' },
      { label: 'All 50 States & Codes' },
    ],
    jsonLd: [
      {
        '@context': 'https://schema.org',
        '@type': 'CollectionPage',
        name: 'PenaltyIndex 2027 National EPA & OSHA Directory',
        url: canonicalUrl,
        isAccessibleForFree: true,
      },
      toFaqJsonLd(dirFaqs),
    ],
    bodyHtml: `
      <div class="page-header">
        <div>
          <h1 class="page-title">All 50 States &amp; Violation Code Guides (2027)</h1>
          <p class="page-subtitle">Free public US EPA ECHO environmental penalties and 3-layer OSHA workplace safety citations across all 50 states, company dockets, and top federal statutes.</p>
        </div>
        <div class="source-controls">
          <a href="/top-fines-2027" class="btn btn-secondary" style="text-decoration:none;">2027 Top Fines</a>
          <a href="/osha-top-10-2027" class="btn btn-secondary" style="text-decoration:none;">OSHA Top Standards</a>
          <a href="/" class="btn btn-primary" style="text-decoration:none;">Launch Live Search →</a>
        </div>
      </div>
      <section class="kpi-strip">
        <div class="kpi-cell"><div class="kpi-label">State Directories</div><div class="kpi-value">50</div><div class="kpi-sub">All US jurisdictions indexed</div></div>
        <div class="kpi-cell"><div class="kpi-label">Statute Guides</div><div class="kpi-value">${SHARED_GUIDES.length}</div><div class="kpi-sub">OSHA 29 CFR &amp; EPA laws</div></div>
        <div class="kpi-cell"><div class="kpi-label">Snapshot Penalties</div><div class="kpi-value">${escapeHtml(fmtUsd(snapshotTotalUsd))}</div><div class="kpi-sub">Across ${recentRecords.length} listed cases</div></div>
        <div class="kpi-cell"><div class="kpi-label">Refresh Cadence</div><div class="kpi-value" style="font-size:20px;">Daily</div><div class="kpi-sub">Last sync ${escapeHtml(lastRealDataDate)}</div></div>
      </section>
      <div class="form-two">
        <section class="panel panel-pad">
          <h2 class="panel-title" style="margin-bottom:6px;">Top States in Current Snapshot</h2>
          <p class="panel-desc" style="margin-bottom:14px;">Penalty totals across the top national EPA ECHO and OSHA repeat cases.</p>
          <div class="chart-grid">${dirStateBarsHtml}</div>
        </section>
        <section class="panel panel-pad">
          <h2 class="panel-title" style="margin-bottom:6px;">2027 Research Hubs &amp; Coverage</h2>
          <p class="panel-desc" style="margin-bottom:10px;">Zero paywalls, accounts, or gated exports.</p>
          <div class="kv-list">
            <div class="kv-row"><span class="kv-label">2027 Top Fines</span><a href="/top-fines-2027" class="kv-val">Largest EPA &amp; OSHA Fines →</a></div>
            <div class="kv-row"><span class="kv-label">2027 Top Cited</span><a href="/osha-top-10-2027" class="kv-val">OSHA Most Cited 29 CFR Standards →</a></div>
            <div class="kv-row"><span class="kv-label">EPA ECHO + DFR</span><span class="kv-val mono">echodata.epa.gov</span></div>
            <div class="kv-row"><span class="kv-label">Last Data Sync</span><span class="kv-val mono">${escapeHtml(lastRealDataDate)}</span></div>
          </div>
        </section>
      </div>
      <section class="panel panel-pad">
        <h2 class="panel-title" style="margin-bottom:6px;">Browse All 50 State Enforcement Directories</h2>
        <p class="panel-desc" style="margin-bottom:14px;">Each state directory combines EPA ECHO facility penalties with live OSHA releases, small/mid fines ($350–$25K+), and repeat citations.</p>
        <div class="seo-state-grid">${renderAllStatesDirectoryGrid('')}</div>
      </section>
      <section id="code-guides" class="panel panel-pad">
        <h2 class="panel-title" style="margin-bottom:6px;">Browse EPA &amp; OSHA Violation Code Guides</h2>
        <p class="panel-desc" style="margin-bottom:14px;">Penalty ranges, inspection triggers, and cited employers by 29 CFR and EPA statute.</p>
        <div class="seo-code-grid">${renderAllCodeGuidesGrid('')}</div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2 class="panel-title">National Enforcement Snapshot (${recentRecords.length})</h2></div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Company / Facility</th><th>Agency &amp; Code</th><th>Location</th><th>Date</th><th class="right">Penalty</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </section>
      ${renderFaqSection(dirFaqs)}`,
  });

  if (recentRecords.length > 0) {
    boundedCacheSet(seoHtmlCache, canonicalUrl, { ts: Date.now(), html }, MAX_HTML_CACHE);
  }
  res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
  res.type('html').send(html);
});

app.get('/state/:slug', async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase();
  const entry = STATE_BY_SLUG.get(slug);
  if (!entry) {
    const base = safeBaseUrl(req);
    const html404 = renderSeoShell({
      title: 'State Directory Not Found | PenaltyIndex',
      description: 'Browse official US EPA ECHO and OSHA enforcement records across all 50 states.',
      canonicalUrl: `${base}/directory`,
      breadcrumbs: [{ label: 'Home', href: '/' }, { label: 'Directory', href: '/directory' }, { label: 'State Not Found' }],
      bodyHtml: `<section class="panel panel-pad">
        <h1 class="page-title">State Enforcement Directory Not Found</h1>
        <p class="page-subtitle" style="margin-top:8px;">No US state directory matched that URL. Browse all 50 state hubs below.</p>
        <div class="source-controls" style="margin-top:16px;">
          <a href="/directory" class="btn btn-primary" style="text-decoration:none;">Browse All 50 States →</a>
          <a href="/" class="btn btn-secondary" style="text-decoration:none;">Return to Live Feed</a>
        </div>
      </section>`,
    });
    return res.status(404).type('html').send(html404);
  }

  const base = safeBaseUrl(req);
  const canonicalUrl = `${base}/state/${slugify(entry.name)}`;
  const cachedPage = seoHtmlCache.get(canonicalUrl);
  if (cachedPage && Date.now() - cachedPage.ts < SEO_CACHE_TTL_MS) {
    res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
    return res.type('html').send(cachedPage.html);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 16000);

  let epaRecords = [];
  let oshaRecords = [];
  try {
    const [epaRes, newsRes, smallRes, repeatRes] = await Promise.allSettled([
      fetchEpaFacilitiesForState(entry.code, 0, 12, controller.signal),
      fetchOshaNewsCached(controller.signal),
      fetchHfOshaLayer('smallMid', controller.signal),
      fetchHfOshaLayer('repeat', controller.signal),
    ]);
    epaRecords = epaRes.status === 'fulfilled' ? epaRes.value : [];
    const news = newsRes.status === 'fulfilled' ? (newsRes.value.records || []).filter((r) => r.state === entry.code) : [];
    const small = smallRes.status === 'fulfilled'
      ? smallRes.value.filter((r) => r.state === entry.code && r.violations[0].penaltyUsd > 0)
          .sort((a, b) => String(b.violations[0].issuedDate).localeCompare(String(a.violations[0].issuedDate)))
          .slice(0, 12)
      : [];
    const repeat = repeatRes.status === 'fulfilled'
      ? repeatRes.value.filter((r) => r.state === entry.code).slice(0, 6)
      : [];
    oshaRecords = [...news, ...repeat, ...small];
  } catch (_e) {
    // Render graceful state shell even if upstream times out
  } finally {
    clearTimeout(timeout);
  }

  const all = [...epaRecords, ...oshaRecords];
  const epaTotalUsd = epaRecords.reduce((s, c) => s + c.violations.reduce((a, v) => a + (v.penaltyUsd || 0), 0), 0);
  const oshaTotalUsd = oshaRecords.reduce((s, c) => s + c.violations.reduce((a, v) => a + (v.penaltyUsd || 0), 0), 0);
  const totalUsd = epaTotalUsd + oshaTotalUsd;
  const avgUsd = all.length > 0 ? Math.round(totalUsd / all.length) : 0;

  // Unique per-state breakdown
  const industryCounts = new Map();
  const codeCounts = new Map();
  let topRecord = null;
  let topRecordPen = 0;

  all.forEach((c) => {
    const ind = c.industry || 'Industrial Facility';
    industryCounts.set(ind, (industryCounts.get(ind) || 0) + 1);
    const pen = c.violations.reduce((a, v) => a + (v.penaltyUsd || 0), 0);
    if (pen > topRecordPen) {
      topRecordPen = pen;
      topRecord = c;
    }
    (c.violations || []).forEach((v) => {
      if (v.code) codeCounts.set(v.code, (codeCounts.get(v.code) || 0) + 1);
    });
  });

  const topIndustries = Array.from(industryCounts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 4);
  const topCodes = Array.from(codeCounts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const epaSharePct = totalUsd > 0 ? Math.round((epaTotalUsd / totalUsd) * 100) : 0;
  const oshaSharePct = totalUsd > 0 ? 100 - epaSharePct : 0;

  const analysisText = all.length > 0
    ? `Across ${all.length} listed ${entry.name} (${entry.code}) enforcement records totaling ${fmtUsd(totalUsd)} (averaging ${fmtUsd(avgUsd)} per listed entity), EPA ECHO accounts for ${epaSharePct}% (${fmtUsd(epaTotalUsd)} across ${epaRecords.length} facilities) while OSHA inspections represent ${oshaSharePct}% (${fmtUsd(oshaTotalUsd)} across ${oshaRecords.length} citations).${topRecord ? ` The highest single listed penalty in ${entry.name} is ${topRecord.name} at ${fmtUsd(topRecordPen)}.` : ''}${topIndustries.length > 0 ? ` Frequently cited sectors include ${topIndustries.map(([n, cnt]) => `${n} (${cnt})`).join(', ')}.` : ''}`
    : `${entry.name} (${entry.code}) enforcement data combines EPA ECHO major facility fines (refreshed weekly) with OSHA workplace safety inspections and press releases. Open the interactive directory to run a fresh live lookup for ${entry.name}.`;

  const faqs = buildStateFaqItems(entry, {
    totalRecords: all.length,
    epaCount: epaRecords.length,
    oshaCount: oshaRecords.length,
    totalUsd,
    topIndustry: topIndustries[0] ? topIndustries[0][0] : '',
    topCode: topCodes[0] ? topCodes[0][0] : '',
  });

  const rowsHtml = all.length === 0
    ? '<tr><td colspan="5" class="docket-note" style="text-align:center;padding:28px;">No records returned right now. Open the interactive directory to refresh live sources.</td></tr>'
    : all.map((c) => {
        const v = c.violations[0] || {};
        const pen = c.violations.reduce((s, x) => s + (x.penaltyUsd || 0), 0);
        const ag = String(v.agency || 'EPA').toUpperCase();
        const stampCls = ag === 'OSHA' ? 'stamp-osha' : 'stamp-epa';
        const penCls = pen >= 100000 ? 'penalty-val penalty-major' : 'penalty-val';
        const matchingGuide = GUIDE_BY_SLUG.get(slugify(v.code || ''));
        const codeHtml = matchingGuide
          ? `<a href="/code/${escapeHtml(slugify(matchingGuide.code))}" class="mono" style="margin-left:6px;font-size:12px;">${escapeHtml(v.code)}</a>`
          : `<span class="mono" style="margin-left:6px;font-size:12px;">${escapeHtml(v.code || '')}</span>`;
        return `<tr>
          <td>${renderCompanyCell(c)}</td>
          <td><span class="stamp ${stampCls}">${escapeHtml(ag)}</span>${codeHtml}</td>
          <td>${escapeHtml([c.city, c.state].filter(Boolean).join(', '))}</td>
          <td class="mono">${escapeHtml(v.issuedDate || 'N/A')}</td>
          <td class="right ${penCls}">${escapeHtml(fmtUsd(pen))}</td>
        </tr>`;
      }).join('');

  const topCodesHtml = topCodes.length > 0
    ? topCodes.map(([code, cnt]) => {
        const g = GUIDE_BY_SLUG.get(slugify(code));
        return g
          ? `<a href="/code/${escapeHtml(slugify(g.code))}" class="seo-chip">${escapeHtml(code)} (${cnt})</a>`
          : `<span class="seo-chip">${escapeHtml(code)} (${cnt})</span>`;
      }).join('')
    : `<span class="docket-note">Browse all federal CFR and EPA guides below.</span>`;

  const title = buildSeoTitle(
    `${entry.name} EPA & OSHA Fines 2027 (${entry.code}) | PenaltyIndex`,
    `${entry.name} EPA & OSHA Fines (${entry.code}) | PenaltyIndex`
  );
  const description = buildSeoDescription(
    all.length > 0 && totalUsd > 0
      ? `${fmtUsd(totalUsd)} in ${entry.name} (${entry.code}) EPA & OSHA fines across ${all.length} cited employers in 2027. Search company dockets, codes & free CSV.`
      : `Lookup 2027 ${entry.name} (${entry.code}) EPA facility penalties and OSHA safety citations. Browse cited companies and export free CSV records.`,
    `Browse ${all.length} ${entry.name} (${entry.code}) EPA & OSHA fine records totaling ${fmtUsd(totalUsd)} in 2027. Free company dockets & CSV exports.`
  );

  const industryPenMap = new Map();
  all.forEach((c) => {
    const ind = c.industry || 'Industrial Facility';
    const pen = c.violations.reduce((a, v) => a + (v.penaltyUsd || 0), 0);
    const prev = industryPenMap.get(ind) || { name: ind, count: 0, total: 0 };
    prev.count += 1;
    prev.total += pen;
    industryPenMap.set(ind, prev);
  });
  const topIndBars = Array.from(industryPenMap.values())
    .sort((a, b) => (b.total - a.total) || (b.count - a.count))
    .slice(0, 5);
  const maxIndTotal = Math.max(1, ...topIndBars.map((x) => x.total || x.count));
  const indBarsHtml = topIndBars.length > 0
    ? topIndBars.map((item) => {
        const val = item.total > 0 ? item.total : item.count;
        const pct = Math.max(6, Math.round((val / maxIndTotal) * 100));
        return `<div class="bar-row">
          <span class="bar-label" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
          <span class="bar-val">${item.total > 0 ? escapeHtml(fmtUsd(item.total)) : `${item.count} cases`}</span>
        </div>`;
      }).join('')
    : `<p class="docket-note">Open the interactive directory to query industries across ${escapeHtml(entry.name)}.</p>`;

  const html = renderSeoShell({
    title,
    description,
    canonicalUrl,
    breadcrumbs: [
      { label: 'Home', href: '/' },
      { label: 'Directory', href: '/directory' },
      { label: `${entry.name} (${entry.code})` },
    ],
    jsonLd: [
      {
        '@context': 'https://schema.org',
        '@type': 'Dataset',
        name: `${entry.name} EPA & OSHA Enforcement Records`,
        description,
        url: canonicalUrl,
        isAccessibleForFree: true,
        spatialCoverage: { '@type': 'Place', name: `${entry.name}, United States` },
        license: 'https://creativecommons.org/licenses/by/4.0/',
        creator: { '@type': 'Organization', name: 'PenaltyIndex' },
      },
      toFaqJsonLd(faqs),
    ],
    bodyHtml: `
      <div class="page-header">
        <div>
          <h1 class="page-title">${escapeHtml(entry.name)} EPA &amp; OSHA Enforcement Directory</h1>
          <p class="page-subtitle">Free public snapshot of EPA ECHO facility penalties and OSHA workplace safety citations in ${escapeHtml(entry.name)} (${escapeHtml(entry.code)}).</p>
        </div>
        <a href="/?state=${escapeHtml(entry.code)}" class="btn btn-primary" style="text-decoration:none;">Filter ${escapeHtml(entry.code)} in App →</a>
      </div>
      <section class="kpi-strip">
        <div class="kpi-cell"><div class="kpi-label">Records Listed</div><div class="kpi-value">${all.length}</div><div class="kpi-sub">EPA &amp; OSHA combined</div></div>
        <div class="kpi-cell"><div class="kpi-label">EPA ECHO Sites</div><div class="kpi-value">${epaRecords.length}</div><div class="kpi-sub">${escapeHtml(fmtUsd(epaTotalUsd))} listed</div></div>
        <div class="kpi-cell"><div class="kpi-label">OSHA Citations</div><div class="kpi-value">${oshaRecords.length}</div><div class="kpi-sub">${escapeHtml(fmtUsd(oshaTotalUsd))} listed</div></div>
        <div class="kpi-cell"><div class="kpi-label">Combined Penalties</div><div class="kpi-value">${escapeHtml(fmtUsd(totalUsd))}</div><div class="kpi-sub">Avg. ${escapeHtml(fmtUsd(avgUsd))} per record</div></div>
      </section>
      <div class="form-two">
        <section class="panel panel-pad">
          <h2 class="panel-title" style="margin-bottom:8px;">${escapeHtml(entry.name)} Enforcement Breakdown</h2>
          <p class="docket-body">${escapeHtml(analysisText)}</p>
          ${totalUsd > 0 ? `<div class="split-meter">
            <div class="split-meter-track">
              <div class="split-meter-epa" style="width:${epaSharePct}%" title="EPA ${escapeHtml(fmtUsd(epaTotalUsd))}"></div>
              <div class="split-meter-osha" style="width:${oshaSharePct}%" title="OSHA ${escapeHtml(fmtUsd(oshaTotalUsd))}"></div>
            </div>
            <div class="split-meter-legend mono">
              <span>EPA ${epaSharePct}% (${escapeHtml(fmtUsd(epaTotalUsd))})</span>
              <span>OSHA ${oshaSharePct}% (${escapeHtml(fmtUsd(oshaTotalUsd))})</span>
            </div>
          </div>` : ''}
          <div style="margin-top:14px;">
            <div class="field-label" style="margin-bottom:8px;">Most Cited Standards in ${escapeHtml(entry.name)}</div>
            <div class="seo-chip-row">${topCodesHtml}</div>
          </div>
        </section>
        <section class="panel panel-pad">
          <h2 class="panel-title" style="margin-bottom:6px;">Top Cited Industries in ${escapeHtml(entry.name)}</h2>
          <p class="panel-desc" style="margin-bottom:14px;">Penalty distribution across leading sectors in ${escapeHtml(entry.code)}.</p>
          <div class="chart-grid">${indBarsHtml}</div>
        </section>
      </div>
      <section class="panel">
        <div class="panel-head"><h2 class="panel-title">${escapeHtml(entry.name)} Cited Companies &amp; Facilities (${all.length})</h2></div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Company / Facility</th><th>Agency &amp; Code</th><th>Location</th><th>Date</th><th class="right">Penalty</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </section>
      ${renderFaqSection(faqs)}
      <section class="panel panel-pad">
        <h2 class="panel-title" style="margin-bottom:10px;">Violation Code Guides</h2>
        <div class="seo-code-grid">${renderAllCodeGuidesGrid('')}</div>
      </section>
      <section class="panel panel-pad">
        <h2 class="panel-title" style="margin-bottom:10px;">All 50 US State Directories</h2>
        <div class="seo-state-grid">${renderAllStatesDirectoryGrid(slug)}</div>
      </section>`,
  });

  if (all.length > 0) {
    boundedCacheSet(seoHtmlCache, canonicalUrl, { ts: Date.now(), html }, MAX_HTML_CACHE);
  }
  res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
  res.type('html').send(html);
});

app.get('/code/:slug', async (req, res) => {
  const codeSlug = String(req.params.slug || '').toLowerCase();
  const guide = GUIDE_BY_SLUG.get(codeSlug);
  if (!guide) {
    const base = safeBaseUrl(req);
    const html404 = renderSeoShell({
      title: 'Violation Code Guide Not Found | PenaltyIndex',
      description: 'Browse OSHA 29 CFR standards and EPA environmental statute penalty guides.',
      canonicalUrl: `${base}/directory`,
      breadcrumbs: [{ label: 'Home', href: '/' }, { label: 'Directory', href: '/directory' }, { label: 'Code Not Found' }],
      bodyHtml: `<section class="panel panel-pad">
        <h1 class="page-title">Violation Code Guide Not Found</h1>
        <p class="page-subtitle" style="margin-top:8px;">No EPA or OSHA violation guide matched that code slug. Explore all indexed 29 CFR and EPA statute guides below.</p>
        <div class="source-controls" style="margin-top:16px;">
          <a href="/directory#code-guides" class="btn btn-primary" style="text-decoration:none;">Browse Violation Code Guides →</a>
          <a href="/osha-top-10-2027" class="btn btn-secondary" style="text-decoration:none;">2027 OSHA Top Standards</a>
        </div>
      </section>`,
    });
    return res.status(404).type('html').send(html404);
  }

  const base = safeBaseUrl(req);
  const canonicalUrl = `${base}/code/${slugify(guide.code)}`;
  const cachedPage = seoHtmlCache.get(canonicalUrl);
  if (cachedPage && Date.now() - cachedPage.ts < SEO_CACHE_TTL_MS) {
    res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
    return res.type('html').send(cachedPage.html);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 14000);
  let matching = [];
  try {
    if (guide.agency === 'OSHA') {
      const [sm, rp, news] = await Promise.allSettled([
        fetchHfOshaLayer('smallMid', controller.signal),
        fetchHfOshaLayer('repeat', controller.signal),
        fetchOshaNewsCached(controller.signal),
      ]);
      const codeNum = guide.code.replace(/^29\s*CFR\s*/i, '');
      const pool = [
        ...(news.status === 'fulfilled' ? news.value.records || [] : []),
        ...(rp.status === 'fulfilled' ? rp.value : []),
        ...(sm.status === 'fulfilled' ? sm.value : []),
      ];
      matching = pool
        .filter((r) => JSON.stringify(r.violations).includes(codeNum))
        .slice(0, 20);
    } else {
      matching = await fetchEpaFacilitiesByCode(guide.code, 20, controller.signal);
    }
  } catch (_e) {
    // Graceful empty list
  } finally {
    clearTimeout(timeout);
  }

  const stateCounts = new Map();
  let matchingTotalUsd = 0;
  matching.forEach((c) => {
    const v = c.violations[0] || {};
    matchingTotalUsd += Number(v.penaltyUsd || 0);
    const stName = ALLOWED_STATES.get(c.state);
    if (stName && STATE_BY_SLUG.has(slugify(stName))) {
      const key = slugify(stName);
      const prev = stateCounts.get(key) || { slug: key, name: stName, code: c.state, count: 0 };
      prev.count += 1;
      stateCounts.set(key, prev);
    }
  });
  const topStates = Array.from(stateCounts.values()).sort((a, b) => b.count - a.count).slice(0, 10);
  const faqs = buildCodeFaqItems(guide, matching.length, topStates);

  const title = buildSeoTitle(
    `${guide.code} Fines & 2027 Cited Sites | PenaltyIndex`,
    `${guide.code} Fines & Guide | PenaltyIndex`
  );
  const cleanShortTitle = String(guide.shortTitle || '').replace(/\s*\([^)]*\)/g, '').trim();
  const description = buildSeoDescription(
    `2027 Fines: ${guide.typicalFineRange}. View ${matching.length} cited employers, inspection triggers & abatement rules for ${guide.code} (${cleanShortTitle}).`,
    `Fines: ${guide.typicalFineRange}. View ${matching.length} cited employers & triggers for ${guide.code}.`
  );
  const triggersHtml = (guide.commonTriggers || [])
    .map((t, i) => `<li>
      <div class="driver-top">
        <span class="driver-kicker">0${i + 1} · INSPECTION TRIGGER</span>
        <span class="driver-metric">${escapeHtml(guide.agency)}</span>
      </div>
      <div class="driver-title">${escapeHtml(t)}</div>
    </li>`)
    .join('');
  const matchRows = matching.length > 0
    ? matching.map((c) => {
        const v = c.violations[0] || {};
        const pen = Number(v.penaltyUsd || 0);
        const stName = ALLOWED_STATES.get(c.state);
        const stSlug = stName ? slugify(stName) : '';
        const locHtml = stSlug && STATE_BY_SLUG.has(stSlug)
          ? `<a href="/state/${escapeHtml(stSlug)}">${escapeHtml([c.city, c.state].filter(Boolean).join(', '))}</a>`
          : escapeHtml([c.city, c.state].filter(Boolean).join(', '));
        return `<tr>
          <td>${renderCompanyCell(c)}</td>
          <td>${locHtml}</td>
          <td class="mono">${escapeHtml(v.issuedDate || 'N/A')}</td>
          <td class="right ${pen >= 100000 ? 'penalty-val penalty-major' : 'penalty-val'}">${escapeHtml(fmtUsd(pen))}</td>
        </tr>`;
      }).join('')
    : `<tr><td colspan="4" class="docket-note" style="text-align:center;padding:24px;">No recent matching employers returned right now. Launch the live app to query by state.</td></tr>`;

  const maxCodeStateCnt = Math.max(1, ...topStates.map((s) => s.count));
  const topStatesChartHtml = topStates.length > 0
    ? topStates.slice(0, 6).map((st) => {
        const pct = Math.max(8, Math.round((st.count / maxCodeStateCnt) * 100));
        return `<div class="bar-row">
          <a href="/state/${escapeHtml(st.slug)}" class="bar-label">${escapeHtml(st.name)}</a>
          <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
          <span class="bar-val">${st.count} site${st.count === 1 ? '' : 's'}</span>
        </div>`;
      }).join('')
    : '<span class="docket-note">Open any state directory below for regional enforcement history.</span>';

  const html = renderSeoShell({
    title,
    description,
    canonicalUrl,
    breadcrumbs: [
      { label: 'Home', href: '/' },
      { label: 'Directory', href: '/directory' },
      { label: 'Code Guides', href: '/directory#code-guides' },
      { label: guide.code },
    ],
    jsonLd: [
      {
        '@context': 'https://schema.org',
        '@type': 'WebPage',
        name: title,
        description,
        url: canonicalUrl,
        isAccessibleForFree: true,
      },
      toFaqJsonLd(faqs),
    ],
    bodyHtml: `
      <div class="page-header">
        <div>
          <div class="stamp-row"><span class="stamp ${guide.agency === 'OSHA' ? 'stamp-osha' : 'stamp-epa'}">${escapeHtml(guide.agency)}</span><span class="stamp stamp-layer">${escapeHtml(guide.code)}</span></div>
          <h1 class="page-title" style="margin-top:8px;">${escapeHtml(guide.title)}</h1>
          <p class="page-subtitle">${escapeHtml(guide.plainEnglishExplanation)}</p>
        </div>
        <a href="/" class="btn btn-primary" style="text-decoration:none;">Browse All Violations →</a>
      </div>
      <section class="kpi-strip">
        <div class="kpi-cell"><div class="kpi-label">Typical Fine Range</div><div class="kpi-value" style="font-size:18px;">${escapeHtml(guide.typicalFineRange)}</div></div>
        <div class="kpi-cell"><div class="kpi-label">Abatement Window</div><div class="kpi-value" style="font-size:18px;">${escapeHtml(guide.typicalAbatementWindow)}</div></div>
        <div class="kpi-cell"><div class="kpi-label">Listed Employers</div><div class="kpi-value" style="font-size:20px;">${matching.length}</div><div class="kpi-sub">Recent ${escapeHtml(guide.agency)} records</div></div>
        <div class="kpi-cell"><div class="kpi-label">Listed Fines Total</div><div class="kpi-value" style="font-size:20px;">${escapeHtml(fmtUsd(matchingTotalUsd))}</div><div class="kpi-sub">Across cited sample</div></div>
      </section>
      <div class="form-two">
        <section class="panel panel-pad">
          <h2 class="panel-title">Common Inspection Triggers</h2>
          <p class="panel-desc">Primary violations observed by ${escapeHtml(guide.agency)} compliance inspectors.</p>
          <ul class="driver-list">${triggersHtml}</ul>
        </section>
        <section class="panel panel-pad">
          <h2 class="panel-title" style="margin-bottom:6px;">Top Cited States &amp; Affected Sectors</h2>
          <p class="panel-desc" style="margin-bottom:12px;">Most frequently cited jurisdictions for ${escapeHtml(guide.code)}.</p>
          <div class="chart-grid">${topStatesChartHtml}</div>
          <div class="kv-list" style="margin-top:16px;">
            <div class="kv-row"><span class="kv-label">Affected Industries</span><span class="kv-val">${escapeHtml((guide.topIndustries || []).join(', '))}</span></div>
            <div class="kv-row"><span class="kv-label">Remediation Focus</span><span class="kv-val">${escapeHtml((guide.primaryBuyers || []).join(', '))}</span></div>
          </div>
        </section>
      </div>
      <section class="panel">
        <div class="panel-head"><h2 class="panel-title">Recent Cited Employers (${matching.length} shown)</h2></div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Employer / Facility</th><th>Location</th><th>Date</th><th class="right">Penalty</th></tr></thead>
            <tbody>${matchRows}</tbody>
          </table>
        </div>
      </section>
      ${renderFaqSection(faqs)}
      <section class="panel panel-pad">
        <h2 class="panel-title" style="margin-bottom:10px;">All EPA &amp; OSHA Violation Code Guides</h2>
        <div class="seo-code-grid">${renderAllCodeGuidesGrid(codeSlug)}</div>
      </section>`,
  });

  if (matching.length > 0) {
    boundedCacheSet(seoHtmlCache, canonicalUrl, { ts: Date.now(), html }, MAX_HTML_CACHE);
  }
  res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
  res.type('html').send(html);
});

app.get('/company/:slug', async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase();
  const base = safeBaseUrl(req);
  const canonicalUrl = `${base}/company/${slugify(slug)}`;

  const cachedPage = seoHtmlCache.get(canonicalUrl);
  if (cachedPage && Date.now() - cachedPage.ts < SEO_CACHE_TTL_MS) {
    res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
    return res.type('html').send(cachedPage.html);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 14000);
  let company = null;
  let dfr = null;
  try {
    company = await findCompanyBySlug(slug, controller.signal);
    if (company && company.registryId) {
      dfr = await fetchEpaDfrDetails(company.registryId, controller.signal);
    }
  } catch (_e) {
    // Graceful render even if live EPA DFR enrichment times out
  } finally {
    clearTimeout(timeout);
  }

  if (!company) {
    const html404 = renderSeoShell({
      title: 'Company Enforcement Record Not Found | PenaltyIndex',
      description: 'Search the free 2027 US EPA ECHO and OSHA enforcement directory across all 50 states to locate active company fine records.',
      canonicalUrl,
      breadcrumbs: [
        { label: 'Home', href: '/' },
        { label: 'Directory', href: '/directory' },
        { label: 'Record Not Found' },
      ],
      bodyHtml: `<section class="panel panel-pad">
        <h1 class="page-title">Enforcement Record Not Found</h1>
        <p class="page-subtitle" style="margin-top:8px;">This facility or inspection slug is not in the current snapshot cache. Search all 50 states directly in the directory.</p>
        <div class="source-controls" style="margin-top:16px;">
          <a href="/directory" class="btn btn-primary" style="text-decoration:none;">Browse All 50 States &amp; Codes</a>
          <a href="/top-fines-2027" class="btn btn-secondary" style="text-decoration:none;">View 2027 Top Fines</a>
        </div>
      </section>`,
    });
    return res.status(404).type('html').send(html404);
  }

  const gov = company.govDetails || {};
  const totalPen = company.violations.reduce((s, v) => s + (v.penaltyUsd || 0), 0);
  const topV = [...company.violations].sort((a, b) => (b.penaltyUsd || 0) - (a.penaltyUsd || 0))[0] || {};
  const isEpa = gov.agency === 'EPA' || Boolean(company.registryId);
  const agencyLabel = isEpa ? 'EPA ECHO' : 'OSHA';
  const stSlug = STATE_BY_SLUG.has(slugify(company.stateName || '')) ? slugify(company.stateName) : '';
  const locText = [company.city, company.state].filter(Boolean).join(', ') || company.stateName;
  const officialUrl = company.website && /^https?:\/\//i.test(company.website) ? company.website : '';

  const kvRow = (label, val, mono = false) =>
    `<div class="kv-row"><span class="kv-label">${escapeHtml(label)}</span><span class="kv-val${mono ? ' mono' : ''}">${escapeHtml(String(val ?? 'N/A'))}</span></div>`;

  let govLedgerHtml = '';
  let epaExtraTablesHtml = '';
  let oshaStandardsHtml = '';

  if (isEpa) {
    const flags = [];
    if (gov.programFlags?.air) flags.push('CAA (Air)');
    if (gov.programFlags?.water) flags.push('CWA / NPDES (Water)');
    if (gov.programFlags?.waste) flags.push('RCRA (Hazardous Waste)');
    if (gov.programFlags?.tri) flags.push('TRI (Toxic Release)');

    govLedgerHtml = `
      <div class="form-two">
        <div class="kv-list">
          ${kvRow('FRS Registry ID', gov.registryId || company.registryId, true)}
          ${kvRow('Source Database', gov.sourceSystem || 'EPA ECHO (FRS / ICIS)')}
          ${dfr?.county || dfr?.epaRegion ? kvRow('County / EPA Region', [dfr.county, dfr.epaRegion ? `Region ${dfr.epaRegion}` : ''].filter(Boolean).join(' · ')) : ''}
          ${kvRow('Compliance Status', gov.complianceStatus || 'Active Registry')}
          ${kvRow('Significant Non-Compliance', gov.significantNonCompliance ? 'Yes (SNC / HPV)' : 'No')}
          ${kvRow('Quarters in NC (3-Yr)', `${gov.qtrsWithNC ?? 0} quarter(s)`, true)}
          ${kvRow('Last Inspection Date', gov.lastInspectionDate || 'N/A', true)}
        </div>
        <div class="kv-list">
          ${kvRow('5-Year Total Penalties', fmtUsd(gov.totalPenaltiesUsd ?? totalPen), true)}
          ${kvRow('Penalty Count (5-Yr)', String(gov.penaltyCount ?? company.violations.length), true)}
          ${kvRow('Last Penalty Amt / Date', gov.lastPenaltyUsd > 0 ? `${fmtUsd(gov.lastPenaltyUsd)} (${gov.lastPenaltyDate || 'N/A'})` : (gov.lastPenaltyDate || 'N/A'), true)}
          ${kvRow('Formal Actions (5-Yr)', `${gov.formalActionCount ?? 0} (Last: ${gov.lastFormalActionDate || 'N/A'})`, true)}
          ${kvRow('CAA / CWA / RCRA Split', `CAA ${fmtUsd(gov.mediaPenalties?.caa)} · CWA ${fmtUsd(gov.mediaPenalties?.cwa)} · RCRA ${fmtUsd(gov.mediaPenalties?.rcra)}`, true)}
          ${kvRow('Active EPA Programs', flags.length > 0 ? flags.join(', ') : 'General FRS')}
          ${kvRow('All NAICS Descriptions', (gov.naicsDescriptions && gov.naicsDescriptions.length > 0) ? gov.naicsDescriptions.join(' | ') : company.industry)}
        </div>
      </div>`;

    if (dfr) {
      const formalRows = (dfr.formalActions || []).map((a) => `<tr>
        <td><div class="cell-title">${escapeHtml(a.caseName)}</div><div class="cell-sub mono">${escapeHtml(a.caseId)}${a.lawSection ? ` · Sec. ${escapeHtml(a.lawSection)}` : ''}</div></td>
        <td><span class="stamp stamp-epa">${escapeHtml(a.statute || 'EPA')}</span> <span class="docket-note">${escapeHtml(a.leadAgency || '')}</span></td>
        <td class="mono">${escapeHtml(a.issueDate || 'N/A')}</td>
        <td class="right mono">${escapeHtml(fmtUsd(a.federalPenaltyUsd + a.stateLocalPenaltyUsd))}</td>
        <td class="right mono">${escapeHtml(fmtUsd(a.compActionCostUsd + a.sepCostUsd))}</td>
      </tr>`).join('');

      const permitRows = (dfr.permits || []).map((p) => `<tr>
        <td class="mono">${escapeHtml(p.sourceId)}</td>
        <td>${escapeHtml(p.statute || p.epaSystem)}</td>
        <td>${escapeHtml(p.epaSystem)}</td>
        <td>${escapeHtml(p.facilityStatus || 'Active')}</td>
      </tr>`).join('');

      const noticeRows = (dfr.notices || []).map((n) => `<tr>
        <td class="mono">${escapeHtml(n.noticeDate || 'N/A')}</td>
        <td><span class="stamp stamp-epa">${escapeHtml(n.statute || 'EPA')}</span></td>
        <td>${escapeHtml(n.actionType)}</td>
        <td>${escapeHtml(n.leadAgency)} <span class="mono docket-note">${escapeHtml(n.enfIdentifier)}</span></td>
      </tr>`).join('');

      const triBadges = (dfr.triReleases?.chemicals || [])
        .map((ch) => `<span class="seo-chip">${escapeHtml(ch.name)}: <strong class="mono" style="margin-left:4px;">${escapeHtml(ch.latestPounds)} lbs</strong></span>`)
        .join('');

      epaExtraTablesHtml = `
        ${formalRows ? `<section class="panel">
          <div class="panel-head"><h2 class="panel-title">Official EPA Formal Enforcement Cases &amp; Settlements (${dfr.formalActions.length})</h2></div>
          <div class="table-wrap"><table>
            <thead><tr><th>Case Name &amp; ID</th><th>Statute / Lead</th><th>Date</th><th class="right">Penalty USD</th><th class="right">Compliance / SEP</th></tr></thead>
            <tbody>${formalRows}</tbody>
          </table></div>
        </section>` : ''}
        <div class="form-two">
          ${permitRows ? `<section class="panel">
            <div class="panel-head"><h2 class="panel-title">Active EPA Permits &amp; System IDs (${dfr.permits.length})</h2></div>
            <div class="table-wrap"><table>
              <thead><tr><th>Source ID</th><th>Statute</th><th>System</th><th>Status</th></tr></thead>
              <tbody>${permitRows}</tbody>
            </table></div>
          </section>` : ''}
          ${noticeRows ? `<section class="panel">
            <div class="panel-head"><h2 class="panel-title">Official Notices of Violation (${dfr.notices.length})</h2></div>
            <div class="table-wrap"><table>
              <thead><tr><th>Date</th><th>Program</th><th>Action</th><th>Agency / ID</th></tr></thead>
              <tbody>${noticeRows}</tbody>
            </table></div>
          </section>` : ''}
        </div>
        ${triBadges ? `<section class="panel panel-pad">
          <h2 class="panel-title" style="margin-bottom:6px;">EPA Toxics Release Inventory (TRI) Reported Chemicals${dfr.triReleases.latestYear ? ` (${escapeHtml(dfr.triReleases.latestYear)})` : ''}</h2>
          <p class="panel-desc" style="margin-bottom:12px;">Latest annual toxic chemical release totals filed under EPCRA Section 313 in EPA DFR.</p>
          <div class="seo-chip-row">${triBadges}</div>
        </section>` : ''}`;
    }
  } else if (gov.inspectionNumber) {
    const bd = gov.breakdown || {};
    govLedgerHtml = `
      <div class="form-two">
        <div class="kv-list">
          ${kvRow('OSHA Inspection #', gov.inspectionNumber, true)}
          ${kvRow('Establishment', gov.establishment || company.name)}
          ${kvRow('Location', locText)}
          ${kvRow('Ownership Type', gov.ownership || 'Private')}
          ${kvRow('Employees at Site', gov.employeesAtSite > 0 ? gov.employeesAtSite.toLocaleString('en-US') : 'Not listed', true)}
          ${kvRow('NAICS & Industry', `${gov.naicsCode || company.naics} · ${gov.naicsIndustry || company.industry}`)}
        </div>
        <div class="kv-list">
          ${kvRow('Inspection Type / Scope / Focus', `${gov.inspectionType} · ${gov.inspectionScope} · ${gov.inspectionFocus}`)}
          ${kvRow('Opened / Closed Date', `${gov.openedDate || 'N/A'} → ${gov.closedDate || 'Open'}`, true)}
          ${kvRow('Latest Citation Issued', gov.latestCitationDate || topV.issuedDate || 'N/A', true)}
          ${kvRow('Initial Proposed Penalty', fmtUsd(gov.initialPenaltyUsd), true)}
          ${kvRow('Current Penalty', fmtUsd(gov.currentPenaltyUsd), true)}
          ${kvRow('Violations Breakdown', `${gov.totalViolations || 0} total (${bd.willful || 0} Willful · ${bd.repeat || 0} Repeat · ${bd.serious || 0} Serious · ${bd.other || 0} Other)`, true)}
        </div>
      </div>`;

    const citedList = Array.isArray(gov.standardsCited) ? gov.standardsCited : [];
    if (citedList.length > 0) {
      oshaStandardsHtml = `
        <div style="margin-top:14px;">
          <div class="field-label" style="margin-bottom:8px;">All Cited 29 CFR Standards (${citedList.length})</div>
          <div class="seo-chip-row">
            ${citedList.map((std) => {
              const guideMatch = SHARED_GUIDES.find((g) => std.startsWith(g.code));
              return guideMatch
                ? `<a href="/code/${escapeHtml(slugify(guideMatch.code))}" class="seo-chip mono">${escapeHtml(std)} (${escapeHtml(guideMatch.shortTitle)}) →</a>`
                : `<span class="seo-chip mono">${escapeHtml(std)}</span>`;
            }).join('')}
          </div>
        </div>`;
    }
  } else {
    govLedgerHtml = `
      <div class="kv-list">
        ${kvRow('Source Feed', gov.sourceSystem || 'OSHA Official Enforcement Release')}
        ${kvRow('Release Date', gov.releaseDate || topV.issuedDate || 'N/A', true)}
        ${kvRow('Location', locText)}
        ${kvRow('Severity Classification', gov.severityClassified || topV.severity || 'Serious')}
        ${kvRow('Proposed Penalty', totalPen > 0 ? fmtUsd(totalPen) : 'See Official Release', true)}
      </div>
      ${Array.isArray(gov.officialExcerpts) && gov.officialExcerpts.length > 0 ? `<div style="margin-top:14px;">
        <div class="field-label" style="margin-bottom:8px;">Official OSHA Release Excerpts</div>
        ${gov.officialExcerpts.map((p) => `<p class="docket-body" style="margin-bottom:8px;">${escapeHtml(p)}</p>`).join('')}
      </div>` : ''}`;
  }

  const citationCardsHtml = company.violations.map((v) => {
    const gMatch = SHARED_GUIDES.find((g) => g.code === v.code || (v.code && v.code.startsWith(g.code)));
    return `<article class="violation-item">
      <div style="display:flex;justify-content:space-between;gap:14px;flex-wrap:wrap;">
        <div>
          <div class="stamp-row">
            <span class="stamp ${v.agency === 'OSHA' ? 'stamp-osha' : 'stamp-epa'}">${escapeHtml(v.agency)}</span>
            <span class="mono docket-note">${escapeHtml(v.code)} · ${escapeHtml(v.caseNumber)}</span>
          </div>
          <h3 style="margin-top:6px;font-size:16px;">${escapeHtml(v.statuteTitle)}</h3>
        </div>
        <div style="text-align:right;">
          <div class="penalty-val${v.penaltyUsd >= 100000 ? ' penalty-major' : ''}" style="font-size:18px;">${v.penaltyUsd > 0 ? escapeHtml(fmtUsd(v.penaltyUsd)) : 'See Release'}</div>
          <div class="docket-note" style="margin-top:4px;">${escapeHtml(v.severity)} · ${escapeHtml(v.status)}</div>
        </div>
      </div>
      <p class="docket-body" style="margin-top:10px;">${escapeHtml(v.plainEnglishSummary)}</p>
      <div class="docket-action-box">
        <div><strong>Compliance context:</strong> ${escapeHtml(v.requiredAction)}</div>
        <div class="docket-action-meta">
          <span class="mono">Issued ${escapeHtml(v.issuedDate || 'N/A')}</span>
          ${gMatch ? `<a href="/code/${escapeHtml(slugify(gMatch.code))}">Read ${escapeHtml(gMatch.code)} Penalty Guide →</a>` : ''}
        </div>
      </div>
    </article>`;
  }).join('');

  const faqs = [
    {
      q: `What EPA or OSHA fines are recorded for ${company.name}?`,
      a: `Public government records list ${totalPen > 0 ? fmtUsd(totalPen) : 'an active enforcement notice'} for ${company.name} in ${locText} under ${agencyLabel} (${topV.code || 'federal enforcement'}).`,
    },
    {
      q: `What is the official government ID for ${company.name}'s case?`,
      a: isEpa
        ? `This facility is indexed under US EPA FRS Registry ID ${company.registryId} with ${gov.formalActionCount ?? 0} formal enforcement action(s) and last inspection on ${gov.lastInspectionDate || 'N/A'}.`
        : gov.inspectionNumber
          ? `This site is indexed under US DOL OSHA Inspection #${gov.inspectionNumber}, opened ${gov.openedDate || 'N/A'}, covering ${gov.totalViolations || 0} cited violation(s).`
          : `This enforcement action was published directly on osha.gov on ${topV.issuedDate || 'N/A'}.`,
    },
    {
      q: `How do I verify ${company.name}'s current abatement or settlement status?`,
      a: `Inspect the official federal docket link on this page (${officialUrl ? new URL(officialUrl).hostname : 'epa.gov / osha.gov'}) for live contest, settlement, or abatement closure updates.`,
    },
  ];

  const shortCoName = clampWordBoundary(company.name, 26);
  const title = buildSeoTitle(
    `${shortCoName} (${company.state}) ${isEpa ? 'EPA' : 'OSHA'} Fines 2027 | PenaltyIndex`,
    `${shortCoName} ${isEpa ? 'EPA' : 'OSHA'} Record | PenaltyIndex`
  );
  const description = buildSeoDescription(
    `Official 2027 ${agencyLabel} record for ${company.name} in ${locText}: ${totalPen > 0 ? fmtUsd(totalPen) : 'active case'}, ${topV.code || ''}. Inspect gov IDs, citations & dockets free.`,
    `${company.name} (${locText}) ${agencyLabel} fine record: ${totalPen > 0 ? fmtUsd(totalPen) : 'active docket'}.`
  );

  const crumbs = [
    { label: 'Home', href: '/' },
    { label: 'Directory', href: '/directory' },
  ];
  if (stSlug) crumbs.push({ label: `${company.stateName} (${company.state})`, href: `/state/${stSlug}` });
  crumbs.push({ label: company.name });

  const html = renderSeoShell({
    title,
    description,
    canonicalUrl,
    breadcrumbs: crumbs,
    jsonLd: [
      {
        '@context': 'https://schema.org',
        '@type': 'Organization',
        name: company.name,
        address: {
          '@type': 'PostalAddress',
          addressLocality: company.city || undefined,
          addressRegion: company.state,
          addressCountry: 'US',
        },
        identifier: company.registryId || gov.inspectionNumber || company.id,
      },
      {
        '@context': 'https://schema.org',
        '@type': 'WebPage',
        name: title,
        description,
        url: canonicalUrl,
        isAccessibleForFree: true,
      },
      toFaqJsonLd(faqs),
    ],
    bodyHtml: `
      <section class="panel panel-pad">
        <div class="profile-top">
          <div style="flex:1;min-width:0;">
            <div class="stamp-row" style="margin-bottom:8px;">
              <span class="stamp ${isEpa ? 'stamp-epa' : 'stamp-osha'}">${escapeHtml(agencyLabel)}</span>
              ${company.oshaLayer ? `<span class="stamp stamp-layer">${escapeHtml(company.oshaLayer)}</span>` : ''}
              ${topV.severity ? `<span class="stamp stamp-serious">${escapeHtml(topV.severity)}</span>` : ''}
            </div>
            <h1 class="page-title">${escapeHtml(company.name)} — ${escapeHtml(locText)} ${escapeHtml(agencyLabel)} Record</h1>
          </div>
          <div class="profile-side">
            <div>
              <div class="kpi-label">Listed Penalty Total</div>
              <div class="kpi-value${totalPen >= 100000 ? ' penalty-major' : ''}" style="font-size:28px;">${totalPen > 0 ? escapeHtml(fmtUsd(totalPen)) : 'See Release'}</div>
              <div class="kpi-sub">${escapeHtml(company.dataFreshness || agencyLabel)}</div>
            </div>
            ${officialUrl ? `<a href="${escapeHtml(officialUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary" style="text-decoration:none;">Verify on ${isEpa ? 'EPA ECHO' : 'OSHA.gov'} ↗</a>` : ''}
            ${stSlug ? `<a href="/?state=${escapeHtml(company.state)}" class="btn btn-secondary" style="text-decoration:none;">Filter ${escapeHtml(company.state)} in Live App →</a>` : ''}
          </div>
        </div>
      </section>
      <section class="kpi-strip">
        <div class="kpi-cell"><div class="kpi-label">Government ID</div><div class="kpi-value mono" style="font-size:18px;">${escapeHtml(company.registryId || gov.inspectionNumber || topV.caseNumber || company.id)}</div><div class="kpi-sub">${isEpa ? 'EPA FRS Registry' : 'OSHA Inspection / Release'}</div></div>
        <div class="kpi-cell"><div class="kpi-label">Status</div><div class="kpi-value" style="font-size:18px;">${escapeHtml(gov.complianceStatus || topV.status || 'Active')}</div><div class="kpi-sub">${escapeHtml(topV.severity || 'Reported')}</div></div>
        <div class="kpi-cell"><div class="kpi-label">Primary Code</div><div class="kpi-value mono" style="font-size:18px;">${escapeHtml(topV.code || 'Federal')}</div><div class="kpi-sub">NAICS ${escapeHtml(company.naics || 'N/A')}</div></div>
        <div class="kpi-cell"><div class="kpi-label">Latest Filing</div><div class="kpi-value mono" style="font-size:18px;">${escapeHtml(topV.issuedDate || 'N/A')}</div><div class="kpi-sub">${escapeHtml(locText)}</div></div>
      </section>
      <section class="panel panel-pad">
        <h2 class="panel-title" style="margin-bottom:12px;">Official Government Database Record</h2>
        ${govLedgerHtml}
        ${oshaStandardsHtml}
      </section>
      ${epaExtraTablesHtml}
      <section class="panel">
        <div class="panel-head"><h2 class="panel-title">Citation Breakdown &amp; Reference Guides (${company.violations.length})</h2></div>
        ${citationCardsHtml}
      </section>
      ${renderFaqSection(faqs)}
      <section class="panel panel-pad">
        <h2 class="panel-title" style="margin-bottom:10px;">Related 2027 Enforcement Hubs</h2>
        <div class="seo-chip-row">
          ${stSlug ? `<a href="/state/${escapeHtml(stSlug)}" class="seo-chip">All ${escapeHtml(company.stateName)} Fines →</a>` : ''}
          <a href="/top-fines-2027" class="seo-chip">2027 Largest Fines Nationwide →</a>
          <a href="/osha-top-10-2027" class="seo-chip">2027 OSHA Top Cited Standards →</a>
          <a href="/directory" class="seo-chip">All 50 States &amp; Codes →</a>
        </div>
      </section>`,
  });

  boundedCacheSet(seoHtmlCache, canonicalUrl, { ts: Date.now(), html }, MAX_HTML_CACHE);
  res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
  res.type('html').send(html);
});

app.get('/top-fines-2027', async (req, res) => {
  const base = safeBaseUrl(req);
  const canonicalUrl = `${base}/top-fines-2027`;
  const cachedPage = seoHtmlCache.get(canonicalUrl);
  if (cachedPage && Date.now() - cachedPage.ts < SEO_CACHE_TTL_MS) {
    res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
    return res.type('html').send(cachedPage.html);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 14000);
  let ranked = [];
  try {
    const [epaNat, newsRes, repeatRes] = await Promise.allSettled([
      fetchEpaNationalSample(controller.signal),
      fetchOshaNewsCached(controller.signal),
      fetchHfOshaLayer('repeat', controller.signal),
    ]);
    const epaMapped = epaNat.status === 'fulfilled'
      ? epaNat.value
          .map((f) => mapEpaFacilityToProfile(f, String(f.FacState || 'US').toUpperCase()))
          .filter((c) => ALLOWED_STATES.has(c.state) && c.violations.reduce((s, v) => s + (v.penaltyUsd || 0), 0) > 0)
      : [];
    const news = newsRes.status === 'fulfilled' ? (newsRes.value.records || []) : [];
    const repeat = repeatRes.status === 'fulfilled' ? repeatRes.value : [];
    const seen = new Set();
    ranked = [...epaMapped, ...news, ...repeat]
      .filter((c) => {
        if (!c.slug || seen.has(c.slug)) return false;
        seen.add(c.slug);
        return c.violations.reduce((s, v) => s + (v.penaltyUsd || 0), 0) > 0;
      })
      .sort((a, b) =>
        b.violations.reduce((s, v) => s + (v.penaltyUsd || 0), 0) -
        a.violations.reduce((s, v) => s + (v.penaltyUsd || 0), 0)
      )
      .slice(0, 40);
  } catch (_e) {
    // Graceful render
  } finally {
    clearTimeout(timeout);
  }

  const totalUsd = ranked.reduce((s, c) => s + c.violations.reduce((a, v) => a + (v.penaltyUsd || 0), 0), 0);
  const epaOnly = ranked.filter((c) => Boolean(c.registryId));
  const oshaOnly = ranked.filter((c) => !c.registryId);
  const maxFine = Math.max(1, ...ranked.slice(0, 10).map((c) => c.violations.reduce((a, v) => a + (v.penaltyUsd || 0), 0)));

  const topBarsHtml = ranked.slice(0, 10).map((c) => {
    const pen = c.violations.reduce((a, v) => a + (v.penaltyUsd || 0), 0);
    const pct = Math.max(6, Math.round((pen / maxFine) * 100));
    return `<div class="bar-row">
      <a href="/company/${escapeHtml(c.slug)}" class="bar-label" title="${escapeHtml(c.name)}">${escapeHtml(c.name)}</a>
      <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
      <span class="bar-val">${escapeHtml(fmtUsd(pen))}</span>
    </div>`;
  }).join('');

  const rowsHtml = ranked.map((c, idx) => {
    const v = c.violations[0] || {};
    const pen = c.violations.reduce((a, x) => a + (x.penaltyUsd || 0), 0);
    const ag = String(v.agency || 'EPA').toUpperCase();
    const stSlug = STATE_BY_SLUG.has(slugify(c.stateName || '')) ? slugify(c.stateName) : '';
    const locHtml = stSlug
      ? `<a href="/state/${escapeHtml(stSlug)}">${escapeHtml([c.city, c.state].filter(Boolean).join(', '))}</a>`
      : escapeHtml([c.city, c.state].filter(Boolean).join(', '));
    return `<tr>
      <td class="mono">#${idx + 1}</td>
      <td>${renderCompanyCell(c)}</td>
      <td><span class="stamp ${ag === 'OSHA' ? 'stamp-osha' : 'stamp-epa'}">${escapeHtml(ag)}</span> <span class="mono" style="margin-left:6px;font-size:12px;">${escapeHtml(v.code || '')}</span></td>
      <td>${locHtml}</td>
      <td class="mono">${escapeHtml(v.issuedDate || 'N/A')}</td>
      <td class="right ${pen >= 100000 ? 'penalty-val penalty-major' : 'penalty-val'}">${escapeHtml(fmtUsd(pen))}</td>
    </tr>`;
  }).join('');

  const faqs = [
    {
      q: 'What are the largest EPA and OSHA penalties tracked in 2027?',
      a: `This 2027 leaderboard currently ranks the ${ranked.length} highest public enforcement penalties across EPA ECHO 5-year facility records, live osha.gov releases, and repeat OSHA inspections, totaling ${fmtUsd(totalUsd)}.`,
    },
    {
      q: 'What is the difference between EPA 5-year penalties and OSHA proposed fines?',
      a: 'EPA ECHO tracks 5-year cumulative federal and state civil penalties by facility (CAA, CWA, RCRA), whereas OSHA releases report initial or current citation penalties tied to a specific workplace inspection number.',
    },
    {
      q: 'Can I inspect the full government docket for each ranked company?',
      a: 'Yes. Click any company name in the table to open its full PenaltyIndex docket page with FRS Registry IDs, EPA formal settlements, OSHA severity counts, and direct links to epa.gov or osha.gov.',
    },
  ];

  const html = renderSeoShell({
    title: '2027 Largest EPA & OSHA Fines Nationwide | PenaltyIndex',
    description: 'Track the largest US EPA environmental penalties and OSHA workplace fines in 2027. Inspect exact federal dockets, CFR codes, states & free CSV data.',
    canonicalUrl,
    breadcrumbs: [
      { label: 'Home', href: '/' },
      { label: 'Directory', href: '/directory' },
      { label: '2027 Top Fines' },
    ],
    jsonLd: [
      {
        '@context': 'https://schema.org',
        '@type': 'Dataset',
        name: '2027 Largest US EPA & OSHA Fines',
        url: canonicalUrl,
        isAccessibleForFree: true,
        license: 'https://creativecommons.org/licenses/by/4.0/',
      },
      toFaqJsonLd(faqs),
    ],
    bodyHtml: `
      <div class="page-header">
        <div>
          <h1 class="page-title">2027 Largest EPA &amp; OSHA Fines Nationwide</h1>
          <p class="page-subtitle">Real federal enforcement rankings combining US EPA ECHO major facility fines, live osha.gov enforcement releases, and severe repeat OSHA inspections.</p>
        </div>
        <a href="/?minPenalty=100000" class="btn btn-primary" style="text-decoration:none;">Filter $100k+ in Live App →</a>
      </div>
      <section class="kpi-strip">
        <div class="kpi-cell"><div class="kpi-label">Top Ranked Entities</div><div class="kpi-value">${ranked.length}</div><div class="kpi-sub">EPA + OSHA combined</div></div>
        <div class="kpi-cell"><div class="kpi-label">Combined Penalties</div><div class="kpi-value">${escapeHtml(fmtUsd(totalUsd))}</div><div class="kpi-sub">Across top ${ranked.length} records</div></div>
        <div class="kpi-cell"><div class="kpi-label">EPA / OSHA Split</div><div class="kpi-value">${epaOnly.length} / ${oshaOnly.length}</div><div class="kpi-sub">Facilities vs. inspections</div></div>
        <div class="kpi-cell"><div class="kpi-label">Last Synced</div><div class="kpi-value mono" style="font-size:20px;">${escapeHtml(lastRealDataDate)}</div><div class="kpi-sub">Verified public data</div></div>
      </section>
      <section class="panel panel-pad">
        <h2 class="panel-title" style="margin-bottom:6px;">Top 10 Highest Listed Penalties (2027 Snapshot)</h2>
        <p class="panel-desc" style="margin-bottom:14px;">Click any facility to view its full EPA Detailed Facility Report or OSHA citation breakdown.</p>
        <div class="chart-grid">${topBarsHtml}</div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2 class="panel-title">Ranked Enforcement Leaderboard (${ranked.length})</h2></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Rank</th><th>Company / Facility</th><th>Agency &amp; Code</th><th>Location</th><th>Date</th><th class="right">Penalty</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table></div>
      </section>
      ${renderFaqSection(faqs)}`,
  });

  if (ranked.length > 0) boundedCacheSet(seoHtmlCache, canonicalUrl, { ts: Date.now(), html }, MAX_HTML_CACHE);
  res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
  res.type('html').send(html);
});

app.get('/osha-top-10-2027', async (req, res) => {
  const base = safeBaseUrl(req);
  const canonicalUrl = `${base}/osha-top-10-2027`;
  const cachedPage = seoHtmlCache.get(canonicalUrl);
  if (cachedPage && Date.now() - cachedPage.ts < SEO_CACHE_TTL_MS) {
    res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
    return res.type('html').send(cachedPage.html);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 14000);
  let pool = [];
  try {
    const [sm, rp] = await Promise.allSettled([
      fetchHfOshaLayer('smallMid', controller.signal),
      fetchHfOshaLayer('repeat', controller.signal),
    ]);
    pool = [
      ...(rp.status === 'fulfilled' ? rp.value : []),
      ...(sm.status === 'fulfilled' ? sm.value : []),
    ];
  } catch (_e) {
    // Graceful render
  } finally {
    clearTimeout(timeout);
  }

  const codeStats = new Map();
  for (const c of pool) {
    const pen = c.violations.reduce((a, v) => a + (v.penaltyUsd || 0), 0);
    const stds = Array.isArray(c.govDetails?.standardsCited) ? c.govDetails.standardsCited : [];
    const seenForInsp = new Set();
    for (const fullStd of stds) {
      // Group to base CFR section e.g. 29 CFR 1926.501
      const m = fullStd.match(/29\s*CFR\s*(\d+\.\d+)/i);
      const baseCode = m ? `29 CFR ${m[1]}` : fullStd;
      if (seenForInsp.has(baseCode)) continue;
      seenForInsp.add(baseCode);
      const prev = codeStats.get(baseCode) || { code: baseCode, count: 0, totalPen: 0, topCompany: c, topPen: pen };
      prev.count += 1;
      prev.totalPen += pen;
      if (pen > prev.topPen) {
        prev.topPen = pen;
        prev.topCompany = c;
      }
      codeStats.set(baseCode, prev);
    }
  }

  const topStandards = Array.from(codeStats.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 15);
  const maxCnt = Math.max(1, ...topStandards.slice(0, 10).map((s) => s.count));

  const barsHtml = topStandards.slice(0, 10).map((s) => {
    const g = SHARED_GUIDES.find((x) => x.code === s.code);
    const pct = Math.max(6, Math.round((s.count / maxCnt) * 100));
    const labelHtml = g
      ? `<a href="/code/${escapeHtml(slugify(g.code))}" class="bar-label">${escapeHtml(s.code)}</a>`
      : `<span class="bar-label">${escapeHtml(s.code)}</span>`;
    return `<div class="bar-row">
      ${labelHtml}
      <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
      <span class="bar-val">${s.count} sites</span>
    </div>`;
  }).join('');

  const rowsHtml = topStandards.map((s, idx) => {
    const g = SHARED_GUIDES.find((x) => x.code === s.code);
    const codeCell = g
      ? `<a href="/code/${escapeHtml(slugify(g.code))}" class="mono" style="font-weight:600;">${escapeHtml(s.code)}</a><div class="cell-sub">${escapeHtml(g.title)}</div>`
      : `<span class="mono" style="font-weight:600;">${escapeHtml(s.code)}</span>`;
    const sampleCo = s.topCompany;
    const sampleCell = sampleCo?.slug
      ? `<a href="/company/${escapeHtml(sampleCo.slug)}">${escapeHtml(sampleCo.name)}</a> <span class="docket-note">(${escapeHtml(sampleCo.state)})</span>`
      : 'N/A';
    return `<tr>
      <td class="mono">#${idx + 1}</td>
      <td>${codeCell}</td>
      <td class="right mono">${s.count.toLocaleString('en-US')}</td>
      <td>${sampleCell}</td>
      <td class="right mono">${escapeHtml(fmtUsd(s.totalPen))}</td>
    </tr>`;
  }).join('');

  const faqs = [
    {
      q: 'What are the most cited OSHA standards in 2027?',
      a: `Across ${pool.length.toLocaleString('en-US')} real OSHA inspections in our current mirror, top cited 29 CFR standards include Fall Protection (29 CFR 1926.501), Hazard Communication (29 CFR 1910.1200), Ladders (1926.1053), Lockout/Tagout (1910.147), and Machine Guarding (1910.212).`,
    },
    {
      q: 'How can I find companies recently cited for a specific 29 CFR code?',
      a: 'Click any 29 CFR standard link or example employer on this page to view cited companies, exact inspection numbers, initial vs. current penalties, and state hubs.',
    },
  ];

  const html = renderSeoShell({
    title: '2027 OSHA Top Cited Standards & Fines | PenaltyIndex',
    description: 'Explore the top cited 29 CFR OSHA safety standards in 2027 by inspection count, penalty ranges, and real employers fined across US workplaces.',
    canonicalUrl,
    breadcrumbs: [
      { label: 'Home', href: '/' },
      { label: 'Directory', href: '/directory' },
      { label: '2027 OSHA Top Standards' },
    ],
    jsonLd: [
      {
        '@context': 'https://schema.org',
        '@type': 'WebPage',
        name: '2027 OSHA Most Cited Standards & Codes',
        url: canonicalUrl,
        isAccessibleForFree: true,
      },
      toFaqJsonLd(faqs),
    ],
    bodyHtml: `
      <div class="page-header">
        <div>
          <h1 class="page-title">2027 OSHA Most Cited Standards &amp; 29 CFR Codes</h1>
          <p class="page-subtitle">Empirical ranking of the most frequently cited 29 CFR workplace safety standards across ${pool.length.toLocaleString('en-US')} real OSHA inspection records.</p>
        </div>
        <a href="/top-fines-2027" class="btn btn-primary" style="text-decoration:none;">View 2027 Top Fines →</a>
      </div>
      <section class="panel panel-pad">
        <h2 class="panel-title" style="margin-bottom:6px;">Top 10 Most Cited 29 CFR Sections in Live Sample</h2>
        <p class="panel-desc" style="margin-bottom:14px;">Counted across distinct inspections citing each 29 CFR section.</p>
        <div class="chart-grid">${barsHtml}</div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2 class="panel-title">Top 15 Cited OSHA Standards</h2></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Rank</th><th>29 CFR Standard</th><th class="right">Inspections</th><th>Highest-Fine Example</th><th class="right">Linked Inspection Fines</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table></div>
      </section>
      ${renderFaqSection(faqs)}
      <section class="panel panel-pad">
        <h2 class="panel-title" style="margin-bottom:10px;">Detailed Violation Code Guides</h2>
        <div class="seo-code-grid">${renderAllCodeGuidesGrid('')}</div>
      </section>`,
  });

  if (topStandards.length > 0) boundedCacheSet(seoHtmlCache, canonicalUrl, { ts: Date.now(), html }, MAX_HTML_CACHE);
  res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
  res.type('html').send(html);
});

app.get('/sources', (req, res) => {
  const base = safeBaseUrl(req);
  const canonicalUrl = `${base}/sources`;
  const html = renderSeoShell({
    title: 'Official EPA & OSHA Data Sources & Terms | PenaltyIndex',
    description: 'Verify how PenaltyIndex pulls weekly EPA ECHO fines, live OSHA releases, and CC BY 4.0 inspection mirrors. Zero login, free public compliance data.',
    canonicalUrl,
    breadcrumbs: [
      { label: 'Home', href: '/' },
      { label: 'Data Sources & Legal' },
    ],
    bodyHtml: `
      <div class="page-header">
        <div>
          <h1 class="page-title">Data Sources &amp; Legal Transparency</h1>
          <p class="page-subtitle">PenaltyIndex is a free public compliance directory covering US EPA and OSHA enforcement records. No accounts, subscriptions, or paywalls.</p>
        </div>
      </div>
      <section class="panel panel-pad legal-section">
        <h2 class="panel-title" style="margin-bottom:12px;">Public Data Sources &amp; Refresh Schedules</h2>
        <div class="info-grid-3">
          <div class="source-card">
            <div class="source-card-head"><strong>EPA ECHO</strong><span class="source-card-cadence">DAILY / WEEKLY</span></div>
            <p class="docket-body">Official US Environmental Protection Agency facility penalties across all 50 states from <code>echodata.epa.gov</code>.</p>
            <span class="docket-note">Public Domain · US Government</span>
          </div>
          <div class="source-card">
            <div class="source-card-head"><strong>OSHA Live Releases</strong><span class="source-card-cadence">AS PUBLISHED</span></div>
            <p class="docket-body">Official major willful and repeat workplace citations published directly at <code>osha.gov/news/newsreleases</code>.</p>
            <span class="docket-note">Public Domain · US DOL</span>
          </div>
          <div class="source-card">
            <div class="source-card-head"><strong>OSHA Small/Mid &amp; Repeat</strong><span class="source-card-cadence">PERIODIC MIRRORS</span></div>
            <p class="docket-body">2,500 small/mid fines ($350–$25K+) and 200 repeat cases mirrored via <a href="https://huggingface.co/datasets/SpecStreamAI/us-osha-safety-inspections-penalties-2026" target="_blank" rel="noopener noreferrer">SpecStreamAI</a>.</p>
            <span class="docket-note"><a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0 License</a></span>
          </div>
        </div>
      </section>
      <section id="privacy" class="panel panel-pad legal-section">
        <h2 class="panel-title">Privacy Policy</h2>
        <p class="docket-body" style="margin-top:8px;">PenaltyIndex requires no login and stores no personal accounts or databases. Any saved watchlists or alert filters you create stay privately in your own browser on your device and are never uploaded to us.</p>
      </section>
      <section id="terms" class="panel panel-pad legal-section">
        <h2 class="panel-title">Terms of Use &amp; Public Records Disclaimer</h2>
        <p class="docket-body" style="margin-top:8px;">All records are aggregated from public government and CC BY 4.0 sources for informational research only. Citations may be contested, reduced, settled, or vacated after publication—always verify current status on the linked official <code>epa.gov</code> or <code>osha.gov</code> record before taking legal, insurance, or business action.</p>
      </section>`,
  });
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('html').send(html);
});

// Serve homepage HTML with origin-matched canonical and social share URLs
const INDEX_HTML_TEMPLATE = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');

app.get('/', (req, res) => {
  const origin = safeBaseUrl(req);
  const html = INDEX_HTML_TEMPLATE.replace(/https:\/\/penaltyindex\.vercel\.app/g, origin);
  res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
  res.type('html').send(html);
});

// Serve plain HTML/CSS/JS static files
app.use(express.static(PUBLIC_DIR, { maxAge: '1h' }));

// Clean 404 handler for unknown API or web routes (no soft-404s)
app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'API endpoint not found.' });
  }
  const base = safeBaseUrl(req);
  const html404 = renderSeoShell({
    title: 'Page Not Found | PenaltyIndex',
    description: 'Search the free 2027 US EPA ECHO and OSHA enforcement directory across all 50 states.',
    canonicalUrl: `${base}/`,
    breadcrumbs: [{ label: 'Home', href: '/' }, { label: 'Page Not Found' }],
    bodyHtml: `<section class="panel panel-pad">
      <h1 class="page-title">Page Not Found</h1>
      <p class="page-subtitle" style="margin-top:8px;">The requested PenaltyIndex URL does not exist. Launch live lookup or browse all 50 state hubs below.</p>
      <div class="source-controls" style="margin-top:16px;">
        <a href="/" class="btn btn-primary" style="text-decoration:none;">Open Live Search →</a>
        <a href="/directory" class="btn btn-secondary" style="text-decoration:none;">Browse All 50 States &amp; Codes</a>
      </div>
    </section>`,
  });
  return res.status(404).type('html').send(html404);
});

// Global Express error handler (prevents leaked stack traces)
app.use((err, req, res, _next) => {
  console.error('[server error]', err?.message || err);
  if (res.headersSent) return;
  if (req.path.startsWith('/api/')) {
    return res.status(500).json({ error: 'Internal server error. Please try again.' });
  }
  return res.status(500).type('text/plain').send('Service temporarily unavailable. Please retry shortly.');
});

if (!process.env.VERCEL) {
  app.listen(PORT, HOST, () => {
    console.log(`PenaltyIndex (HTML + JS) running at http://${HOST}:${PORT}`);
  });
}

export default app;
