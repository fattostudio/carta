const BASE = '/api';

export async function getAuthStatus() {
  const res = await fetch(`${BASE}/auth/status`, { credentials: 'include' });
  return res.json();
}

export function loginWithGoogle() {
  window.location.href = `${BASE}/auth/login`;
}

export async function logout() {
  await fetch(`${BASE}/auth/logout`, { method: 'POST', credentials: 'include' });
  window.location.reload();
}

// label: optional Gmail-label override. allowlist: array of sender emails to
// restrict to. With neither, the server auto-detects newsletters from the inbox.
export async function getSources({ label, allowlist, since } = {}) {
  const params = new URLSearchParams();
  if (label) params.set('label', label);
  if (allowlist?.length) params.set('allowlist', allowlist.join(','));
  if (since) params.set('since', since);
  const res = await fetch(`${BASE}/sources?${params}`, { credentials: 'include' });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

// Fetches everything after `since`, following pages to the end. It throws if any
// page fails, so the caller never advances its last-fetch marker past a gap.
// With no `since` (first run) it takes only the newest page, not the whole mailbox.
export async function fetchSince({ since, label, allowlist, max = 50 } = {}) {
  const all = [];
  let pageToken = null;
  do {
    const params = new URLSearchParams({ max });
    if (since) params.append('since', since);
    if (label) params.append('label', label);
    if (allowlist?.length) params.append('allowlist', allowlist.join(','));
    if (pageToken) params.append('pageToken', pageToken);
    const res = await fetch(`${BASE}/newsletters/since?${params}`, { credentials: 'include' });
    if (!res.ok) throw new Error(await res.text());
    const page = await res.json();
    all.push(...page.newsletters);
    pageToken = page.nextPageToken;
  } while (since && pageToken);
  return all;
}

// items: [{ id, subject, sender, bodyText }]. Returns { summaries: { [id]: string } }.
// Call with a bounded slice (the curation view chunks by ~24) so each request
// stays well under the function timeout.
export async function summarize(items) {
  const res = await fetch(`${BASE}/summarize`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}
