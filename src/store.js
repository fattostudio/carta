// Simple shared state via localStorage + custom events
// So sidebar, pages, and digest view all stay in sync

const KEYS = {
  digests: 'carta-digests',
  sources: 'carta-sources',
  sourcesDisabled: 'carta-sources-disabled',
  sourcesPending: 'carta-sources-pending',
  summaries: 'carta-summaries',
  template: 'carta-template',
  design: 'carta-design',
  triggers: 'carta-triggers',
  onboarded: 'carta-onboarded',
  weekStart: 'carta-week-start',
  digestsVersion: 'carta-digests-version',
};

// ── Digest storage ───────────────────────────────────────────────────────────
// Digests hold every issue's full text, which outgrows localStorage's ~5 MB.
// They live in IndexedDB instead, behind an in-memory copy so reads stay
// synchronous. initStore() must finish before the app renders.
const DB_NAME = 'carta';
const DB_STORE = 'kv';
let digestCache = [];
let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function dbRequest(mode, run) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, mode);
    const req = run(tx.objectStore(DB_STORE));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function writeDigests(digests) {
  await dbRequest('readwrite', s => s.put(digests, KEYS.digests));
  digestCache = digests;
}

// Loads digests, moving them out of localStorage the first time. The
// localStorage copy is removed only once the IndexedDB copy is safely written.
export async function initStore() {
  try {
    const stored = await dbRequest('readonly', s => s.get(KEYS.digests));
    const legacy = localStorage.getItem(KEYS.digests);
    if (stored) {
      digestCache = stored;
    } else if (legacy) {
      await writeDigests(JSON.parse(legacy));
    }
    if (legacy) localStorage.removeItem(KEYS.digests);
    // Ask the browser not to clear Carta's storage when disk space runs low.
    navigator.storage?.persist?.().catch(() => {});
  } catch (err) {
    // No IndexedDB (some private windows): fall back to localStorage.
    console.error('Carta: IndexedDB unavailable, using localStorage', err);
    digestCache = JSON.parse(localStorage.getItem(KEYS.digests) || '[]');
    dbPromise = Promise.reject(err);
    dbPromise.catch(() => {});
  }
  migrateDigests();
}

// A copy, so callers can change it freely before saving.
export function getDigests() {
  return structuredClone(digestCache);
}

// Resolves once the digests are stored; rejects if the browser refuses.
export async function saveDigests(digests) {
  try {
    await writeDigests(structuredClone(digests));
  } catch {
    // IndexedDB unavailable: localStorage, which throws if it's full.
    localStorage.setItem(KEYS.digests, JSON.stringify(digests));
    digestCache = structuredClone(digests);
  } finally {
    dispatch('digests');
  }
}

// ── Digest curation ──────────────────────────────────────────────────────────
// A digest carries `excludedIds` — newsletter ids the reader has toggled off in
// the pre-read curation step. Every surface that renders a digest (the reader,
// the print portals, the offline HTML) reads through `includedNewsletters` so
// the exclusions apply everywhere without touching the stored newsletter list.
export function includedNewsletters(digest) {
  if (!digest) return [];
  const excluded = new Set(digest.excludedIds || []);
  return digest.newsletters.filter(nl => !excluded.has(nl.id));
}

export function setDigestExclusions(digestId, excludedIds) {
  const digests = getDigests();
  const digest = digests.find(d => String(d.id) === String(digestId));
  if (!digest) return;
  digest.excludedIds = excludedIds;
  saveDigests(digests).catch(err => console.error('Carta: could not save', err));
}

// ── Newsletter summaries ─────────────────────────────────────────────────────
// One-sentence blurbs keyed by newsletter id (the Gmail message id, stable
// across digests) so a given issue is only ever summarised — and paid for —
// once, however many digests it lands in.
export function getSummaries() {
  return JSON.parse(localStorage.getItem(KEYS.summaries) || '{}');
}

export function mergeSummaries(partial) {
  const next = { ...getSummaries(), ...partial };
  localStorage.setItem(KEYS.summaries, JSON.stringify(next));
  dispatch('summaries');
  return next;
}

export function getSources() {
  return JSON.parse(localStorage.getItem(KEYS.sources) || '[]');
}

export function saveSources(sources) {
  localStorage.setItem(KEYS.sources, JSON.stringify(sources));
  dispatch('sources');
}

export function getDisabledSources() {
  return JSON.parse(localStorage.getItem(KEYS.sourcesDisabled) || '[]');
}

