import supabase from './supabase.js';

/*
 * SITE SYNC (Dec 2026)
 *
 * The farm decides what it may write and link to from blog_existing_posts. If
 * that list drifts from the live site, drafts duplicate posts the farm cannot
 * see, link to posts that 404 or 301, or reuse an address that is taken.
 *
 * syncSite(biz) brings the list back in line with the live site:
 *  1. Sites that publish a registry (VoiceAI Connect:
 *     https://www.myvoiceaiconnect.com/api/blog-registry) are imported as the
 *     truth for their hand-built posts: current title, the one search phrase
 *     each post owns, its cluster and dates. Addresses that 301 are retired.
 *  2. Every other post still marked live is checked on the site. A 404, 410 or
 *     redirect retires it, so the writer can never link to it again.
 *
 * Runs before every new draft (at most every 6 hours per business) and daily
 * from the SEO audit cron.
 */

const SYNC_EVERY_MS = 6 * 60 * 60 * 1000;
const lastSync = new Map();   // business id -> { at, registry }
const UA = 'BlogFarmSiteSync/1.0 (+https://blog-farm.vercel.app)';

function siteBase(biz) {
  const d = String(biz.domain || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  return d.startsWith('www.') ? `https://${d}` : `https://www.${d}`;
}

export function blogUrl(biz, slug) {
  return (biz.publish_mode || 'static') === 'nextjs'
    ? `${siteBase(biz)}/blog/${slug}`
    : `${siteBase(biz)}/${biz.blog_file_prefix || 'blog-'}${slug}`;
}

async function fetchWithTimeout(url, opts = {}, ms = 12000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal, headers: { 'user-agent': UA, ...(opts.headers || {}) } });
  } finally {
    clearTimeout(t);
  }
}

// What a blog address answers right now: 200, a redirect, 404, or null when
// the site could not be reached (never treated as gone).
export async function urlStatus(url) {
  try {
    const res = await fetchWithTimeout(url, { redirect: 'manual' });
    return { status: res.status, location: res.headers.get('location') };
  } catch {
    return { status: null, location: null };
  }
}

export async function loadRegistry(biz) {
  if ((biz.publish_mode || 'static') !== 'nextjs') return null;
  try {
    const res = await fetchWithTimeout(`${siteBase(biz)}/api/blog-registry`, { headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    const d = await res.json();
    if (!d || !Array.isArray(d.posts)) return null;
    return { posts: d.posts, redirected: d.redirected || [], ownedElsewhere: d.ownedElsewhere || {} };
  } catch {
    return null;
  }
}

export async function syncSite(biz, { force = false } = {}) {
  const prev = lastSync.get(biz.id);
  if (!force && prev && Date.now() - prev.at < SYNC_EVERY_MS) return { skipped: true, registry: prev.registry };

  const out = { imported: 0, retired: [], checked: 0, registry: null };
  const registry = await loadRegistry(biz);
  out.registry = registry;
  const now = new Date().toISOString();

  if (registry) {
    const rows = registry.posts.map(p => ({
      business_id: biz.id,
      url: p.url,
      slug: p.slug,
      title: p.h1 || p.title,
      primary_keyword: p.keyword || null,
      meta_description: p.description || null,
      category: p.category || null,
      cluster: p.cluster || null,
      publish_date: String(p.publishedAt || '').slice(0, 10) || null,
      status: 'published',
      last_refreshed: now,
    }));
    for (let i = 0; i < rows.length; i += 100) {
      const { error } = await supabase.from('blog_existing_posts').upsert(rows.slice(i, i + 100), { onConflict: 'business_id,slug', ignoreDuplicates: false });
      if (error) throw new Error(`Site sync: ${error.message}`);
    }
    out.imported = rows.length;
    if (registry.redirected.length) {
      const { data: gone } = await supabase.from('blog_existing_posts').update({ status: 'retired', last_refreshed: now })
        .eq('business_id', biz.id).in('slug', registry.redirected).neq('status', 'retired').select('slug');
      out.retired.push(...(gone || []).map(g => g.slug));
    }
  }

  // Everything else still marked live: confirm it on the site.
  const registered = new Set((registry?.posts || []).map(p => p.slug));
  const { data: live } = await supabase.from('blog_existing_posts').select('id, slug, url')
    .eq('business_id', biz.id).or('status.is.null,status.eq.published');
  const { data: farmLive } = await supabase.from('blog_generated_posts').select('slug')
    .eq('business_id', biz.id).eq('status', 'published');
  const farmSlugs = new Set((farmLive || []).map(p => p.slug));
  for (const row of live || []) {
    if (registered.has(row.slug)) continue;
    out.checked++;
    const { status } = await urlStatus(blogUrl(biz, row.slug));
    if (status === null || status === 200) continue;            // reachable, or the site is down: leave it
    if (status === 404 || status === 410 || (status >= 300 && status < 400)) {
      await supabase.from('blog_existing_posts').update({ status: 'retired', last_refreshed: now }).eq('id', row.id);
      out.retired.push(row.slug);
      if (farmSlugs.has(row.slug)) out.farmPostGone = [...(out.farmPostGone || []), row.slug];
    }
  }

  lastSync.set(biz.id, { at: Date.now(), registry });
  return out;
}

// ── Guards used before a draft starts and before it publishes ──

const MODIFIERS = new Set(['best', 'top', 'guide', 'the', 'a', 'an', 'for', 'complete', 'ultimate', 'in', 'of', 'to', 'how', '2024', '2025', '2026', '2027']);
export function phraseKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => w && !MODIFIERS.has(w)).join(' ');
}

