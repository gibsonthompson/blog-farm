import crypto from 'crypto';
import supabase from './supabase.js';

/**
 * BUSINESS KNOWLEDGE FOR LOCAL SERVICE BUSINESSES (JB Lawn, Green Line, ...)
 *
 * The truth about a local business lives on its own website: the services it
 * lists, what each visit includes, its prices, the cities it serves, its phone
 * number, its real customer reviews. Brand kits typed in months ago drift (Green
 * Line's phone changed, JB's trailer price changed) and the posts went out wrong.
 *
 * So the farm reads the website itself:
 *   1. Every page in the site's sitemap except the blog is fetched and turned
 *      into plain text (nav, footer and repeated boilerplate removed).
 *   2. The result is saved in blog_site_knowledge with a content hash, so we
 *      know when the website last changed.
 *   3. It is refreshed whenever it is older than 6 hours and a draft needs it,
 *      every day by the SEO audit cron, and on demand from the dashboard.
 *
 * On top of the website come knowledge notes (blog_knowledge_notes): Google
 * Business Profile posts, current offers and owner notes. Anything can add one
 * through POST /api/knowledge (dashboard, or a script with the CRON_SECRET).
 *
 * Writers and the editor treat the combined text as the single source of truth.
 */

const MAX_AGE_HOURS = 6;
const PAGE_CAP = 7000;
const TOTAL_CAP = 110000;
const SKIP_PATH = /^\/(blog|admin|api|thank-you|privacy|terms|sms-terms|login|estimate\/thanks)(\/|$)/i;

