/* PenaltyIndex — Free Public EPA & OSHA Violation Directory
 * Safe DOM rendering (textContent / createElement only, zero raw HTML injection).
 * Watchlist and saved filters stay privately in the user's browser.
 */
(function () {
  'use strict';

  const DATA = window.PENALTYINDEX_DATA;
  const REFERENCE_DATE = new Date('2027-01-01T00:00:00Z');
  const WATCHLIST_KEY = 'penaltyindex_html_watchlist_v1';
  const ALERTS_KEY = 'penaltyindex_html_alerts_v1';

  const STATE_NAME_MAP = new Map(DATA.US_STATES);

  const state = {
    view: 'overview',
    sourceTab: 'combined', // 'combined' | 'epa' | 'small' | 'osha'
    dataMode: 'combined-live', // 'combined-live' | 'epa-live' | 'osha-3layer' | 'osha-live' | 'csv-import'
    dataLabel: 'Loading EPA & OSHA…',
    companies: [],
    selectedCompanyId: '',
    liveState: 'OH',
    statePickerQuery: '',
    liveMinPenalty: 0,
    liveLoading: true,
    oshaEnabled: false,
    sourceError: '',
    dfrCache: {},
    dfrLoadingId: '',
    filters: {
      query: '',
      agency: 'ALL',
      state: 'ALL',
      industry: 'ALL',
      minPenalty: 0,
      urgency: 'ALL',
      codeFilter: '',
    },
    guideQuery: '',
    guideAgency: 'ALL',
    selectedGuideCode: DATA.VIOLATION_GUIDES[0].code,
    stateSort: 'total',
    alertsTab: 'alerts',
    previewRuleId: null,
    packState: 'ALL',
    packIndustry: 'ALL',
    packMinPenalty: 5000,
    packIncludeContacts: false,
    newRuleState: 'ALL',
    newRuleStateQuery: '',
    newRuleAgency: 'ALL',
    newRuleMinPenalty: 5000,
    watchlistIds: loadStorage(WATCHLIST_KEY, []),
    alerts: loadStorage(ALERTS_KEY, [
      {
        id: 'al-1',
        name: 'Ohio OSHA + EPA $40k+',
        state: 'OH',
        industry: 'ALL',
        agency: 'ALL',
        minPenalty: 40000,
        active: true,
      },
      {
        id: 'al-2',
        name: 'Texas High-Urgency Fines',
        state: 'TX',
        industry: 'ALL',
        agency: 'ALL',
        minPenalty: 15000,
        active: true,
      },
    ]),
  };

  // --- Helpers ---
  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function loadStorage(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_e) {
      return fallback;
    }
  }

  function saveStorage(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (_e) {
      // Ignore quota errors
    }
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach((k) => {
        const val = attrs[k];
        if (val === undefined || val === null || val === false) return;
        if (k === 'class') node.className = val;
        else if (k === 'text') node.textContent = String(val);
        else if (k.startsWith('on') && typeof val === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), val);
        } else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'hidden') {
          node[k] = Boolean(val);
        } else if (k === 'value') {
          node.value = String(val);
        } else if (k === 'href') {
          if (/^(?:https?:\/\/|\/)/i.test(String(val))) node.setAttribute('href', String(val));
        } else {
          node.setAttribute(k, String(val));
        }
      });
    }
    if (children) {
      const list = Array.isArray(children) ? children : [children];
      list.forEach((child) => {
        if (child === null || child === undefined || child === false) return;
        if (typeof child === 'string' || typeof child === 'number') {
          node.appendChild(document.createTextNode(String(child)));
        } else {
          node.appendChild(child);
        }
      });
    }
    return node;
  }

  function fmtCurrency(amount) {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      maximumFractionDigits: 0,
    }).format(Number(amount) || 0);
  }

  function fmtCompact(amount) {
    const n = Number(amount) || 0;
    if (n >= 1000000) return `$${(n / 1000000).toFixed(1)}M`;
    if (n >= 1000) return `$${Math.round(n / 1000)}k`;
    return `$${n}`;
  }

  function daysUntil(isoDate) {
    if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
    const [y, m, d] = isoDate.split('-').map(Number);
    const target = new Date(Date.UTC(y, m - 1, d));
    return Math.ceil((target.getTime() - REFERENCE_DATE.getTime()) / (1000 * 60 * 60 * 24));
  }

  function fmtDate(isoDate) {
    if (!isoDate || isoDate === 'N/A') return 'N/A';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate;
    const [y, m, d] = isoDate.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'UTC',
    });
  }

  function getTotalPenalty(company) {
    return company.violations.reduce((sum, v) => sum + (Number(v.penaltyUsd) || 0), 0);
  }

  function getAgencies(company) {
    const set = new Set();
    company.violations.forEach((v) => set.add(v.agency));
    return Array.from(set).sort();
  }

  function getUrgentViolation(company) {
    const open = company.violations.filter((v) => v.status !== 'Abated');
    const pool = open.length > 0 ? open : company.violations;
    return [...pool].sort((a, b) => {
      const da = a.abatementDeadline || '9999-12-31';
      const db = b.abatementDeadline || '9999-12-31';
      return da.localeCompare(db);
    })[0];
  }

  function getUrgencyInfo(v) {
    if (v.status === 'Abated') return { label: 'Abated', cls: 'tone-green' };
    if (!v.abatementDeadline) return { label: v.status || 'Open', cls: 'tone-muted' };
    const days = daysUntil(v.abatementDeadline);
    if (days === null) return { label: v.status || 'Open', cls: 'tone-muted' };
    if (days < 0) return { label: `Overdue ${Math.abs(days)}d`, cls: 'tone-crimson' };
    if (days <= 10) return { label: `Due in ${days}d`, cls: 'tone-crimson' };
    if (days <= 21) return { label: `Due in ${days}d`, cls: 'tone-amber' };
    return { label: `Due in ${days}d`, cls: 'tone-muted' };
  }

  function getFilteredCompanies() {
    const f = state.filters;
    const q = f.query.trim().toLowerCase();
    return state.companies.filter((c) => {
      const ags = getAgencies(c);
      if (f.agency === 'OSHA' && !ags.includes('OSHA')) return false;
      if (f.agency === 'EPA' && !ags.includes('EPA')) return false;
      if (f.agency === 'BOTH' && ags.length < 2) return false;
      if (f.state !== 'ALL' && c.state !== f.state) return false;
      if (f.industry !== 'ALL' && c.industry !== f.industry) return false;
      if (getTotalPenalty(c) < f.minPenalty) return false;
      if (f.codeFilter && !c.violations.some((v) => v.code === f.codeFilter)) return false;

      if (f.urgency === 'OPEN') {
        if (!c.violations.some((v) => v.status === 'Open' || v.status === 'Overdue')) return false;
      } else if (f.urgency === 'ABATED') {
        if (!c.violations.every((v) => v.status === 'Abated' || v.status === 'Reported')) return false;
      } else if (f.urgency === 'SEVERE') {
        if (!c.violations.some((v) => /willful|repeat|significant/i.test(String(v.severity || '')))) return false;
      }

      if (q) {
        const hay = [
          c.name, c.city, c.state, c.stateName, c.industry, c.naics,
          ...c.violations.flatMap((v) => [v.code, v.statuteTitle, v.plainEnglishSummary, v.caseNumber]),
        ].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function escapeCsvCell(val) {
    const s = String(val == null ? '' : val);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function exportCsv(companies, filename, includeContacts) {
    const headers = [
      'Company Name', 'Industry', 'NAICS', 'City', 'State', 'Phone', 'Website',
      'Agencies', 'Total Penalty (USD)', 'Citations', 'Primary Code', 'Status',
      'Abatement Deadline', 'Summary',
    ];
    if (includeContacts) headers.push('Contact Name', 'Contact Title', 'Contact Email');

    const rows = companies.map((c) => {
      const top = [...c.violations].sort((a, b) => b.penaltyUsd - a.penaltyUsd)[0];
      const row = [
        c.name, c.industry, c.naics, c.city, c.state, c.phone, c.website,
        getAgencies(c).join(' + '), getTotalPenalty(c), c.violations.length,
        top.code, top.status, top.abatementDeadline || '', top.plainEnglishSummary,
      ];
      if (includeContacts && c.enrichedContact) {
        row.push(c.enrichedContact.name, c.enrichedContact.title, c.enrichedContact.email);
      } else if (includeContacts) {
        row.push('', '', '');
      }
      return row.map(escapeCsvCell).join(',');
    });

    const blob = new Blob([[headers.map(escapeCsvCell).join(','), ...rows].join('\r\n')], {
      type: 'text/csv;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: '#', download: filename });
    a.href = url;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  // RFC-4180 minimal CSV parser for real OSHA/EPA CSV uploads
  function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      const next = text[i + 1];
      if (inQuotes) {
        if (ch === '"' && next === '"') {
          field += '"';
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field);
        field = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && next === '\n') i += 1;
        row.push(field);
        if (row.some((cell) => cell.trim() !== '')) rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
    if (field !== '' || row.length > 0) {
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
    }
    return rows;
  }

  function importRealCsvText(text, fileName) {
    const rows = parseCsv(text);
    if (rows.length < 2) {
      state.sourceError = 'The CSV file needs a header row and at least one data row.';
      render();
      return;
    }

    const headers = rows[0].map((h) => h.trim().toLowerCase());
    const findCol = (candidates) =>
      headers.findIndex((h) => candidates.some((cand) => h === cand || h.includes(cand)));

    const iName = findCol(['estab_name', 'facname', 'company name', 'company', 'facility', 'name']);
    const iCity = findCol(['site_city', 'faccity', 'city']);
    const iState = findCol(['site_state', 'facstate', 'state']);
    const iAddr = findCol(['site_address', 'facstreet', 'address', 'street']);
    const iPenalty = findCol(['fepenalties', 'current_penalty', 'initial_penalty', 'total penalty', 'penalty', 'fine']);
    const iCode = findCol(['standard', 'citation', 'code', 'statute']);
    const iInd = findCol(['naics_desc', 'industry', 'sic']);
    const iDate = findCol(['open_date', 'issuance_date', 'date', 'last_formal']);
    const iAgency = findCol(['agency']);
    const iSummary = findCol(['summary', 'hazard', 'description', 'violation']);

    if (iName === -1) {
      state.sourceError = 'Could not find a company or facility name column (e.g., estab_name, FacName, Company Name).';
      render();
      return;
    }

    const imported = rows.slice(1, 201).map((r, idx) => {
      const name = String(r[iName] || '').trim() || `Facility #${idx + 1}`;
      const st = String(r[iState] || 'US').trim().toUpperCase().slice(0, 2) || 'US';
      const city = String(r[iCity] || '').trim();
      const addr = iAddr >= 0 ? String(r[iAddr] || '').trim() : [city, st].filter(Boolean).join(', ');
      const pen = iPenalty >= 0 ? Number(String(r[iPenalty] || '0').replace(/[^0-9.]/g, '')) || 0 : 0;
      const code = iCode >= 0 && r[iCode] ? String(r[iCode]).trim() : 'Imported Record';
      const rawAgency = iAgency >= 0 ? String(r[iAgency] || '').toUpperCase() : '';
      const agency = rawAgency.includes('EPA') || code.includes('EPA') || fileName.toLowerCase().includes('echo')
        ? 'EPA'
        : 'OSHA';
      const dt = iDate >= 0 && r[iDate] ? String(r[iDate]).trim().slice(0, 10) : 'N/A';

      return {
        id: `csv-${idx + 1}`,
        isLive: true,
        name,
        city,
        state: st,
        stateName: STATE_NAME_MAP.get(st) || st,
        address: addr || [city, st].filter(Boolean).join(', '),
        phone: 'From CSV',
        website: '',
        industry: iInd >= 0 && r[iInd] ? String(r[iInd]).trim() : 'Imported Facility',
        naics: 'CSV',
        employeeEstimate: 'Imported CSV',
        overview: `Imported from local file: ${fileName}`,
        recommendedBuyers: agency === 'EPA'
          ? ['Environmental Remediation', 'Commercial Insurance Brokers']
          : ['Safety & EHS Consultants', 'Industrial Equipment & PPE'],
        violations: [
          {
            id: `csv-v-${idx + 1}`,
            agency,
            caseNumber: `CSV-${idx + 1}`,
            code,
            statuteTitle: code,
            severity: pen >= 50000 ? 'High Priority' : 'Serious',
            penaltyUsd: pen,
            issuedDate: dt,
            abatementDeadline: '',
            status: 'Reported',
            plainEnglishSummary: iSummary >= 0 && r[iSummary]
              ? String(r[iSummary]).trim()
              : `Imported ${agency} enforcement row from ${fileName}.`,
            requiredAction: 'Review source agency record for official abatement documentation.',
          },
        ],
      };
    });

    state.companies = imported;
    state.selectedCompanyId = imported[0].id;
    state.dataMode = 'csv-import';
    state.dataLabel = `CSV Imported (${imported.length} rows)`;
    state.sourceError = '';
    state.filters = { query: '', agency: 'ALL', state: 'ALL', industry: 'ALL', minPenalty: 0, urgency: 'ALL', codeFilter: '' };
    render();
  }

  let activeFetchController = null;

  function resetTableFilters() {
    state.filters = { query: '', agency: 'ALL', state: 'ALL', industry: 'ALL', minPenalty: 0, urgency: 'ALL', codeFilter: '' };
  }

  function beginLiveFetch(label) {
    if (activeFetchController) {
      activeFetchController.abort();
    }
    activeFetchController = new AbortController();
    state.liveLoading = true;
    state.companies = [];
    state.selectedCompanyId = '';
    state.lastBreakdown = '';
    state.sourceError = '';
    state.dataLabel = label;
    render();
    return activeFetchController;
  }

  function refreshActiveSource() {
    if (state.sourceTab === 'epa') return fetchLiveEpa();
    if (state.sourceTab === 'small') {
      if (state.liveMinPenalty >= 25000) {
        state.sourceTab = 'osha';
        return state.oshaEnabled ? fetchLiveOsha() : fetchOsha3Layer('all');
      }
      return fetchOsha3Layer('small', 25000);
    }
    if (state.sourceTab === 'osha') {
      return state.oshaEnabled ? fetchLiveOsha() : fetchOsha3Layer('all');
    }
    return fetchLiveCombined();
  }

  async function fetchLiveCombined() {
    state.sourceTab = 'combined';
    const controller = beginLiveFetch(`Fetching EPA + OSHA (${state.liveState})…`);

    try {
      const url = `/api/live-combined?state=${encodeURIComponent(state.liveState)}&minPenalty=${encodeURIComponent(String(state.liveMinPenalty))}`;
      const resp = await fetch(url, { signal: controller.signal });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || 'Could not fetch EPA + OSHA records.');

      state.dataMode = 'combined-live';
      resetTableFilters();

      if (!Array.isArray(data.records) || data.records.length === 0) {
        state.companies = [];
        state.selectedCompanyId = '';
        state.lastBreakdown = '';
        state.dataLabel = `EPA (0) + OSHA (0) — ${state.liveState}`;
        state.sourceError = `No EPA or OSHA records matched ${state.liveState} with penalty >= ${fmtCurrency(state.liveMinPenalty)}.`;
      } else {
        state.companies = data.records;
        state.selectedCompanyId = data.records[0].id;
        const bd = data.oshaBreakdown || {};
        state.dataLabel = `EPA (${data.epaCount}) + OSHA (${data.oshaCount}) — ${state.liveState}`;
        state.sourceError = '';
        state.lastBreakdown = `OSHA layers: ${bd.liveReleases || 0} live releases, ${bd.smallMid || 0} small/mid fines, ${bd.repeat || 0} repeat cases`;
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      state.sourceError = err.message || 'Live public sources are temporarily unavailable. Please try again in a moment.';
      state.dataLabel = 'Source Temporarily Unavailable';
    } finally {
      if (activeFetchController === controller) {
        state.liveLoading = false;
        render();
      }
    }
  }

  async function fetchOsha3Layer(layer = 'all', maxPenalty = 0) {
    state.sourceTab = layer === 'small' ? 'small' : 'osha';
    const layerLabel =
      layer === 'small'
        ? 'OSHA Small/Mid Fines'
        : layer === 'repeat'
          ? 'OSHA Repeat Cases'
          : layer === 'news'
            ? 'OSHA Live Releases'
            : 'OSHA All';
    const controller = beginLiveFetch(`Fetching ${layerLabel} (${state.liveState})…`);

    try {
      const effectiveMin = layer === 'small' && state.liveMinPenalty >= 25000 ? 0 : state.liveMinPenalty;
      const qs = new URLSearchParams({
        state: layer === 'news' ? 'ALL' : state.liveState,
        layer,
        minPenalty: String(effectiveMin),
      });
      if (maxPenalty > 0) qs.set('maxPenalty', String(maxPenalty));
      const resp = await fetch(`/api/osha-3layer?${qs.toString()}`, { signal: controller.signal });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || 'Could not fetch OSHA 3-layer data.');

      state.dataMode = 'osha-3layer';
      resetTableFilters();

      if (!Array.isArray(data.records) || data.records.length === 0) {
        state.companies = [];
        state.selectedCompanyId = '';
        state.lastBreakdown = '';
        state.dataLabel = `${layerLabel} (0 records${layer === 'news' ? '' : ` — ${state.liveState}`})`;
        state.sourceError = `No ${layerLabel} matched ${state.liveState}${effectiveMin > 0 ? ` with fine >= ${fmtCurrency(effectiveMin)}` : ''}. Try lowering the minimum fine or picking another state.`;
      } else {
        state.companies = data.records;
        state.selectedCompanyId = data.records[0].id;
        state.dataLabel = `${layerLabel} (${data.records.length} records${layer === 'news' ? '' : ` — ${state.liveState}`})`;
        state.lastBreakdown = data.counts
          ? `${data.counts.news || 0} live releases · ${data.counts.smallMid || 0} small/mid · ${data.counts.repeat || 0} repeat`
          : '';
        state.sourceError = '';
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      state.sourceError = err.message || 'Unable to reach OSHA data sources right now.';
    } finally {
      if (activeFetchController === controller) {
        state.liveLoading = false;
        render();
      }
    }
  }

  async function fetchLiveEpa() {
    state.sourceTab = 'epa';
    const controller = beginLiveFetch(`Fetching EPA ECHO (${state.liveState})…`);

    try {
      const url = `/api/epa-search?state=${encodeURIComponent(state.liveState)}&minPenalty=${encodeURIComponent(String(state.liveMinPenalty))}&limit=25`;
      const resp = await fetch(url, { signal: controller.signal });
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data?.error || 'Could not fetch live EPA records.');
      }

      state.dataMode = 'epa-live';
      resetTableFilters();

      if (!Array.isArray(data.records) || data.records.length === 0) {
        state.companies = [];
        state.selectedCompanyId = '';
        state.lastBreakdown = '';
        state.dataLabel = `Live EPA ECHO — ${state.liveState} (0 shown)`;
        state.sourceError = `No major EPA ECHO facilities matched ${state.liveState} with penalty >= ${fmtCurrency(state.liveMinPenalty)}.`;
      } else {
        state.companies = data.records;
        state.selectedCompanyId = data.records[0].id;
        state.dataLabel = `Live EPA ECHO — ${state.liveState} (${data.records.length} shown)`;
        state.sourceError = '';
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      state.sourceError = err.message || 'Unable to reach EPA ECHO API from this server.';
    } finally {
      if (activeFetchController === controller) {
        state.liveLoading = false;
        render();
      }
    }
  }

  async function fetchOshaNews() {
    state.sourceTab = 'osha';
    const controller = beginLiveFetch('Fetching live OSHA releases…');

    try {
      const resp = await fetch('/api/osha-news', { signal: controller.signal });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || 'Could not reach osha.gov news releases.');

      state.dataMode = 'osha-live';
      resetTableFilters();

      const records = (Array.isArray(data.records) ? data.records : []).filter((c) => {
        const penOk = getTotalPenalty(c) >= state.liveMinPenalty;
        return penOk;
      });

      if (records.length === 0) {
        state.companies = [];
        state.selectedCompanyId = '';
        state.dataLabel = 'Live OSHA Releases (0 national cases)';
        state.sourceError = 'No OSHA enforcement releases matched your fine threshold right now.';
      } else {
        state.companies = records;
        state.selectedCompanyId = records[0].id;
        state.dataLabel = `Live OSHA Releases (${records.length} national cases)`;
        state.sourceError = '';
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      state.sourceError = err.message || 'Unable to reach osha.gov right now.';
    } finally {
      if (activeFetchController === controller) {
        state.liveLoading = false;
        render();
      }
    }
  }

  async function fetchLiveOsha() {
    state.sourceTab = 'osha';
    const controller = beginLiveFetch(`Fetching DOL OSHA (${state.liveState})…`);

    try {
      const resp = await fetch(`/api/osha-search?state=${encodeURIComponent(state.liveState)}`, { signal: controller.signal });
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data?.error || 'Could not fetch live OSHA records.');
      }

      state.dataMode = 'osha-live';
      resetTableFilters();

      const records = (Array.isArray(data.records) ? data.records : []).filter(
        (c) => getTotalPenalty(c) >= state.liveMinPenalty
      );

      if (records.length === 0) {
        state.companies = [];
        state.selectedCompanyId = '';
        state.dataLabel = `Live DOL OSHA — ${state.liveState} (0 shown)`;
        state.sourceError = `No OSHA inspections matched ${state.liveState} with penalty >= ${fmtCurrency(state.liveMinPenalty)}.`;
      } else {
        state.companies = records;
        state.selectedCompanyId = records[0].id;
        state.dataLabel = `Live DOL OSHA — ${state.liveState} (${records.length} shown)`;
        state.sourceError = '';
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      state.sourceError = err.message || 'Live OSHA API is not configured yet.';
    } finally {
      if (activeFetchController === controller) {
        state.liveLoading = false;
        render();
      }
    }
  }


  function toggleWatchlist(id) {
    if (state.watchlistIds.includes(id)) {
      state.watchlistIds = state.watchlistIds.filter((x) => x !== id);
    } else {
      state.watchlistIds = [...state.watchlistIds, id];
    }
    saveStorage(WATCHLIST_KEY, state.watchlistIds);
    render();
  }

  function navigate(view) {
    state.view = view;
    closeMobileSidebar();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    render();
  }

  function closeMobileSidebar() {
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('mobile-backdrop').hidden = true;
  }

  // --- View Renderers ---
  function hasAnyTableFilter() {
    return (
      state.filters.query !== '' ||
      state.filters.agency !== 'ALL' ||
      state.filters.state !== 'ALL' ||
      state.filters.industry !== 'ALL' ||
      state.filters.minPenalty > 0 ||
      state.filters.urgency !== 'ALL' ||
      state.filters.codeFilter !== ''
    );
  }

  function buildKpiStrip(filtered) {
    const totalPenalties = filtered.reduce((s, c) => s + getTotalPenalty(c), 0);
    const openAbatements = filtered.filter((c) =>
      c.violations.some((v) => v.status === 'Open' || v.status === 'Overdue')
    ).length;
    const smallOshaCount = filtered.filter((c) => {
      const p = getTotalPenalty(c);
      return getAgencies(c).includes('OSHA') && p > 0 && p < 25000;
    }).length;
    const highSeverityCount = filtered.filter((c) =>
      c.violations.some((v) => /willful|repeat|significant/i.test(String(v.severity || '')))
    ).length;

    return el('section', { id: 'lead-kpi-strip', class: 'kpi-strip' }, [
      el('div', { class: 'kpi-cell' }, [
        el('div', { class: 'kpi-label', text: 'Total Active Penalties' }),
        el('div', { class: 'kpi-value', text: fmtCurrency(totalPenalties) }),
        el('div', { class: 'kpi-sub', text: 'Across matching records' }),
      ]),
      el('div', { class: 'kpi-cell' }, [
        el('div', { class: 'kpi-label', text: 'Open Active Cases' }),
        el('div', { class: 'kpi-value', text: String(openAbatements) }),
        el('div', { class: 'kpi-sub', text: 'Active violations shown' }),
      ]),
      el('div', { class: 'kpi-cell' }, [
        el('div', { class: 'kpi-label', text: 'Small/Mid OSHA (<$25K)' }),
        el('div', { class: 'kpi-value', text: String(smallOshaCount) }),
        el('div', { class: 'kpi-sub', text: 'Routine & mid-tier fines' }),
      ]),
      el('div', { class: 'kpi-cell' }, [
        el('div', { class: 'kpi-label', text: 'High-Severity Cases' }),
        el('div', { class: 'kpi-value', text: String(highSeverityCount) }),
        el('div', { class: 'kpi-sub', text: 'Willful, repeat, or SNC' }),
      ]),
    ]);
  }

  function renderOverview() {
    const filtered = getFilteredCompanies();
    const stateOptions = Array.from(new Map(state.companies.map((c) => [c.state, c.stateName])).entries())
      .sort((a, b) => a[1].localeCompare(b[1]));
    const industryOptions = Array.from(new Set(state.companies.map((c) => c.industry))).sort();

    function buildLiveStateButtons() {
      const sq = state.statePickerQuery.trim().toLowerCase();
      const matches = DATA.US_STATES.filter(([code, label]) =>
        !sq || code.toLowerCase().includes(sq) || label.toLowerCase().includes(sq)
      );
      if (matches.length === 0) {
        return [el('span', { class: 'docket-note', text: `No state matching "${state.statePickerQuery}"` })];
      }
      return matches.map(([code, label]) =>
        el('button', {
          type: 'button',
          class: `inline-chip${state.liveState === code ? ' active' : ''}`,
          'aria-pressed': String(state.liveState === code),
          onClick: () => {
            if (state.liveState === code) return;
            state.liveState = code;
            refreshActiveSource();
          },
          text: `${code} · ${label}`,
        })
      );
    }

    const liveStateRail = el('div', { id: 'live-state-rail', class: 'inline-rail' }, buildLiveStateButtons());
    requestAnimationFrame(() => {
      const rail = document.getElementById('live-state-rail');
      const activeBtn = rail && rail.querySelector('.inline-chip.active');
      if (rail && activeBtn) {
        rail.scrollLeft = Math.max(0, activeBtn.offsetLeft - rail.clientWidth / 2 + activeBtn.offsetWidth / 2);
      }
    });

    // Source bar — 100% inline reactive controls (zero dropdown popups)
    const sourceBar = el('section', { class: 'source-bar' }, [
      el('div', { class: 'source-top-row' }, [
        el('div', { class: 'source-status' }, [
          el('strong', { text: state.dataLabel }),
          state.liveLoading
            ? ' — Refreshing official public records…'
            : state.dataMode === 'combined-live'
              ? ` — EPA ECHO (weekly) & OSHA${state.lastBreakdown ? ` · ${state.lastBreakdown}` : ''}.`
              : state.dataMode === 'epa-live'
                ? ' — Official EPA records from echodata.epa.gov (updates weekly).'
                : state.dataMode === 'osha-3layer'
                  ? ` — ${state.lastBreakdown || 'osha.gov releases & CC BY 4.0 mirrors'}.`
                  : state.dataMode === 'osha-live'
                    ? ' — Live OSHA releases from osha.gov.'
                    : ' — Uploaded local CSV file.',
        ]),
        el('div', { class: 'source-controls' }, [
          el('div', { class: 'segmented', role: 'group', 'aria-label': 'Minimum fine threshold' },
            [[0, 'Any Fine'], [10000, '$10k+'], [25000, '$25k+'], [100000, '$100k+']].map(([val, label]) =>
              el('button', {
                type: 'button',
                class: `seg-btn${state.liveMinPenalty === val ? ' active' : ''}`,
                'aria-pressed': String(state.liveMinPenalty === val),
                onClick: () => {
                  if (state.liveMinPenalty === val) return;
                  state.liveMinPenalty = val;
                  refreshActiveSource();
                },
                text: label,
              })
            )
          ),
          el('button', {
            type: 'button',
            class: `btn ${state.sourceTab === 'combined' ? 'btn-primary' : 'btn-secondary'}`,
            'aria-pressed': String(state.sourceTab === 'combined'),
            onClick: fetchLiveCombined,
            text: 'EPA + OSHA',
          }),
          el('button', {
            type: 'button',
            class: `btn ${state.sourceTab === 'epa' ? 'btn-primary' : 'btn-secondary'}`,
            'aria-pressed': String(state.sourceTab === 'epa'),
            onClick: fetchLiveEpa,
            text: 'EPA Only',
          }),
          el('button', {
            type: 'button',
            class: `btn ${state.sourceTab === 'small' ? 'btn-primary' : 'btn-secondary'}`,
            'aria-pressed': String(state.sourceTab === 'small'),
            onClick: () => {
              if (state.liveMinPenalty >= 25000) state.liveMinPenalty = 0;
              fetchOsha3Layer('small', 25000);
            },
            text: 'Small Fines (<$25k)',
          }),
          el('button', {
            type: 'button',
            class: `btn ${state.sourceTab === 'osha' ? 'btn-primary' : 'btn-secondary'}`,
            'aria-pressed': String(state.sourceTab === 'osha'),
            onClick: () => {
              state.sourceTab = 'osha';
              if (state.oshaEnabled) fetchLiveOsha();
              else fetchOsha3Layer('all');
            },
            text: 'OSHA All',
          }),
        ]),
      ]),
      el('div', { class: 'inline-filter-row' }, [
        el('span', { class: 'inline-filter-label', text: `State (${state.liveState})` }),
        el('input', {
          type: 'text',
          class: 'input state-find-input',
          value: state.statePickerQuery,
          placeholder: 'Filter state (TX, OH)…',
          'aria-label': 'Filter US state buttons',
          onInput: (e) => {
            state.statePickerQuery = e.target.value;
            const rail = document.getElementById('live-state-rail');
            if (rail) rail.replaceChildren(...buildLiveStateButtons());
          },
        }),
        liveStateRail,
      ]),
      state.sourceError ? el('p', { class: 'source-error', text: state.sourceError }) : null,
    ]);

    // Header
    const header = el('div', { class: 'page-header' }, [
      el('div', {}, [
        el('h1', { class: 'page-title', text: 'EPA & OSHA Enforcement Directory' }),
        el('p', {
          class: 'page-subtitle',
          text: 'Free public access to US EPA facility penalties and OSHA safety citations — including small fines ($350–$25K+), repeat cases, and official releases.',
        }),
      ]),
      el('span', {
        id: 'lead-count-tag',
        class: 'docket-count-tag',
        text: `${filtered.length} / ${state.companies.length} RECORDS`,
      }),
    ]);

    // KPI strip
    const kpi = buildKpiStrip(filtered);

    // Filter + Table Panel
    const agencySeg = el('div', { class: 'segmented', role: 'tablist' },
      [['ALL', 'All'], ['EPA', 'EPA'], ['OSHA', 'OSHA']].map(([id, label]) =>
        el('button', {
          type: 'button',
          class: `seg-btn${state.filters.agency === id ? ' active' : ''}`,
          onClick: () => { state.filters.agency = id; render(); },
          text: label,
        })
      )
    );

    const hasActiveFilter = hasAnyTableFilter();

    const searchInput = el('input', {
      type: 'text',
      class: 'input search-input',
      value: state.filters.query,
      placeholder: 'Search company, city, code, or hazard...',
      'aria-label': 'Search enforcement records',
      onInput: (e) => {
        state.filters.query = e.target.value;
        updateLeadTableOnly();
      },
    });

    const resetSlot = el('span', { id: 'lead-reset-slot' }, [
      hasActiveFilter
        ? el('button', {
            type: 'button',
            class: 'btn-link',
            onClick: () => {
              resetTableFilters();
              render();
            },
            text: 'Reset filters',
          })
        : null,
    ]);

    const tableMinPenSeg = el('div', { class: 'segmented', role: 'group', 'aria-label': 'Minimum penalty' },
      [[0, 'Any $'], [15000, '$15k+'], [40000, '$40k+'], [100000, '$100k+']].map(([val, label]) =>
        el('button', {
          type: 'button',
          class: `seg-btn${state.filters.minPenalty === val ? ' active' : ''}`,
          'aria-pressed': String(state.filters.minPenalty === val),
          onClick: () => { state.filters.minPenalty = val; render(); },
          text: label,
        })
      )
    );

    const statusSeg = el('div', { class: 'segmented', role: 'group', 'aria-label': 'Filter by status or severity' },
      [['ALL', 'All Statuses'], ['OPEN', 'Open'], ['ABATED', 'Abated'], ['SEVERE', 'Willful / Repeat / SNC']].map(([val, label]) =>
        el('button', {
          type: 'button',
          class: `seg-btn${state.filters.urgency === val ? ' active' : ''}`,
          'aria-pressed': String(state.filters.urgency === val),
          onClick: () => { state.filters.urgency = val; render(); },
          text: label,
        })
      )
    );

    const filterBar = el('div', { class: 'filter-bar' }, [
      el('div', { class: 'filter-row' }, [searchInput, agencySeg]),
      el('div', { class: 'filter-group' }, [
        statusSeg,
        tableMinPenSeg,
        state.filters.codeFilter
          ? el('button', {
              type: 'button',
              class: 'btn btn-subtle btn-sm mono',
              onClick: () => { state.filters.codeFilter = ''; render(); },
              text: `Code: ${state.filters.codeFilter} ×`,
            })
          : null,
        resetSlot,
      ]),
      stateOptions.length > 1
        ? el('div', { class: 'inline-filter-row' }, [
            el('span', { class: 'inline-filter-label', text: 'States' }),
            el('div', { class: 'inline-rail', role: 'group', 'aria-label': 'Filter table by state' }, [
              el('button', {
                type: 'button',
                class: `inline-chip${state.filters.state === 'ALL' ? ' active' : ''}`,
                onClick: () => { state.filters.state = 'ALL'; render(); },
                text: 'All States',
              }),
              ...stateOptions.map(([code, name]) =>
                el('button', {
                  type: 'button',
                  class: `inline-chip${state.filters.state === code ? ' active' : ''}`,
                  onClick: () => { state.filters.state = state.filters.state === code ? 'ALL' : code; render(); },
                  text: `${code} · ${name}`,
                })
              ),
            ]),
          ])
        : null,
      industryOptions.length > 1
        ? el('div', { class: 'inline-filter-row' }, [
            el('span', { class: 'inline-filter-label', text: 'Industry' }),
            el('div', { class: 'inline-rail', role: 'group', 'aria-label': 'Filter table by industry' }, [
              el('button', {
                type: 'button',
                class: `inline-chip${state.filters.industry === 'ALL' ? ' active' : ''}`,
                onClick: () => { state.filters.industry = 'ALL'; render(); },
                text: 'All Industries',
              }),
              ...industryOptions.map((ind) =>
                el('button', {
                  type: 'button',
                  class: `inline-chip${state.filters.industry === ind ? ' active' : ''}`,
                  onClick: () => { state.filters.industry = state.filters.industry === ind ? 'ALL' : ind; render(); },
                  text: ind,
                })
              ),
            ]),
          ])
        : null,
    ]);

    const tableContainer = el('div', { id: 'lead-table-container' }, buildLeadTable(filtered));

    const panel = el('section', { class: 'panel' }, [filterBar, tableContainer]);
    return [header, sourceBar, kpi, panel];
  }

  function buildLeadTable(filtered) {
    if (filtered.length === 0) {
      if (state.liveLoading) {
        return el('div', { class: 'empty-state' }, [
          el('h3', { text: `Fetching ${state.liveState} enforcement records…` }),
          el('p', { text: 'Querying live EPA ECHO and OSHA feeds.' }),
        ]);
      }
      return el('div', { class: 'empty-state' }, [
        el('h3', { text: 'No matching violations found' }),
        el('p', { text: state.sourceError || 'Try adjusting your search, state, or minimum fine filter.' }),
      ]);
    }

    const tbody = el('tbody', {}, filtered.map((c) => {
      const urgent = getUrgentViolation(c);
      const uInfo = getUrgencyInfo(urgent);
      const ags = getAgencies(c);
      const saved = state.watchlistIds.includes(c.id);

      const totalPen = getTotalPenalty(c);
      const sevText = String(urgent.severity || '').toLowerCase();
      const sevStampCls = sevText.includes('willful')
        ? 'stamp-willful'
        : sevText.includes('repeat')
          ? 'stamp-repeat'
          : 'stamp-serious';
      const layerLabel = c.oshaLayer
        ? c.oshaLayer.replace(/^Layer\s*\d+:\s*/i, '').trim()
        : (c.violations.length === 1 ? '1 record' : `${c.violations.length} records`);

      return el('tr', {
        class: 'clickable',
        onClick: () => {
          if (c.slug) {
            window.location.href = `/company/${c.slug}`;
          } else {
            state.selectedCompanyId = c.id;
            navigate('profile');
          }
        },
      }, [
        el('td', {}, [
          el('div', { class: 'cell-title' }, [
            c.slug
              ? el('a', {
                  href: `/company/${c.slug}`,
                  onClick: (e) => e.stopPropagation(),
                  text: c.name,
                })
              : document.createTextNode(c.name),
          ]),
          el('div', { class: 'cell-sub', text: urgent.plainEnglishSummary }),
        ]),
        el('td', {}, [
          el('div', { class: 'stamp-row' }, [
            ...ags.map((ag) => el('span', {
              class: `stamp ${ag === 'OSHA' ? 'stamp-osha' : 'stamp-epa'}`,
              text: ag,
            })),
            el('span', { class: 'stamp stamp-layer', text: layerLabel }),
          ]),
          el('button', {
            type: 'button',
            class: 'btn-link mono',
            style: 'margin-top:6px;display:inline-block;',
            onClick: (e) => {
              e.stopPropagation();
              state.guideQuery = urgent.code;
              state.selectedGuideCode = urgent.code;
              navigate('guides');
            },
            text: urgent.code,
          }),
        ]),
        el('td', {}, [
          el('div', { style: 'font-weight:600;', text: `${c.city ? `${c.city}, ` : ''}${c.state}` }),
          el('div', { class: 'cell-sub', text: c.industry }),
        ]),
        el('td', {}, [
          el('div', { class: uInfo.cls, text: uInfo.label }),
          el('div', { class: 'cell-sub mono', text: fmtDate(urgent.abatementDeadline || urgent.issuedDate) }),
        ]),
        el('td', { class: 'right' }, [
          el('div', {
            class: `penalty-val${totalPen >= 100000 ? ' penalty-major' : ''}`,
            text: totalPen > 0 ? fmtCurrency(totalPen) : 'SEE RELEASE',
          }),
          el('div', { style: 'margin-top:5px;display:flex;justify-content:flex-end;' }, [
            el('span', { class: `stamp ${sevStampCls}`, text: urgent.severity }),
          ]),
        ]),
        el('td', { class: 'right' }, [
          el('button', {
            type: 'button',
            class: `btn btn-sm ${saved ? 'btn-primary' : 'btn-secondary'}`,
            onClick: (e) => {
              e.stopPropagation();
              toggleWatchlist(c.id);
            },
            text: saved ? 'Saved' : 'Save',
          }),
        ]),
      ]);
    }));

    return el('div', { class: 'table-wrap' }, [
      el('table', {}, [
        el('thead', {}, [
          el('tr', {}, [
            el('th', { text: 'Company / Hazard' }),
            el('th', { text: 'Agency & Code' }),
            el('th', { text: 'Location' }),
            el('th', { text: 'Date / Status' }),
            el('th', { class: 'right', text: 'Penalty USD' }),
            el('th', { class: 'right', text: 'Save' }),
          ]),
        ]),
        tbody,
      ]),
    ]);
  }

  function updateLeadTableOnly() {
    const filtered = getFilteredCompanies();
    const container = document.getElementById('lead-table-container');
    if (container) {
      container.replaceChildren(buildLeadTable(filtered));
    }
    const countTag = document.getElementById('lead-count-tag');
    if (countTag) {
      countTag.textContent = `${filtered.length} / ${state.companies.length} RECORDS`;
    }
    const kpiStrip = document.getElementById('lead-kpi-strip');
    if (kpiStrip && kpiStrip.parentNode) {
      kpiStrip.replaceWith(buildKpiStrip(filtered));
    }
    const resetSlot = document.getElementById('lead-reset-slot');
    if (resetSlot) {
      resetSlot.replaceChildren(
        hasAnyTableFilter()
          ? el('button', {
              type: 'button',
              class: 'btn-link',
              onClick: () => {
                resetTableFilters();
                render();
              },
              text: 'Reset filters',
            })
          : ''
      );
    }
  }

  function deriveCompanyDrivers(company, sortedViolations) {
    const totalPen = getTotalPenalty(company);
    const ags = getAgencies(company);
    const topV = [...sortedViolations].sort((a, b) => (b.penaltyUsd || 0) - (a.penaltyUsd || 0))[0] || {};
    const matchedGuide = DATA.VIOLATION_GUIDES.find((g) => g.code === topV.code);
    const stateSlug = String(company.stateName || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');

    const sev = String(topV.severity || 'Serious');
    const sevLower = sev.toLowerCase();
    const isSevere = sevLower.includes('willful') || sevLower.includes('repeat') || sevLower.includes('significant');

    const driver1 = {
      kicker: '01 · PRIMARY STATUTE',
      metric: topV.penaltyUsd > 0 ? fmtCurrency(topV.penaltyUsd) : (topV.agency || 'ACTIVE'),
      title: matchedGuide ? `${topV.code} (${matchedGuide.shortTitle})` : (topV.code || topV.statuteTitle || 'Primary Enforcement Code'),
      detail: matchedGuide
        ? matchedGuide.plainEnglishExplanation
        : `${topV.statuteTitle || 'Federal enforcement record'} — ${topV.requiredAction || 'Review docket documentation.'}`,
      actionLabel: matchedGuide ? `Inspect ${matchedGuide.code} Guide →` : null,
      onAction: matchedGuide
        ? () => {
            state.guideQuery = matchedGuide.code;
            state.selectedGuideCode = matchedGuide.code;
            navigate('guides');
          }
        : null,
    };

    const driver2 = {
      kicker: '02 · ESCALATION & TIMELINE',
      metric: `${sev} · ${sortedViolations.length} citation${sortedViolations.length === 1 ? '' : 's'}`,
      title: isSevere
        ? 'High Follow-Up Inspection Priority'
        : totalPen > 0 && totalPen < 25000
          ? 'Small / Mid-Tier Corrective Window'
          : 'Active Compliance Docket',
      detail: isSevere
        ? `${sev} classifications trigger mandatory abatement verification and elevated multiplier fines (${fmtCurrency(totalPen)} combined) on repeat inspections.`
        : sortedViolations.length > 1
          ? `Multiple citations (${ags.join(' + ')}) totaling ${fmtCurrency(totalPen)} indicate facility-wide operational compliance gaps.`
          : `Issued ${fmtDate(topV.issuedDate)} with current status "${topV.status || 'Open'}". Document abatement promptly to close docket exposure.`,
      actionLabel: topV.code ? `Filter All ${topV.code} Cases →` : null,
      onAction: topV.code
        ? () => {
            state.filters.codeFilter = topV.code;
            navigate('overview');
          }
        : null,
    };

    const driver3 = {
      kicker: '03 · SECTOR & STATE',
      metric: company.naics && company.naics !== 'N/A' ? `NAICS ${company.naics}` : company.state,
      title: `${company.industry} in ${company.stateName}`,
      detail: `Regional ${ags.join(' & ')} oversight in ${company.city ? `${company.city}, ` : ''}${company.stateName}. Compare peer penalties and top cited codes across the state.`,
      href: stateSlug ? `/state/${stateSlug}` : null,
      actionLabel: stateSlug ? `Open ${company.stateName} Enforcement Directory →` : null,
    };

    return [driver1, driver2, driver3];
  }

  async function ensureEpaDfrLoaded(regId) {
    if (!regId || state.dfrCache[regId] || state.dfrLoadingId === regId) return;
    state.dfrLoadingId = regId;
    try {
      const resp = await fetch(`/api/company-gov-detail?type=epa&id=${encodeURIComponent(regId)}`);
      if (resp.ok) {
        const json = await resp.json();
        if (json && json.dfr) {
          state.dfrCache[regId] = json.dfr;
        } else {
          state.dfrCache[regId] = { empty: true };
        }
      } else {
        state.dfrCache[regId] = { empty: true };
      }
    } catch (_e) {
      state.dfrCache[regId] = { empty: true };
    } finally {
      state.dfrLoadingId = '';
      if (state.view === 'profile') render();
    }
  }

  function renderProfile() {
    const company = state.companies.find((c) => c.id === state.selectedCompanyId) || state.companies[0];
    if (!company) return [el('p', { text: 'No company selected.' })];

    if (company.registryId && !state.dfrCache[company.registryId]) {
      ensureEpaDfrLoaded(company.registryId);
    }

    const saved = state.watchlistIds.includes(company.id);
    const totalPen = getTotalPenalty(company);
    const ags = getAgencies(company);
    const sortedViolations = [...company.violations].sort((a, b) =>
      (b.penaltyUsd || 0) - (a.penaltyUsd || 0)
    );
    const topV = sortedViolations[0] || {};
    const gov = company.govDetails || {};
    const dfr = company.registryId && state.dfrCache[company.registryId] && !state.dfrCache[company.registryId].empty
      ? state.dfrCache[company.registryId]
      : null;
    const stateSlug = String(company.stateName || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');

    const backBtn = el('button', {
      type: 'button',
      class: 'btn-link',
      style: 'align-self:flex-start;font-size:13px;',
      onClick: () => navigate('overview'),
      text: '← Back to Lead Feed',
    });

    const headerPanel = el('section', { class: 'panel panel-pad' }, [
      el('div', { class: 'profile-top' }, [
        el('div', { style: 'flex:1;min-width:0;' }, [
          el('div', { class: 'stamp-row', style: 'margin-bottom:8px;' }, [
            ...ags.map((ag) => el('span', { class: `stamp ${ag === 'OSHA' ? 'stamp-osha' : 'stamp-epa'}`, text: ag })),
            company.oshaLayer ? el('span', { class: 'stamp stamp-layer', text: company.oshaLayer }) : null,
            topV.severity ? el('span', {
              class: `stamp ${String(topV.severity).toLowerCase().includes('willful') ? 'stamp-willful' : String(topV.severity).toLowerCase().includes('repeat') ? 'stamp-repeat' : 'stamp-serious'}`,
              text: topV.severity,
            }) : null,
          ]),
          el('h1', { class: 'page-title', text: company.name }),
          el('p', { class: 'page-subtitle', style: 'margin-top:8px;', text: company.overview }),
          el('div', { class: 'meta-grid' }, [
            el('div', {}, [el('div', { class: 'kpi-label', text: 'Facility Location' }), el('div', { style: 'font-weight:500;', text: company.address || 'N/A' })]),
            el('div', {}, [el('div', { class: 'kpi-label', text: 'Industry / NAICS' }), el('div', { style: 'font-weight:500;', text: `${company.industry}${company.naics && company.naics !== 'N/A' ? ` (${company.naics})` : ''}` })]),
            el('div', {}, [
              el('div', { class: 'kpi-label', text: 'Official Docket' }),
              company.website && /^https?:\/\//i.test(company.website)
                ? el('a', {
                    href: company.website,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    text: ags.includes('OSHA') ? 'Open OSHA Inspection →' : 'Open EPA Facility DFR →',
                  })
                : el('div', { text: company.website || 'Not listed' }),
            ]),
            el('div', {}, [el('div', { class: 'kpi-label', text: 'Site Profile' }), el('div', { style: 'font-weight:500;', text: company.employeeEstimate })]),
          ]),
        ]),
        el('div', { class: 'profile-side' }, [
          el('div', {}, [
            el('div', { class: 'kpi-label', text: 'Combined Penalty Total' }),
            el('div', { class: `kpi-value${totalPen >= 100000 ? ' penalty-major' : ''}`, style: 'font-size:28px;', text: totalPen > 0 ? fmtCurrency(totalPen) : 'See Release' }),
            el('div', { class: 'kpi-sub', text: `${company.violations.length} listed citation(s)` }),
          ]),
          el('button', {
            type: 'button',
            class: `btn ${saved ? 'btn-subtle' : 'btn-primary'}`,
            onClick: () => toggleWatchlist(company.id),
            text: saved ? 'Saved in Watchlist' : 'Save to Watchlist',
          }),
          el('button', {
            type: 'button',
            class: 'btn btn-secondary',
            onClick: () => exportCsv([company], `penaltyindex-${company.id}.csv`, false),
            text: 'Export Company CSV',
          }),
        ]),
      ]),
    ]);

    const kvRow = (label, val, mono = false) =>
      el('div', { class: 'kv-row' }, [
        el('span', { class: 'kv-label', text: label }),
        el('span', { class: `kv-val${mono ? ' mono' : ''}`, text: String(val ?? 'N/A') }),
      ]);

    const buildGovPanel = () => {
      if (gov.agency === 'EPA' || company.registryId) {
        const flags = [];
        if (gov.programFlags && gov.programFlags.air) flags.push('CAA (Air)');
        if (gov.programFlags && gov.programFlags.water) flags.push('CWA / NPDES');
        if (gov.programFlags && gov.programFlags.waste) flags.push('RCRA (Waste)');
        if (gov.programFlags && gov.programFlags.tri) flags.push('TRI (Toxic Release)');

        return el('section', { class: 'panel panel-pad' }, [
          el('h2', { class: 'panel-title', text: 'Official EPA ECHO Database Record' }),
          el('p', { class: 'panel-desc', style: 'margin-bottom:10px;', text: 'Exact facility fields returned from US EPA ECHO (echodata.epa.gov).' }),
          el('div', { class: 'form-two' }, [
            el('div', { class: 'kv-list' }, [
              kvRow('FRS Registry ID', gov.registryId || company.registryId, true),
              dfr && (dfr.county || dfr.epaRegion) ? kvRow('County / EPA Region', [dfr.county, dfr.epaRegion ? `Region ${dfr.epaRegion}` : ''].filter(Boolean).join(' · ')) : null,
              kvRow('Compliance Status', gov.complianceStatus || 'Active Registry'),
              kvRow('Significant Non-Compliance', gov.significantNonCompliance ? 'Yes (SNC / HPV)' : 'No'),
              kvRow('Quarters in NC (3-Yr)', `${gov.qtrsWithNC ?? 0} quarter(s)`, true),
              kvRow('Last Inspection', fmtDate(gov.lastInspectionDate), true),
            ]),
            el('div', { class: 'kv-list' }, [
              kvRow('5-Yr Total Penalties', fmtCurrency(gov.totalPenaltiesUsd ?? totalPen), true),
              kvRow('Penalty Count (5-Yr)', gov.penaltyCount ?? company.violations.length, true),
              kvRow('Last Penalty', gov.lastPenaltyUsd > 0 ? `${fmtCurrency(gov.lastPenaltyUsd)} (${fmtDate(gov.lastPenaltyDate)})` : fmtDate(gov.lastPenaltyDate), true),
              kvRow('Formal Actions (5-Yr)', `${gov.formalActionCount ?? 0} (Last: ${fmtDate(gov.lastFormalActionDate)})`, true),
              gov.mediaPenalties
                ? kvRow('CAA / CWA / RCRA Split', `CAA ${fmtCurrency(gov.mediaPenalties.caa)} · CWA ${fmtCurrency(gov.mediaPenalties.cwa)} · RCRA ${fmtCurrency(gov.mediaPenalties.rcra)}`, true)
                : null,
              kvRow('Active EPA Programs', flags.length > 0 ? flags.join(', ') : 'General FRS'),
            ]),
          ]),
          gov.naicsDescriptions && gov.naicsDescriptions.length > 0
            ? el('p', { class: 'docket-note', style: 'margin-top:10px;', text: `NAICS Classifications: ${gov.naicsDescriptions.join(' | ')}` })
            : null,
        ]);
      }

      if (gov.inspectionNumber) {
        const bd = gov.breakdown || {};
        const citedList = Array.isArray(gov.standardsCited) ? gov.standardsCited : [];
        return el('section', { class: 'panel panel-pad' }, [
          el('h2', { class: 'panel-title', text: 'Official OSHA Inspection Record' }),
          el('p', { class: 'panel-desc', style: 'margin-bottom:10px;', text: 'Exact workplace inspection and penalty breakdown from DOL OSHA records.' }),
          el('div', { class: 'form-two' }, [
            el('div', { class: 'kv-list' }, [
              kvRow('OSHA Inspection #', gov.inspectionNumber, true),
              kvRow('Ownership Type', gov.ownership || 'Private'),
              kvRow('Employees at Site', gov.employeesAtSite > 0 ? gov.employeesAtSite.toLocaleString('en-US') : 'Not listed', true),
              kvRow('Inspection Type / Scope / Focus', `${gov.inspectionType} · ${gov.inspectionScope} · ${gov.inspectionFocus}`),
            ]),
            el('div', { class: 'kv-list' }, [
              kvRow('Opened / Closed', `${gov.openedDate || 'N/A'} → ${gov.closedDate || 'Open'}`, true),
              kvRow('Initial vs. Current Penalty', `${fmtCurrency(gov.initialPenaltyUsd)} initial → ${fmtCurrency(gov.currentPenaltyUsd)} current`, true),
              kvRow('Violations Breakdown', `${gov.totalViolations || 0} total (${bd.willful || 0} Willful · ${bd.repeat || 0} Repeat · ${bd.serious || 0} Serious · ${bd.other || 0} Other)`, true),
              kvRow('Latest Citation Issued', fmtDate(gov.latestCitationDate || topV.issuedDate), true),
            ]),
          ]),
          citedList.length > 0
            ? el('div', { style: 'margin-top:12px;' }, [
                el('div', { class: 'field-label', style: 'margin-bottom:6px;', text: `All Cited 29 CFR Standards (${citedList.length})` }),
                el('div', { class: 'seo-chip-row' }, citedList.map((std) => {
                  const gMatch = DATA.VIOLATION_GUIDES.find((g) => std.startsWith(g.code));
                  return gMatch
                    ? el('button', {
                        type: 'button',
                        class: 'seo-chip mono',
                        onClick: () => {
                          state.guideQuery = gMatch.code;
                          state.selectedGuideCode = gMatch.code;
                          navigate('guides');
                        },
                        text: `${std} (${gMatch.shortTitle}) →`,
                      })
                    : el('span', { class: 'seo-chip mono', text: std });
                })),
              ])
            : null,
        ]);
      }

      if (Array.isArray(gov.officialExcerpts) && gov.officialExcerpts.length > 0) {
        return el('section', { class: 'panel panel-pad' }, [
          el('h2', { class: 'panel-title', text: 'Official OSHA Enforcement Release Details' }),
          el('p', { class: 'panel-desc', style: 'margin-bottom:10px;', text: `Published ${fmtDate(gov.releaseDate || topV.issuedDate)} on osha.gov` }),
          ...gov.officialExcerpts.map((p) => el('p', { class: 'docket-body', style: 'margin-bottom:8px;', text: p })),
        ]);
      }
      return null;
    };

    const buildDfrPanel = () => {
      if (!company.registryId) return null;
      if (state.dfrLoadingId === company.registryId && !dfr) {
        return el('section', { class: 'panel panel-pad' }, [
          el('p', { class: 'docket-note', text: 'Loading live EPA Detailed Facility Report (formal enforcement cases, permits, notices & TRI releases)…' }),
        ]);
      }
      if (!dfr) return null;
      const blocks = [];
      if (Array.isArray(dfr.formalActions) && dfr.formalActions.length > 0) {
        blocks.push(el('section', { class: 'panel' }, [
          el('div', { class: 'panel-head' }, [
            el('h2', { class: 'panel-title', text: `Official EPA Formal Cases & Settlements (${dfr.formalActions.length})` }),
          ]),
          el('div', { class: 'table-wrap' }, [
            el('table', {}, [
              el('thead', {}, [
                el('tr', {}, [
                  el('th', { text: 'Case Name & ID' }),
                  el('th', { text: 'Statute / Lead' }),
                  el('th', { text: 'Date' }),
                  el('th', { class: 'right', text: 'Penalty USD' }),
                  el('th', { class: 'right', text: 'Compliance / SEP' }),
                ]),
              ]),
              el('tbody', {}, dfr.formalActions.map((a) => el('tr', {}, [
                el('td', {}, [
                  el('div', { class: 'cell-title', text: a.caseName }),
                  el('div', { class: 'cell-sub mono', text: `${a.caseId}${a.lawSection ? ` · Sec. ${a.lawSection}` : ''}` }),
                ]),
                el('td', {}, [
                  el('span', { class: 'stamp stamp-epa', text: a.statute || 'EPA' }),
                  el('span', { class: 'docket-note', style: 'margin-left:6px;', text: a.leadAgency || '' }),
                ]),
                el('td', { class: 'mono', text: fmtDate(a.issueDate) }),
                el('td', { class: 'right mono', text: fmtCurrency(a.federalPenaltyUsd + a.stateLocalPenaltyUsd) }),
                el('td', { class: 'right mono', text: fmtCurrency(a.compActionCostUsd + a.sepCostUsd) }),
              ]))),
            ]),
          ]),
        ]));
      }
      if (dfr.triReleases && Array.isArray(dfr.triReleases.chemicals) && dfr.triReleases.chemicals.length > 0) {
        blocks.push(el('section', { class: 'panel panel-pad' }, [
          el('h2', { class: 'panel-title', style: 'margin-bottom:6px;', text: `EPA Toxics Release Inventory (TRI) Chemicals${dfr.triReleases.latestYear ? ` (${dfr.triReleases.latestYear})` : ''}` }),
          el('div', { class: 'seo-chip-row' }, dfr.triReleases.chemicals.map((ch) =>
            el('span', { class: 'seo-chip', text: `${ch.name}: ${ch.latestPounds} lbs` })
          )),
        ]));
      }
      return blocks.length > 0 ? el('div', { style: 'display:flex;flex-direction:column;gap:16px;' }, blocks) : null;
    };

    const citationsPanel = el('section', { class: 'panel' }, [
      el('div', { class: 'panel-head' }, [
        el('div', {}, [
          el('h2', { class: 'panel-title', text: 'Violation & Abatement History' }),
          el('p', { class: 'panel-desc', text: 'Plain-English breakdown of each agency citation and corrective action' }),
        ]),
        el('span', { class: 'docket-count-tag', text: `${sortedViolations.length} DOCKET ITEM${sortedViolations.length === 1 ? '' : 'S'}` }),
      ]),
      el('div', {}, sortedViolations.map((v) => {
        const uInfo = getUrgencyInfo(v);
        const guideMatch = DATA.VIOLATION_GUIDES.find((g) => g.code === v.code);
        return el('article', { class: 'violation-item' }, [
          el('div', { style: 'display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;' }, [
            el('div', {}, [
              el('div', { class: 'stamp-row' }, [
                el('span', { class: `stamp ${v.agency === 'OSHA' ? 'stamp-osha' : 'stamp-epa'}`, text: v.agency }),
                el('span', { class: 'mono docket-note', text: `${v.code} · ${v.caseNumber}` }),
              ]),
              el('h3', { style: 'margin-top:6px;font-size:16px;', text: v.statuteTitle }),
            ]),
            el('div', { style: 'text-align:right;' }, [
              el('div', { class: `penalty-val${v.penaltyUsd >= 100000 ? ' penalty-major' : ''}`, style: 'font-size:18px;', text: v.penaltyUsd > 0 ? fmtCurrency(v.penaltyUsd) : 'See Release' }),
              el('div', { class: uInfo.cls, style: 'margin-top:4px;', text: `${v.severity} · ${uInfo.label}` }),
            ]),
          ]),
          el('p', { class: 'docket-body', style: 'margin-top:10px;', text: v.plainEnglishSummary }),
          el('div', { class: 'docket-action-box' }, [
            el('div', {}, [el('strong', { text: 'Required corrective action: ' }), v.requiredAction]),
            el('div', { class: 'docket-action-meta' }, [
              el('span', { class: 'mono', text: `Issued ${fmtDate(v.issuedDate)}${v.abatementDeadline ? ` · Abatement Due ${fmtDate(v.abatementDeadline)}` : ''}` }),
              guideMatch
                ? el('button', {
                    type: 'button',
                    class: 'btn-link',
                    onClick: () => {
                      state.guideQuery = guideMatch.code;
                      state.selectedGuideCode = guideMatch.code;
                      navigate('guides');
                    },
                    text: `Read ${guideMatch.code} Guide →`,
                  })
                : null,
            ]),
          ]),
        ]);
      })),
    ]);

    const freshnessCard = el('section', { class: 'panel panel-pad' }, [
      el('h2', { class: 'panel-title', text: 'Record Provenance' }),
      el('p', { class: 'panel-desc', text: 'Verified public agency metadata for this facility.' }),
      el('div', { class: 'kv-list' }, [
        el('div', { class: 'kv-row' }, [
          el('span', { class: 'kv-label', text: 'Source Feed' }),
          el('span', { class: 'kv-val', text: company.dataFreshness || (ags.includes('EPA') ? 'EPA ECHO (weekly)' : 'OSHA Public Record') }),
        ]),
        el('div', { class: 'kv-row' }, [
          el('span', { class: 'kv-label', text: 'Jurisdiction' }),
          stateSlug
            ? el('a', { class: 'kv-val', href: `/state/${stateSlug}`, text: `${company.stateName} (${company.state})` })
            : el('span', { class: 'kv-val', text: company.stateName }),
        ]),
        el('div', { class: 'kv-row' }, [
          el('span', { class: 'kv-label', text: 'Case / Registry' }),
          el('span', { class: 'kv-val mono', text: company.registryId || gov.inspectionNumber || topV.caseNumber || company.id }),
        ]),
        el('div', { class: 'kv-row' }, [
          el('span', { class: 'kv-label', text: 'Latest Filing' }),
          el('span', { class: 'kv-val mono', text: fmtDate(topV.issuedDate) }),
        ]),
      ]),
    ]);

    const drivers = deriveCompanyDrivers(company, sortedViolations);
    const driversCard = el('section', { class: 'panel panel-pad' }, [
      el('h2', { class: 'panel-title', text: 'Site Risk & Remediation Drivers' }),
      el('p', { class: 'panel-desc', text: `Derived directly from ${company.name}'s active citations.` }),
      el('ul', { class: 'driver-list' }, drivers.map((d) =>
        el('li', {}, [
          el('div', { class: 'driver-top' }, [
            el('span', { class: 'driver-kicker', text: d.kicker }),
            el('span', { class: 'driver-metric', text: d.metric }),
          ]),
          el('div', { class: 'driver-title', text: d.title }),
          el('p', { class: 'driver-detail', text: d.detail }),
          d.href && d.actionLabel
            ? el('a', { class: 'driver-action', href: d.href, text: d.actionLabel })
            : d.onAction && d.actionLabel
              ? el('button', { type: 'button', class: 'btn-link driver-action', style: 'text-align:left;', onClick: d.onAction, text: d.actionLabel })
              : null,
        ])
      )),
    ]);

    const sideCol = el('div', { style: 'display:flex;flex-direction:column;gap:16px;' }, [
      freshnessCard,
      driversCard,
    ]);

    return [
      backBtn,
      headerPanel,
      buildGovPanel(),
      buildDfrPanel(),
      el('div', { class: 'two-col' }, [citationsPanel, sideCol]),
    ].filter(Boolean);
  }

  function renderStates() {
    const map = new Map();
    state.companies.forEach((c) => {
      if (!map.has(c.state)) {
        map.set(c.state, { state: c.state, stateName: c.stateName, count: 0, citations: 0, osha: 0, epa: 0, total: 0, items: [] });
      }
      const s = map.get(c.state);
      s.count += 1;
      s.citations += c.violations.length;
      s.total += getTotalPenalty(c);
      s.items.push(c);
      c.violations.forEach((v) => {
        if (v.agency === 'OSHA') s.osha += v.penaltyUsd;
        else s.epa += v.penaltyUsd;
      });
    });

    const list = Array.from(map.values()).sort((a, b) => {
      if (state.stateSort === 'name') return a.stateName.localeCompare(b.stateName);
      if (state.stateSort === 'count') return b.count - a.count;
      return b.total - a.total;
    });

    const maxTotal = Math.max(1, ...list.map((s) => s.total));

    const header = el('div', { class: 'page-header' }, [
      el('div', {}, [
        el('h1', { class: 'page-title', text: 'State Summary Hubs' }),
        el('p', { class: 'page-subtitle', text: 'Compare OSHA and EPA penalty totals by state and download state-specific CSV packs.' }),
      ]),
      el('div', { class: 'segmented' }, [
        ['total', 'By Fines'], ['count', 'By Companies'], ['name', 'A–Z'],
      ].map(([id, label]) => el('button', {
        type: 'button',
        class: `seg-btn${state.stateSort === id ? ' active' : ''}`,
        onClick: () => { state.stateSort = id; render(); },
        text: label,
      }))),
    ]);

    const chart = el('section', { class: 'panel panel-pad' }, [
      el('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;flex-wrap:wrap;gap:8px;' }, [
        el('h2', { class: 'panel-title', text: 'OSHA vs EPA Penalty Split' }),
        el('div', { class: 'legend' }, [
          el('span', { class: 'legend-item' }, [el('span', { class: 'legend-swatch', style: 'background:#1d4ed8;' }), 'OSHA']),
          el('span', { class: 'legend-item' }, [el('span', { class: 'legend-swatch', style: 'background:#111827;' }), 'EPA']),
        ]),
      ]),
      el('div', { class: 'chart-grid' }, list.slice(0, 8).map((s) => {
        const oshaPct = (s.osha / maxTotal) * 100;
        const epaPct = (s.epa / maxTotal) * 100;
        return el('div', { class: 'bar-row' }, [
          el('span', { class: 'bar-label', text: `${s.stateName}` }),
          el('div', { class: 'bar-track' }, [
            el('div', { class: 'bar-osha', style: `width:${oshaPct}%`, title: `OSHA ${fmtCurrency(s.osha)}` }),
            el('div', { class: 'bar-epa', style: `width:${epaPct}%`, title: `EPA ${fmtCurrency(s.epa)}` }),
          ]),
          el('span', { class: 'bar-val', text: fmtCompact(s.total) }),
        ]);
      })),
    ]);

    const table = el('section', { class: 'panel' }, [
      el('div', { class: 'table-wrap' }, [
        el('table', {}, [
          el('thead', {}, [
            el('tr', {}, [
              el('th', { text: 'State' }),
              el('th', { class: 'right', text: 'Companies' }),
              el('th', { class: 'right', text: 'OSHA Fines' }),
              el('th', { class: 'right', text: 'EPA Fines' }),
              el('th', { class: 'right', text: 'Total' }),
              el('th', { class: 'right', text: 'Actions' }),
            ]),
          ]),
          el('tbody', {}, list.map((s) => el('tr', {}, [
            el('td', {}, [el('strong', { text: s.stateName }), el('span', { class: 'mono docket-note', style: 'margin-left:8px;', text: s.state })]),
            el('td', { class: 'right mono', text: `${s.count} (${s.citations})` }),
            el('td', { class: 'right mono', text: fmtCurrency(s.osha) }),
            el('td', { class: 'right mono', text: fmtCurrency(s.epa) }),
            el('td', { class: 'right mono', style: 'font-weight:600;', text: fmtCurrency(s.total) }),
            el('td', { class: 'right' }, [
              el('button', {
                type: 'button',
                class: 'btn btn-secondary btn-sm',
                style: 'margin-right:6px;',
                onClick: () => exportCsv(s.items, `penaltyindex-${s.state.toLowerCase()}-pack.csv`, false),
                text: 'CSV',
              }),
              el('a', {
                href: `/state/${s.stateName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`,
                class: 'btn-link',
                style: 'margin-right:10px;',
                text: 'State page',
              }),
              el('button', {
                type: 'button',
                class: 'btn-link',
                onClick: () => { state.filters.state = s.state; navigate('overview'); },
                text: 'Filter →',
              }),
            ]),
          ]))),
        ]),
      ]),
    ]);

    return [header, chart, table];
  }

  function renderGuides() {
    const q = state.guideQuery.trim().toLowerCase();
    const guides = DATA.VIOLATION_GUIDES.filter((g) => {
      if (state.guideAgency !== 'ALL' && g.agency !== state.guideAgency) return false;
      if (!q) return true;
      return `${g.code} ${g.title} ${g.plainEnglishExplanation} ${g.topIndustries.join(' ')}`.toLowerCase().includes(q);
    });
    const active = guides.find((g) => g.code === state.selectedGuideCode) || guides[0] || null;

    const header = el('div', { class: 'page-header' }, [
      el('div', {}, [
        el('h1', { class: 'page-title', text: 'Violation Code Guides' }),
        el('p', { class: 'page-subtitle', text: 'Plain-English reference for high-urgency OSHA 29 CFR standards and EPA statutes.' }),
      ]),
    ]);

    const toolbar = el('div', { class: 'filter-row' }, [
      el('input', {
        type: 'text',
        class: 'input search-input',
        value: state.guideQuery,
        placeholder: 'Search CFR code or statute...',
        onInput: (e) => { state.guideQuery = e.target.value; render(); },
      }),
      el('div', { class: 'segmented' }, ['ALL', 'OSHA', 'EPA'].map((ag) => el('button', {
        type: 'button',
        class: `seg-btn${state.guideAgency === ag ? ' active' : ''}`,
        onClick: () => { state.guideAgency = ag; render(); },
        text: ag === 'ALL' ? 'All Codes' : ag,
      }))),
    ]);

    const leftList = el('div', { class: 'panel' },
      guides.length === 0
        ? [el('div', { class: 'empty-state', text: 'No matching violation codes.' })]
        : guides.map((g) => {
            const count = state.companies.filter((c) => c.violations.some((v) => v.code === g.code)).length;
            return el('button', {
              type: 'button',
              class: `list-btn${active && active.code === g.code ? ' active' : ''}`,
              onClick: () => { state.selectedGuideCode = g.code; render(); },
            }, [
              el('div', { style: 'display:flex;justify-content:space-between;font-size:12px;' }, [
                el('span', { class: 'mono list-code', style: 'font-weight:700;', text: g.code }),
                el('span', { class: 'docket-note mono', text: `${g.agency} · ${count} cited` }),
              ]),
              el('div', { style: 'margin-top:4px;font-weight:700;', text: g.shortTitle }),
              el('div', { class: 'mono docket-note', style: 'margin-top:2px;', text: g.typicalFineRange }),
            ]);
          })
    );

    const detail = active
      ? el('section', { class: 'panel panel-pad', style: 'display:flex;flex-direction:column;gap:16px;' }, [
          el('div', { class: 'guide-head' }, [
            el('div', {}, [
              el('div', { class: 'mono docket-note', text: `${active.agency} · ${active.code}` }),
              el('h2', { style: 'margin-top:4px;font-size:20px;', text: active.title }),
            ]),
            el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;' }, [
              el('a', {
                href: `/code/${active.code.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`,
                class: 'btn btn-secondary',
                style: 'text-decoration:none;',
                text: 'Direct Link',
              }),
              el('button', {
                type: 'button',
                class: 'btn btn-primary',
                onClick: () => { state.filters.codeFilter = active.code; navigate('overview'); },
                text: 'View cited companies',
              }),
            ]),
          ]),
          el('div', { class: 'form-two' }, [
            el('div', { class: 'docket-stat-box' }, [
              el('div', { class: 'kpi-label', text: 'Typical Fine Range' }),
              el('div', { class: 'mono', style: 'margin-top:4px;font-weight:700;', text: active.typicalFineRange }),
            ]),
            el('div', { class: 'docket-stat-box' }, [
              el('div', { class: 'kpi-label', text: 'Typical Abatement Window' }),
              el('div', { class: 'mono', style: 'margin-top:4px;font-weight:700;', text: active.typicalAbatementWindow }),
            ]),
          ]),
          el('div', {}, [
            el('h3', { style: 'font-size:14px;margin-bottom:6px;', text: 'Plain-English Explanation' }),
            el('p', { class: 'docket-body', text: active.plainEnglishExplanation }),
          ]),
          el('div', {}, [
            el('h3', { style: 'font-size:14px;margin-bottom:6px;', text: 'Common Inspection Triggers' }),
            el('ul', { class: 'clean-list' }, active.commonTriggers.map((t) => el('li', { text: t }))),
          ]),
          el('div', { class: 'docket-divider-top docket-note' }, [
            el('strong', { text: 'Primary buyers: ' }),
            active.primaryBuyers.join(' · '),
          ]),
        ])
      : el('section', { class: 'panel panel-pad', text: 'Select a violation code to view details.' });

    return [header, toolbar, el('div', { class: 'master-detail' }, [leftList, detail])];
  }

  function matchAlertRule(rule) {
    return state.companies.filter((c) => {
      if (rule.state !== 'ALL' && c.state !== rule.state) return false;
      if (rule.industry !== 'ALL' && c.industry !== rule.industry) return false;
      if (getTotalPenalty(c) < rule.minPenalty) return false;
      const ags = getAgencies(c);
      if (rule.agency === 'OSHA' && !ags.includes('OSHA')) return false;
      if (rule.agency === 'EPA' && !ags.includes('EPA')) return false;
      if (rule.agency === 'BOTH' && ags.length < 2) return false;
      return true;
    });
  }

  function renderAlerts() {
    const header = el('div', { class: 'page-header' }, [
      el('div', {}, [
        el('h1', { class: 'page-title', text: 'Saved Filters & Free CSV Export' }),
        el('p', { class: 'page-subtitle', text: 'All saved filters stay privately on your device with instant, free CSV downloads. No login or subscription needed.' }),
      ]),
      el('div', { class: 'segmented' }, [
        el('button', { type: 'button', class: `seg-btn${state.alertsTab === 'alerts' ? ' active' : ''}`, onClick: () => { state.alertsTab = 'alerts'; render(); }, text: 'Saved Filters' }),
        el('button', { type: 'button', class: `seg-btn${state.alertsTab === 'packs' ? ' active' : ''}`, onClick: () => { state.alertsTab = 'packs'; render(); }, text: 'CSV Builder' }),
      ]),
    ]);

    if (state.alertsTab === 'packs') {
      const indList = Array.from(new Set(state.companies.map((c) => c.industry))).sort();
      const stList = Array.from(new Map(state.companies.map((c) => [c.state, c.stateName])).entries()).sort();
      const matches = matchAlertRule({
        state: state.packState,
        industry: state.packIndustry,
        agency: 'ALL',
        minPenalty: state.packMinPenalty,
      });

      const packPanel = el('section', { class: 'panel panel-pad', style: 'display:flex;flex-direction:column;gap:16px;' }, [
        el('div', {}, [
          el('label', { class: 'field-label', text: 'State Hub' }),
          el('div', { class: 'inline-rail', role: 'group', 'aria-label': 'Pack state hub' }, [
            el('button', {
              type: 'button',
              class: `inline-chip${state.packState === 'ALL' ? ' active' : ''}`,
              onClick: () => { state.packState = 'ALL'; render(); },
              text: 'All States',
            }),
            ...stList.map(([c, n]) => el('button', {
              type: 'button',
              class: `inline-chip${state.packState === c ? ' active' : ''}`,
              onClick: () => { state.packState = c; render(); },
              text: `${c} · ${n}`,
            })),
          ]),
        ]),
        el('div', {}, [
          el('label', { class: 'field-label', text: 'Industry' }),
          el('div', { class: 'inline-rail', role: 'group', 'aria-label': 'Pack industry' }, [
            el('button', {
              type: 'button',
              class: `inline-chip${state.packIndustry === 'ALL' ? ' active' : ''}`,
              onClick: () => { state.packIndustry = 'ALL'; render(); },
              text: 'All Industries',
            }),
            ...indList.map((ind) => el('button', {
              type: 'button',
              class: `inline-chip${state.packIndustry === ind ? ' active' : ''}`,
              onClick: () => { state.packIndustry = ind; render(); },
              text: ind,
            })),
          ]),
        ]),
        el('div', {}, [
          el('label', { class: 'field-label', text: 'Minimum Penalty' }),
          el('div', { class: 'segmented', role: 'group', 'aria-label': 'Pack minimum penalty' }, [
            [0, 'Any Amount'], [5000, '$5,000+'], [15000, '$15,000+'], [40000, '$40,000+'],
          ].map(([v, l]) => el('button', {
            type: 'button',
            class: `seg-btn${state.packMinPenalty === v ? ' active' : ''}`,
            onClick: () => { state.packMinPenalty = v; render(); },
            text: l,
          }))),
        ]),
        el('div', { class: 'docket-divider-top', style: 'padding-top:16px;align-items:center;' }, [
          el('div', {}, [
            el('div', { style: 'font-weight:700;', text: `${matches.length} matching company record(s) ready` }),
            el('div', { class: 'docket-note', style: 'margin-top:2px;', text: 'Free, unlimited CSV downloads straight from your browser.' }),
          ]),
          el('button', {
            type: 'button',
            class: 'btn btn-primary',
            disabled: matches.length === 0,
            onClick: () => exportCsv(matches, `penaltyindex-${state.packState.toLowerCase()}.csv`, false),
            text: 'Download Free CSV',
          }),
        ]),
      ]);
      return [header, packPanel];
    }

    const nameIn = el('input', { type: 'text', class: 'input', placeholder: 'e.g., Texas Manufacturing $25k+' });
    const buildNewRuleStateButtons = () => {
      const nsq = state.newRuleStateQuery.trim().toLowerCase();
      const base = [['ALL', 'All States'], ...DATA.US_STATES];
      const matches = base.filter(([code, label]) =>
        !nsq || code.toLowerCase().includes(nsq) || label.toLowerCase().includes(nsq)
      );
      return matches.map(([c, n]) => el('button', {
        type: 'button',
        class: `inline-chip${state.newRuleState === c ? ' active' : ''}`,
        onClick: () => { state.newRuleState = c; render(); },
        text: c === 'ALL' ? 'All States' : `${c} · ${n}`,
      }));
    };

    const form = el('form', {
      class: 'panel panel-pad form-stack',
      onSubmit: (e) => {
        e.preventDefault();
        const rule = {
          id: `al-${Date.now()}`,
          name: nameIn.value.trim() || `${state.newRuleState} ${state.newRuleAgency} ${fmtCurrency(state.newRuleMinPenalty)}+`,
          email: '',
          state: state.newRuleState,
          industry: 'ALL',
          agency: state.newRuleAgency,
          minPenalty: state.newRuleMinPenalty,
          active: true,
        };
        state.alerts = [rule, ...state.alerts];
        state.previewRuleId = rule.id;
        saveStorage(ALERTS_KEY, state.alerts);
        render();
      },
    }, [
      el('h2', { class: 'panel-title', text: 'Save a Custom Filter' }),
      el('div', {}, [el('label', { class: 'field-label', text: 'Filter Name' }), nameIn]),
      el('div', {}, [
        el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;flex-wrap:wrap;' }, [
          el('label', { class: 'field-label', style: 'margin-bottom:0;', text: `State (${state.newRuleState})` }),
          el('input', {
            type: 'text',
            class: 'input state-find-input',
            value: state.newRuleStateQuery,
            placeholder: 'Find state…',
            onInput: (e) => {
              state.newRuleStateQuery = e.target.value;
              const rail = document.getElementById('rule-state-rail');
              if (rail) rail.replaceChildren(...buildNewRuleStateButtons());
            },
          }),
        ]),
        el('div', { id: 'rule-state-rail', class: 'inline-rail' }, buildNewRuleStateButtons()),
      ]),
      el('div', {}, [
        el('label', { class: 'field-label', text: 'Agency' }),
        el('div', { class: 'segmented' }, [
          ['ALL', 'All'], ['OSHA', 'OSHA'], ['EPA', 'EPA'], ['BOTH', 'Both'],
        ].map(([val, label]) => el('button', {
          type: 'button',
          class: `seg-btn${state.newRuleAgency === val ? ' active' : ''}`,
          onClick: () => { state.newRuleAgency = val; render(); },
          text: label,
        }))),
      ]),
      el('div', {}, [
        el('label', { class: 'field-label', text: 'Minimum Penalty' }),
        el('div', { class: 'segmented' }, [
          [5000, '$5,000+'], [15000, '$15,000+'], [40000, '$40,000+'], [75000, '$75,000+'],
        ].map(([v, l]) => el('button', {
          type: 'button',
          class: `seg-btn${state.newRuleMinPenalty === v ? ' active' : ''}`,
          onClick: () => { state.newRuleMinPenalty = v; render(); },
          text: l,
        }))),
      ]),
      el('button', { type: 'submit', class: 'btn btn-primary', text: 'Save Filter on Device' }),
    ]);

    const activeRule = state.alerts.find((a) => a.id === state.previewRuleId) || state.alerts[0] || null;
    const savedList = el('section', { class: 'panel' }, [
      el('div', { class: 'panel-head' }, [el('h2', { class: 'panel-title', text: `Saved Alert Rules (${state.alerts.length})` })]),
      state.alerts.length === 0
        ? el('div', { class: 'empty-state', text: 'No alerts saved yet.' })
        : el('div', {}, state.alerts.map((r) => {
            const count = matchAlertRule(r).length;
            return el('div', {
              class: `list-btn${activeRule && activeRule.id === r.id ? ' active' : ''}`,
              onClick: () => { state.previewRuleId = r.id; render(); },
            }, [
              el('div', { style: 'display:flex;justify-content:space-between;gap:8px;align-items:flex-start;' }, [
                el('div', {}, [
                  el('div', { style: 'font-weight:700;', text: r.name }),
                  el('div', { class: 'docket-note mono', text: `${r.state} · ${r.agency} · ${fmtCurrency(r.minPenalty)}+ · ${count} matches` }),
                ]),
                el('button', {
                  type: 'button',
                  class: 'btn btn-secondary btn-sm',
                  onClick: (e) => {
                    e.stopPropagation();
                    state.alerts = state.alerts.filter((x) => x.id !== r.id);
                    saveStorage(ALERTS_KEY, state.alerts);
                    render();
                  },
                  text: 'Delete',
                }),
              ]),
            ]);
          })),
    ]);

    const matches = activeRule ? matchAlertRule(activeRule) : [];
    const previewPanel = el('section', { class: 'panel' }, [
      el('div', { class: 'panel-head' }, [
        el('div', {}, [
          el('h2', { class: 'panel-title', text: 'Matching Records' }),
          el('p', { class: 'panel-desc', text: activeRule ? `${activeRule.name} — saved privately on this device` : 'Select a saved filter' }),
        ]),
        activeRule
          ? el('button', {
              type: 'button',
              class: 'btn btn-secondary btn-sm',
              disabled: matches.length === 0,
              onClick: () => exportCsv(matches, `penaltyindex-${activeRule.state.toLowerCase()}.csv`, false),
              text: 'Export Matches',
            })
          : null,
      ]),
      el('div', { class: 'panel-pad' },
        !activeRule
          ? [el('p', { class: 'docket-note', text: 'Create an alert rule to preview matching leads.' })]
          : matches.length === 0
            ? [el('p', { class: 'docket-note', text: 'No current records match this filter.' })]
            : matches.map((c) => {
                const top = getUrgentViolation(c);
                const pen = getTotalPenalty(c);
                return el('div', { class: 'alert-match-row' }, [
                  el('div', { style: 'display:flex;justify-content:space-between;gap:12px;' }, [
                    c.slug
                      ? el('a', {
                          href: `/company/${c.slug}`,
                          class: 'btn-link',
                          style: 'font-size:14px;',
                          text: c.name,
                        })
                      : el('button', {
                          type: 'button',
                          class: 'btn-link',
                          style: 'font-size:14px;',
                          onClick: () => { state.selectedCompanyId = c.id; navigate('profile'); },
                          text: c.name,
                        }),
                    el('span', { class: `penalty-val${pen >= 100000 ? ' penalty-major' : ''}`, text: fmtCurrency(pen) }),
                  ]),
                  el('div', { class: 'docket-note mono', style: 'margin-top:3px;', text: `${c.city ? `${c.city}, ` : ''}${c.state} · ${getAgencies(c).join(' + ')} · ${c.industry}` }),
                  el('p', { class: 'docket-body', style: 'margin-top:4px;', text: top.plainEnglishSummary }),
                ]);
              })
      ),
    ]);

    return [header, el('div', { class: 'master-detail' }, [el('div', { style: 'display:flex;flex-direction:column;gap:16px;' }, [form, savedList]), previewPanel])];
  }

  function renderWatchlist() {
    const saved = state.companies.filter((c) => state.watchlistIds.includes(c.id));
    const header = el('div', { class: 'page-header' }, [
      el('div', {}, [
        el('h1', { class: 'page-title', text: 'Saved Watchlist' }),
        el('p', { class: 'page-subtitle', text: 'Bookmarked companies saved privately on this device.' }),
      ]),
      saved.length > 0
        ? el('button', { type: 'button', class: 'btn btn-secondary', onClick: () => exportCsv(saved, 'penaltyindex-watchlist.csv', false), text: 'Export Watchlist CSV' })
        : null,
    ]);

    if (saved.length === 0) {
      return [header, el('section', { class: 'panel empty-state' }, [
        el('h3', { text: 'Your watchlist is empty' }),
        el('p', { text: 'Click “Save” on any company in the Lead Feed to track it here.' }),
      ])];
    }

    return [header, el('section', { class: 'panel' }, buildLeadTable(saved))];
  }

  function renderSources() {
    const csvInput = el('input', {
      type: 'file',
      accept: '.csv,text/csv',
      class: 'file-input-hidden',
      onChange: (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => importRealCsvText(String(reader.result || ''), file.name);
        reader.readAsText(file);
        e.target.value = '';
      },
    });

    return [
      el('div', { class: 'page-header' }, [
        el('div', {}, [
          el('h1', { class: 'page-title', text: 'Data Sources & Transparency' }),
          el('p', { class: 'page-subtitle', text: 'PenaltyIndex is 100% free with no logins, accounts, or paywalls. Every record traces directly to public EPA and OSHA sources.' }),
        ]),
        el('a', { href: '/sources', class: 'btn btn-secondary', style: 'text-decoration:none;', text: 'Open Full Legal Page' }),
      ]),
      el('section', { class: 'panel panel-pad' }, [
        el('h2', { class: 'panel-title', style: 'margin-bottom:12px;', text: 'Active Sources & Refresh Schedules' }),
        el('div', { class: 'info-grid-3' }, [
          el('div', {}, [
            el('strong', { text: 'EPA ECHO' }),
            el('p', { class: 'panel-desc', style: 'margin-top:4px;font-size:13px;', text: 'Official US Environmental Protection Agency facility penalties across all 50 states from echodata.epa.gov. Refreshes weekly. Public domain.' }),
          ]),
          el('div', {}, [
            el('strong', { text: 'OSHA Live Releases' }),
            el('p', { class: 'panel-desc', style: 'margin-top:4px;font-size:13px;', text: 'Official major willful and repeat enforcement actions from osha.gov/news/newsreleases. Refreshes as published. Public domain.' }),
          ]),
          el('div', {}, [
            el('strong', { text: 'OSHA Small/Mid & Repeat Fines' }),
            el('p', { class: 'panel-desc', style: 'margin-top:4px;font-size:13px;', text: 'Recent $350–$25K+ fines (2,500 rows, Dec 28, 2026) and repeat cases (200 rows, Dec 26, 2026) via SpecStreamAI under CC BY 4.0. Periodic snapshots.' }),
          ]),
        ]),
      ]),
      el('div', { class: 'form-two' }, [
        el('section', { class: 'panel panel-pad' }, [
          el('h2', { class: 'panel-title', style: 'margin-bottom:6px;', text: 'Privacy & Local Storage' }),
          el('p', { class: 'docket-body', text: 'No account or server database is used. Saved watchlists and custom filters remain privately inside your own browser on this device.' }),
        ]),
        el('section', { class: 'panel panel-pad' }, [
          el('h2', { class: 'panel-title', style: 'margin-bottom:6px;', text: 'Optional Local CSV Viewer' }),
          el('p', { class: 'docket-body', style: 'margin-bottom:10px;', text: 'Have your own EPA or OSHA CSV file? View and filter it privately in your browser without uploading it anywhere.' }),
          el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onClick: () => csvInput.click(), text: 'Open Local CSV' }),
          csvInput,
        ]),
      ]),
      el('section', { class: 'panel panel-pad' }, [
        el('h2', { class: 'panel-title', style: 'margin-bottom:6px;', text: 'Public Records Disclaimer' }),
        el('p', { class: 'docket-body', text: 'Enforcement citations may be contested, reduced, settled, or vacated after initial publication. Always verify the current status on the linked official epa.gov or osha.gov page before making legal, insurance, or business decisions.' }),
      ]),
    ];
  }

  function buildAppBreadcrumb(currentLabel, selectedCo) {
    const items = [
      el('li', {}, [el('button', { type: 'button', onClick: () => navigate('overview'), text: 'Home' })]),
    ];
    if (state.view === 'profile' && selectedCo) {
      items.push(
        el('li', {}, [el('button', { type: 'button', onClick: () => navigate('overview'), text: 'Lead Feed' })]),
        el('li', {}, [el('span', { 'aria-current': 'page', text: selectedCo.name })])
      );
    } else {
      items.push(el('li', {}, [el('span', { 'aria-current': 'page', text: currentLabel })]));
    }
    return el('nav', { class: 'breadcrumb-bar', 'aria-label': 'Breadcrumb' }, [
      el('ol', { class: 'breadcrumb-list' }, items),
    ]);
  }

  // --- Main Render ---
  function render() {
    const main = document.getElementById('app-main');
    const crumb = document.getElementById('crumb-current');
    const sourceLabel = document.getElementById('data-source-label');
    const alertCount = document.getElementById('nav-alert-count');
    const watchCount = document.getElementById('nav-watchlist-count');

    alertCount.textContent = String(state.alerts.filter((a) => a.active).length);
    watchCount.textContent = String(state.watchlistIds.length);
    sourceLabel.textContent = state.dataLabel;

    document.querySelectorAll('#sidebar-nav .nav-item').forEach((btn) => {
      const target = btn.getAttribute('data-view');
      const active = target === state.view || (state.view === 'profile' && target === 'overview');
      btn.classList.toggle('active', active);
    });

    const selectedCo = state.companies.find((c) => c.id === state.selectedCompanyId);
    const crumbMap = {
      overview: 'Lead Feed',
      profile: selectedCo ? selectedCo.name : 'Company Profile',
      states: 'State Hubs',
      guides: 'Code Guides',
      alerts: 'Saved Filters & CSV',
      watchlist: 'Watchlist',
      sources: 'Data Sources',
    };
    const currentLabel = crumbMap[state.view] || 'Lead Feed';
    crumb.textContent = currentLabel;
    document.title = state.view === 'overview'
      ? '2027 EPA & OSHA Violation Lookup (Free) | PenaltyIndex'
      : `${currentLabel.slice(0, 42)} | PenaltyIndex`;

    let nodes = [];
    if (state.view === 'overview') nodes = renderOverview();
    else if (state.view === 'profile') nodes = renderProfile();
    else if (state.view === 'states') nodes = renderStates();
    else if (state.view === 'guides') nodes = renderGuides();
    else if (state.view === 'alerts') nodes = renderAlerts();
    else if (state.view === 'watchlist') nodes = renderWatchlist();
    else if (state.view === 'sources') nodes = renderSources();

    main.replaceChildren(buildAppBreadcrumb(currentLabel, selectedCo), ...nodes.filter(Boolean));
  }

  // Wire static shell controls
  document.getElementById('brand-home-btn').addEventListener('click', () => navigate('overview'));
  document.getElementById('crumb-home-btn').addEventListener('click', () => navigate('overview'));
  document.getElementById('top-export-btn').addEventListener('click', () => {
    exportCsv(getFilteredCompanies(), 'penaltyindex-filtered-leads.csv', false);
  });
  document.querySelectorAll('#sidebar-nav .nav-item').forEach((btn) => {
    btn.addEventListener('click', () => navigate(btn.getAttribute('data-view')));
  });
  document.getElementById('mobile-menu-btn').addEventListener('click', () => {
    document.getElementById('sidebar').classList.add('open');
    document.getElementById('mobile-backdrop').hidden = false;
  });
  document.getElementById('mobile-close-btn').addEventListener('click', closeMobileSidebar);
  document.getElementById('mobile-backdrop').addEventListener('click', closeMobileSidebar);

  // Check source availability & auto-load EPA ECHO + 3-layer OSHA (supports ?state=XX&minPenalty=N from SEO pages)
  async function init() {
    const params = new URLSearchParams(window.location.search);
    const qsState = (params.get('state') || '').trim().toUpperCase();
    if (STATE_NAME_MAP.has(qsState)) state.liveState = qsState;
    const qsMin = Number(params.get('minPenalty') || 0);
    if ([0, 10000, 25000, 100000].includes(qsMin)) state.liveMinPenalty = qsMin;
    const qsTab = (params.get('source') || '').trim().toLowerCase();
    if (['combined', 'epa', 'small', 'osha'].includes(qsTab)) state.sourceTab = qsTab;
    render();
    try {
      const sResp = await fetch('/api/status');
      if (sResp.ok) {
        const status = await sResp.json();
        state.oshaEnabled = Boolean(status?.oshaApiEnabled);
      }
    } catch (_e) {
      // Ignore status check error
    }
    await refreshActiveSource();
  }

  init();
})();