// Detected senders minus the ones toggled off — the allowlist passed to the
// server once the user has reviewed their sources. Empty until the first sync.
export function getEnabledSourceEmails() {
  const disabled = getDisabledSources();
  return getSources().map(s => s.email).filter(email => !disabled.includes(email));
}

export function saveDisabledSources(disabled) {
  localStorage.setItem(KEYS.sourcesDisabled, JSON.stringify(disabled));
  dispatch('sources');
}

// ── Pending (newly detected) sources ────────────────────────────────────────
// Once a reviewed allowlist exists, a fetch only pulls known senders. Each
// fetch also runs a cheap auto-detect pass; any sender it turns up that isn't
// reviewed or disabled lands here for the reader to add or ignore on Sources —
// a newly-subscribed newsletter is surfaced, never folded into a digest
// silently.
export function getPendingSources() {
  return JSON.parse(localStorage.getItem(KEYS.sourcesPending) || '[]');
}

// Fold a detection result into the pending list: skip anything already known or
// explicitly disabled, union the rest, and keep a running issue count.
export function mergePendingSources(detected = []) {
  const known = new Set(getSources().map(s => s.email));
  const disabled = new Set(getDisabledSources());
  const byEmail = new Map(getPendingSources().map(s => [s.email, { ...s }]));

  for (const d of detected) {
    if (!d.email || known.has(d.email) || disabled.has(d.email)) continue;
    const existing = byEmail.get(d.email);
    if (existing) existing.count = (existing.count || 0) + (d.count || 0);
    else byEmail.set(d.email, { name: d.name || d.email, email: d.email, count: d.count || 0 });
  }

  const next = [...byEmail.values()].sort((a, b) => (b.count || 0) - (a.count || 0));
  localStorage.setItem(KEYS.sourcesPending, JSON.stringify(next));
  dispatch('sources');
  return next;
}

// Reader accepted a detected sender: into the reviewed list (enabled by
// default, since the disabled list is opt-out) and out of pending.
export function acceptPendingSource(email) {
  const hit = getPendingSources().find(s => s.email === email);
  if (!hit) return;
  const sources = getSources();
  if (!sources.some(s => s.email === email)) {
    sources.push({ name: hit.name, email: hit.email, count: hit.count });
    localStorage.setItem(KEYS.sources, JSON.stringify(sources));
  }
  localStorage.setItem(KEYS.sourcesPending, JSON.stringify(getPendingSources().filter(s => s.email !== email)));
  dispatch('sources');
}

// Reader dismissed a detected sender: onto the disabled list so it isn't
// flagged again, and out of pending.
export function ignorePendingSource(email) {
  const disabled = getDisabledSources();
  if (!disabled.includes(email)) {
    localStorage.setItem(KEYS.sourcesDisabled, JSON.stringify([...disabled, email]));
  }
  localStorage.setItem(KEYS.sourcesPending, JSON.stringify(getPendingSources().filter(s => s.email !== email)));
  dispatch('sources');
}

export function getTemplate() {
  return localStorage.getItem(KEYS.template) || 'standard';
}

export function saveTemplate(id) {
  localStorage.setItem(KEYS.template, id);
  dispatch('design');
}

export function getDesign() {
  const defaults = {
    paper: '#ffffff',
    ink: '#111111',
    accent: '#888888',
    displayFont: 'Helvetica Neue',
    bodyFont: 'Georgia',
    layout: 'One article per page',
    paperSize: 'A4',
    orientation: 'Portrait',
    coverPage: true,
    images: true,
    pageNums: true,
    printFormat: 'Normal',
  };
  const stored = JSON.parse(localStorage.getItem(KEYS.design) || '{}');
  return { ...defaults, ...stored };
}

export function saveDesign(design) {
  localStorage.setItem(KEYS.design, JSON.stringify(design));
  dispatch('design');
}

export function getTriggers() {
  return JSON.parse(localStorage.getItem(KEYS.triggers) || JSON.stringify({ days: 7, count: 10 }));
}

export function saveTriggers(triggers) {
  localStorage.setItem(KEYS.triggers, JSON.stringify(triggers));
  dispatch('triggers');
}

// Simple pub/sub via window events
function dispatch(key) {
  window.dispatchEvent(new CustomEvent('carta:update', { detail: { key } }));
}

export function subscribe(fn) {
  window.addEventListener('carta:update', fn);
  return () => window.removeEventListener('carta:update', fn);
}

