import {
  verifyToken, getGmail, getHeader, decodeBody, setCors,
  buildNewsletterQuery, needsListHeaderFilter, hasListHeaders,
  resolveLabel, formatAfter,
} from '../_helpers.js';

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  const tokens = verifyToken(req);
  if (!tokens) return res.status(401).json({ error: 'Not authenticated' });

  const { since, label, allowlist, pageToken, max = 50 } = req.query;
  // Ids the client already has. Sent in the body because the list can be long.
  const skip = new Set(req.body?.skip || []);
  const allow = allowlist ? allowlist.split(',').map(s => s.trim()).filter(Boolean) : [];

  try {
    const gmail = getGmail(tokens);
    const opts = { label: label || undefined, allowlist: allow, after: formatAfter(since) };
    // No allowlist and no override -> keep the Carta label if it exists, else auto-detect.
    if (!opts.label && !allow.length) opts.label = (await resolveLabel(gmail)) || undefined;
    const q = buildNewsletterQuery(opts);
    const filterByHeaders = needsListHeaderFilter(opts);

    // First-run category scan (no `since`, so only one page is taken): pull extra
    // candidates so there are still up to `max` after the List-header winnowing.
    const firstScan = filterByHeaders && !since;
    const listMax = firstScan ? Number(max) * 2 : Number(max);

    // Gmail lists newest first, one page at a time. nextPageToken goes back to the
    // client so it can keep going until it reaches `since`; stopping at one page
    // silently loses the older end of the range.
    const searchRes = await gmail.users.messages.list({
      userId: 'me', q, maxResults: listMax, pageToken: pageToken || undefined,
    });
    const nextPageToken = searchRes.data.nextPageToken || null;
    // A full read costs 60 of Gmail's 6,000 units per user per minute, so never
    // re-read what the client already has.
    let candidates = (searchRes.data.messages || []).filter(m => !skip.has(m.id));

    // Pass 1 (auto-detect only): cheap metadata fetch to keep just the messages
    // that carry list headers and land after `since`.
    if (filterByHeaders) {
      const metas = await Promise.all(candidates.map(async ({ id }) => {
        const m = await gmail.users.messages.get({
          userId: 'me', id, format: 'metadata',
          metadataHeaders: ['Date', 'List-Id', 'List-Unsubscribe', 'List-Post'],
        });
        return { id, headers: m.data.payload.headers };
      }));
      candidates = metas
        .filter(m => hasListHeaders(m.headers))
        .filter(m => !since || new Date(getHeader(m.headers, 'date')) > new Date(since))
        .map(m => ({ id: m.id }));
      if (firstScan) candidates = candidates.slice(0, Number(max));
    }

    // Pass 2: full fetch for the survivors so we can extract the body.
    const newsletters = await Promise.all(candidates.map(async ({ id }) => {
      const msg = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
      const { payload } = msg.data;
      const headers = payload.headers;
      const date = getHeader(headers, 'date');
      if (since && new Date(date) <= new Date(since)) return null;
      return {
        id,
        subject: getHeader(headers, 'subject'),
        sender: getHeader(headers, 'from').replace(/<.*>/, '').trim(),
        senderEmail: (getHeader(headers, 'from').match(/<(.+)>/) || [])[1] || getHeader(headers, 'from'),
        date,
        bodyText: decodeBody(payload),
      };
    }));
    res.json({ newsletters: newsletters.filter(Boolean), nextPageToken });
  } catch (err) {
    // 429 tells the client to wait for Gmail's per-minute quota and retry.
    const limited = /quota exceeded|rate limit/i.test(err.message);
    res.status(limited ? 429 : 500).json({ error: err.message });
  }
}