function siteOrigin(biz) {
  const d = String(biz.domain || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return `https://${d.startsWith('www.') ? d : `www.${d}`}`;
}

async function fetchText(url, ms = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'BlogFarmKnowledge/1.0', Accept: 'text/html,application/xml' }, cache: 'no-store' });
    if (!res.ok) return { status: res.status, body: '' };
    return { status: res.status, body: await res.text() };
  } catch (err) {
    return { status: 0, body: '', error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

function decode(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

// Page HTML to readable text: headings, list items and paragraphs on their own lines.
export function pageToText(html) {
  let h = String(html || '');
  const title = decode((h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').trim();
  h = h.replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, ' ');
  const main = h.match(/<main[\s\S]*<\/main>/i);
  if (main) h = main[0];
  else h = h.replace(/<(nav|header|footer)[\s\S]*?<\/\1>/gi, ' ');
  h = h
    .replace(/<h([1-4])[^>]*>/gi, (_, n) => `\n${'#'.repeat(Number(n) + 1)} `)
    .replace(/<\/h[1-4]>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/section|\/article|\/dt|\/dd|\/summary|\/details)[^>]*>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ');
  const lines = decode(h).split('\n').map(l => l.replace(/[ \t]+/g, ' ').trim()).filter(l => l && l !== '-' && l !== '|');
  // Collapse exact consecutive repeats (mobile/desktop duplicates).
  const out = [];
  for (const l of lines) if (out[out.length - 1] !== l) out.push(l);
  return { title, lines: out };
}

function pageRank(path) {
  if (path === '/' || path === '') return 0;
  if (/^\/about/.test(path)) return 1;
  if (/^\/services?(\/|$)/.test(path)) return 2;
  if (/^\/(reviews|work|gallery)/.test(path)) return 3;
  if (/^\/(estimate|contact|pricing)/.test(path)) return 4;
  if (/^\/areas?(\/|$)/.test(path)) return 5;
  return 6;
}

async function sitemapUrls(biz) {
  const origin = siteOrigin(biz);
  const { body } = await fetchText(`${origin}${biz.sitemap_path || '/sitemap.xml'}`);
  const locs = [...String(body).matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map(m => m[1]);
  const paths = new Set(['/']);
  for (const loc of locs) {
    // Use the path only and always fetch it from the real domain, so a sitemap
    // that names the wrong host still works.
    let p;
    try { p = new URL(loc).pathname.replace(/\/$/, '') || '/'; } catch { continue; }
    if (SKIP_PATH.test(p)) continue;
    paths.add(p);
  }
  return [...paths].sort((a, b) => pageRank(a) - pageRank(b) || a.localeCompare(b)).slice(0, 80);
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

/** Crawl the website and save it. Returns the saved row. */
export async function crawlSite(biz) {
  const origin = siteOrigin(biz);
  const paths = await sitemapUrls(biz);
  const pages = (await mapLimit(paths, 6, async (p) => {
    const { status, body } = await fetchText(origin + (p === '/' ? '/' : p));
    if (status !== 200 || !body) return null;
    const { title, lines } = pageToText(body);
    return { path: p, url: origin + (p === '/' ? '' : p), title, lines };
  })).filter(Boolean);
  if (!pages.length) throw new Error(`Could not read any page of ${origin}`);

  // Boilerplate: a line that shows up on a large share of pages (CTA bars,
  // trust badges) is kept once, on the homepage, and dropped everywhere else.
  const seen = new Map();
  for (const pg of pages) for (const l of new Set(pg.lines)) seen.set(l, (seen.get(l) || 0) + 1);
  const common = pages.length >= 5 ? new Set([...seen].filter(([, n]) => n >= Math.max(3, pages.length * 0.4)).map(([l]) => l)) : new Set();

  let text = '';
  for (const pg of pages) {
    const keep = pg.path === '/' ? pg.lines : pg.lines.filter(l => !common.has(l));
    const body = keep.join('\n').slice(0, PAGE_CAP);
    if (!body.trim()) continue;
    const block = `\n\n=== PAGE: ${pg.url} ===\n${pg.title ? `Title: ${pg.title}\n` : ''}${body}`;
    if (text.length + block.length > TOTAL_CAP) break;
    text += block;
  }
  text = text.trim();

  const hash = crypto.createHash('sha1').update(text).digest('hex');
  const { data: prev } = await supabase.from('blog_site_knowledge').select('content_hash, changed_at').eq('business_id', biz.id).maybeSingle();
  const now = new Date().toISOString();
  const row = {
    business_id: biz.id,
    text,
    links: pages.map(p => ({ url: p.url, title: p.title })),
    pages: pages.length,
    content_hash: hash,
    changed_at: prev && prev.content_hash === hash ? prev.changed_at : now,
    crawled_at: now,
    error: null,
  };
  const { error } = await supabase.from('blog_site_knowledge').upsert(row, { onConflict: 'business_id' });
  if (error) throw new Error(error.message);
  return row;
}

/** The saved website copy, refreshed when older than maxAgeHours. Falls back to the stale copy if a crawl fails. */
export async function getSiteKnowledge(biz, { maxAgeHours = MAX_AGE_HOURS, force = false } = {}) {
  const { data: saved } = await supabase.from('blog_site_knowledge').select('*').eq('business_id', biz.id).maybeSingle();
  const fresh = saved && Date.now() - new Date(saved.crawled_at).getTime() < maxAgeHours * 3600 * 1000;
  if (fresh && !force) return saved;
  try {
    return await crawlSite(biz);
  } catch (err) {
    console.error(`[site-knowledge] ${biz.slug}: ${err.message}`);
    if (saved) {
      await supabase.from('blog_site_knowledge').update({ error: err.message }).eq('business_id', biz.id);
      return { ...saved, error: err.message };
    }
    return null;
  }
}

export const NOTE_LABELS = {
  gbp_post: 'Google Business Profile post',
  offer: 'Current offer',
  owner: 'Owner note',
  website: 'Website change',
};

/** Active knowledge notes (not expired), newest first. */
export async function activeNotes(bizId) {
  const today = new Date().toISOString().slice(0, 10);
  const { data } = await supabase.from('blog_knowledge_notes')
    .select('*').eq('business_id', bizId).eq('active', true)
    .or(`ends_on.is.null,ends_on.gte.${today}`)
    .order('created_at', { ascending: false }).limit(60);
  return data || [];
}

export function notesText(notes) {
  if (!notes?.length) return '';
  const groups = {};
  for (const n of notes) (groups[n.source] = groups[n.source] || []).push(n);
  const order = ['owner', 'offer', 'gbp_post', 'website'];
  return order.filter(k => groups[k]).map(k => {
    const items = groups[k].map(n => {
      const when = n.starts_on || String(n.created_at).slice(0, 10);
      const until = n.ends_on ? ` (until ${n.ends_on})` : '';
      return `- [${when}]${until} ${n.title ? `${n.title}: ` : ''}${String(n.body).trim()}`;
    }).join('\n');
    return `=== ${NOTE_LABELS[k].toUpperCase()}S ===\n${items}`;
  }).join('\n\n');
}

/** Website text + notes, as one knowledge text. Null when the website has never been readable. */
export async function localKnowledge(biz, opts = {}) {
  const site = await getSiteKnowledge(biz, opts);
  if (!site?.text) return null;
  const notes = await activeNotes(biz.id);
  const header = `What follows is ${biz.name}'s own website as of ${String(site.crawled_at).slice(0, 10)} (${site.pages} pages), then any Google Business Profile posts, current offers and owner notes. The website and notes are the truth about this business: its services, what a visit includes, prices, service area, phone number and reviews.`;
  return {
    text: [header, notesText(notes), site.text].filter(Boolean).join('\n\n'),
    links: site.links || [],
    crawledAt: site.crawled_at,
    changedAt: site.changed_at,
    pages: site.pages,
    notes: notes.length,
  };
}