// ── Week utilities ─────────────────────────────────────────────────────────────
// Which weekday a digest week begins on (0 = Sunday … 6 = Saturday). Default
// Saturday: weeks run Sat → Fri, so a digest you print Friday afternoon holds
// the whole week and newsletters that land over the weekend roll into next
// week's edition rather than one you've already printed.
export function getWeekStartDay() {
  const v = parseInt(localStorage.getItem(KEYS.weekStart), 10);
  return Number.isInteger(v) && v >= 0 && v <= 6 ? v : 6;
}

export function saveWeekStartDay(day) {
  localStorage.setItem(KEYS.weekStart, String(day));
  rebucketDigests(); // re-file existing issues on the new boundary
  dispatch('weekStart');
}

// Midnight on the week-start day on or before `date`.
export function getWeekStart(date = new Date(), startDay = getWeekStartDay()) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  const back = (d.getDay() - startDay + 7) % 7;
  d.setDate(d.getDate() - back);
  return d;
}

// The week key is the start date itself (YYYY-MM-DD) — sorts chronologically as
// a plain string and needs no year-boundary special-casing.
export function getWeekKey(date = new Date()) {
  const s = getWeekStart(date);
  return `${s.getFullYear()}-${String(s.getMonth() + 1).padStart(2, '0')}-${String(s.getDate()).padStart(2, '0')}`;
}

export function weekLabel(weekKey) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(weekKey)) {
    const [y, m, d] = weekKey.split('-').map(Number);
    return `Week of ${new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}`;
  }
  // Legacy YYYY-Www keys (pre week-start migration).
  const [year, w] = weekKey.split('-W');
  const jan1 = new Date(parseInt(year), 0, 1);
  const monday = new Date(jan1);
  monday.setDate(jan1.getDate() + (parseInt(w) - 1) * 7 - (jan1.getDay() || 7) + 1);
  return `Week of ${monday.toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}`;
}

// Re-file every stored newsletter into digests keyed by the current week-start
// boundary. Runs on the one-time key migration and whenever the start day
// changes. Merges issues that now share a week, dedupes by newsletter id, and
// carries each issue's curation (excludedIds) across.
export function rebucketDigests() {
  const digests = getDigests();
  if (!digests.length) return;

  const excluded = new Set(digests.flatMap(d => d.excludedIds || []));
  const seen = new Set();
  const byWeek = {};

  for (const d of digests) {
    for (const nl of d.newsletters || []) {
      if (!nl || seen.has(nl.id)) continue;
      seen.add(nl.id);
      const wk = getWeekKey(new Date(nl.date || d.builtAt || Date.now()));
      (byWeek[wk] || (byWeek[wk] = [])).push(nl);
    }
  }

  const next = Object.entries(byWeek).map(([wk, nls]) => ({
    id: wk,
    weekKey: wk,
    week: weekLabel(wk),
    builtAt: new Date().toISOString(),
    newsletters: nls.sort((a, b) => new Date(b.date) - new Date(a.date)),
    excludedIds: nls.filter(nl => excluded.has(nl.id)).map(nl => nl.id),
  }));

  next.sort((a, b) => b.weekKey.localeCompare(a.weekKey));
  saveDigests(next).catch(err => console.error('Carta: could not save', err));
}

// One-time: digests built before the configurable week start were keyed by ISO
// week number (YYYY-Www) on a Monday boundary. Re-file them once.
export function migrateDigests() {
  try {
    if (localStorage.getItem(KEYS.digestsVersion) === '2') return;
    const digests = getDigests();
    if (digests.some(d => typeof d.weekKey === 'string' && d.weekKey.includes('-W'))) {
      rebucketDigests();
    }
    localStorage.setItem(KEYS.digestsVersion, '2');
  } catch { /* leave stored data untouched on any parse error */ }
}

export function getLastFetch() {
  return localStorage.getItem('carta-last-fetch') || null;
}

export function saveLastFetch(isoDate) {
  localStorage.setItem('carta-last-fetch', isoDate);
  dispatch('lastFetch');
}

// ── Onboarding ────────────────────────────────────────────────────────────────
// Has this browser been through the first-run flow? Anyone who was already
// using Carta before onboarding existed (has digests, detected senders, or a
// past fetch) is grandfathered in so they never see it.
export function isOnboarded() {
  if (localStorage.getItem(KEYS.onboarded) === '1') return true;
  if (getDigests().length || getSources().length || getLastFetch()) {
    localStorage.setItem(KEYS.onboarded, '1');
    return true;
  }
  return false;
}

export function markOnboarded() {
  localStorage.setItem(KEYS.onboarded, '1');
  dispatch('onboarded');
}