/**
 * Blocks a topic that a marketing page or a hand-built post already owns.
 * Returns null when the topic is free, or a plain-English reason.
 */
function registryOrigin(registry) {
  try { return new URL((registry.posts || [])[0].url).origin; } catch { return ''; }
}

export function ownedPhraseConflict(registry, keyword) {
  if (!registry) return null;
  const key = phraseKey(keyword);
  if (!key) return null;
  for (const [phrase, page] of Object.entries(registry.ownedElsewhere || {})) {
    if (phraseKey(phrase) === key) return `"${keyword}" is the search phrase ${page === '/' ? 'the homepage' : `the page ${String(page).startsWith('http') ? page : registryOrigin(registry) + page}`} is built to rank for. A blog post on it would compete with that page.`;
  }
  for (const p of registry.posts || []) {
    if (p.keyword && phraseKey(p.keyword) === key) return `"${keyword}" is already owned by the post "${p.h1 || p.title}" (${p.url}).`;
  }
  return null;
}

/**
 * Blocks an address that already shows a different page or redirects away.
 * ownSlugPublished: the farm's own published post at this slug (expected 200).
 */
export async function addressConflict(biz, slug, { ownSlugPublished = false, registry = null } = {}) {
  if ((biz.publish_mode || 'static') !== 'nextjs') return null;
  if (registry?.redirected?.includes(slug)) return `The address ${blogUrl(biz, slug)} redirects to another page, so a post there would never be seen. Pick a different topic or wording.`;
  if (registry?.posts?.some(p => p.slug === slug)) return `The address ${blogUrl(biz, slug)} is already a hand-built post. Pick a different topic or wording.`;
  const { status, location } = await urlStatus(blogUrl(biz, slug));
  if (status >= 300 && status < 400) return `The address ${blogUrl(biz, slug)} redirects to ${location || 'another page'}, so a post there would never be seen.`;
  if (status === 200 && !ownSlugPublished) return `The address ${blogUrl(biz, slug)} already shows a page on the site.`;
  return null;
}

/** Live blog slugs the writer may link to (registry + live farm posts + synced list). */
export async function liveSlugs(biz) {
  const { data } = await supabase.from('blog_existing_posts').select('slug')
    .eq('business_id', biz.id).or('status.is.null,status.eq.published');
  const { data: farm } = await supabase.from('blog_generated_posts').select('slug')
    .eq('business_id', biz.id).eq('status', 'published');
  return new Set([...(data || []), ...(farm || [])].map(r => r.slug));
}
