import supabase from './supabase.js';
import { latestRulebook, limitsFrom } from './seo-research.js';

/*
 * WEEKLY SITE AUDIT (Dec 2026)
 *
 * Crawls every blog URL in each business's live sitemap (hand-built posts and
 * farm posts alike) and checks what Google and AI crawlers actually receive:
 * status code, title and description length, one H1, canonical, structured
 * data (BlogPosting or Article, BreadcrumbList, FAQPage), a visible FAQ,
 * internal links, word count, author and date. Limits come from the newest
 * weekly rulebook. Results land in blog_seo_audits and show on the dashboard's
 * Health tab, worst pages first.
 */

const UA = 'BlogFarmSEOAuditBot/1.0 (+https://blog-farm.vercel.app)';
const MAX_URLS = 200;
const CONCURRENCY = 6;
const KEEP_RUNS = 8;

async function get(url, { redirect = 'follow', timeout = 15000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { redirect, signal: ctrl.signal, headers: { 'user-agent': UA, accept: 'text/html,application/xml' } });
    const body = redirect === 'manual' && res.status >= 300 && res.status < 400 ? '' : await res.text();
    return { status: res.status, body, location: res.headers.get('location') };
  } finally {
    clearTimeout(t);
  }
}

async function sitemapUrls(domain) {
  const roots = [`https://${domain}/sitemap.xml`, `https://www.${domain.replace(/^www\./, '')}/sitemap.xml`];
  let xml = '';
  for (const r of roots) {
    try { const res = await get(r); if (res.status === 200 && /<(urlset|sitemapindex)/.test(res.body)) { xml = res.body; break; } } catch { /* try next */ }
  }
  if (!xml) throw new Error(`No sitemap found at https://${domain}/sitemap.xml`);
  const locs = (x) => [...x.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map(m => m[1].replace(/&amp;/g, '&'));
  let urls = [];
  if (/<sitemapindex/.test(xml)) {
    for (const child of locs(xml).slice(0, 10)) {
      try { const res = await get(child); if (res.status === 200) urls.push(...locs(res.body)); } catch { /* skip */ }
    }
  } else urls = locs(xml);
  return [...new Set(urls.filter(u => /\/blog[/-]/.test(u)))].slice(0, MAX_URLS);
}

const decode = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&#x27;|&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
const attr = (tag, name) => { const m = tag.match(new RegExp(`${name}=["']([^"']*)["']`, 'i')); return m ? decode(m[1]) : null; };

function collectTypes(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach(n => collectTypes(n, out)); return; }
  const t = node['@type'];
  if (t) (Array.isArray(t) ? t : [t]).forEach(x => out.add(String(x)));
  if (node['@graph']) collectTypes(node['@graph'], out);
}

export function checkPage(url, html, status, limits) {
  const issues = [];
  const add = (level, code, message) => issues.push({ level, code, message });
  const head = html.slice(0, html.search(/<\/head>/i) > 0 ? html.search(/<\/head>/i) : 200000);

  const titleM = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleM ? decode(titleM[1].replace(/\s+/g, ' ')) : null;
  const descTag = (head.match(/<meta[^>]+name=["']description["'][^>]*>/i) || [])[0];
  const desc = descTag ? attr(descTag, 'content') : null;
  const canonTag = (head.match(/<link[^>]+rel=["']canonical["'][^>]*>/i) || [])[0];
  const canonical = canonTag ? attr(canonTag, 'href') : null;
  const robotsTag = (head.match(/<meta[^>]+name=["']robots["'][^>]*>/i) || [])[0];
  const robots = robotsTag ? (attr(robotsTag, 'content') || '').toLowerCase() : '';

  const h1s = [...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)].map(m => decode(m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')));
  const types = new Set();
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { collectTypes(JSON.parse(m[1]), types); } catch { add('warn', 'schema_invalid', 'A JSON-LD block does not parse'); }
  }
  const bodyM = html.match(/<(article)[^>]*>([\s\S]*?)<\/article>/i) || html.match(/<(main)[^>]*>([\s\S]*?)<\/main>/i);
  const bodyHtml = bodyM ? bodyM[2] : html;
  const text = bodyHtml.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const words = text ? text.split(' ').length : 0;
  const host = new URL(url).host.replace(/^www\./, '');
  const internal = [...bodyHtml.matchAll(/<a[^>]+href=["']([^"'#]+)["']/gi)].map(m => m[1])
    .filter(h => h.startsWith('/') || h.includes(host)).filter(h => /\/blog[/-]/.test(h) && !h.replace(/\/$/, '').endsWith(new URL(url).pathname.replace(/\/$/, '')));
  const internalLinks = new Set(internal).size;
  const hasFaq = /id=["']faq["']|class=["'][^"']*faq-(section|item)/i.test(html) || /<h2[^>]*>[^<]*(faq|frequently asked)/i.test(html);
  const faqQs = hasFaq ? (html.slice(html.search(/id=["']faq["']|faq-section|frequently asked/i)).match(/<h[34][^>]*>[^<]*\?/gi) || []).length : 0;

  if (status !== 200) add('error', 'status', `Returns ${status}${status >= 300 && status < 400 ? ' (a redirect is listed in the sitemap)' : ''}`);
  if (/noindex/.test(robots)) add('error', 'noindex', 'Page is set to noindex but listed in the sitemap');
  if (!title) add('error', 'title_missing', 'No title tag');
  else if (title.length > limits.title_max_chars) add('error', 'title_long', `Title is ${title.length} characters (max ${limits.title_max_chars}); Google cuts it off`);
  if (!desc) add('error', 'desc_missing', 'No meta description');
  else if (desc.length > limits.meta_desc_max) add('warn', 'desc_long', `Meta description is ${desc.length} characters (max ${limits.meta_desc_max})`);
  else if (desc.length < limits.meta_desc_min) add('warn', 'desc_short', `Meta description is ${desc.length} characters (min ${limits.meta_desc_min})`);
  if (h1s.length === 0) add('error', 'h1_missing', 'No H1');
  else if (h1s.length > 1) add('error', 'h1_multiple', `${h1s.length} H1 tags (should be one)`);
  if (!canonical) add('error', 'canonical_missing', 'No canonical link');
  else {
    const norm = (u) => u.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
    if (norm(canonical.startsWith('http') ? canonical : `https://${host}${canonical}`) !== norm(url)) add('error', 'canonical_other', `Canonical points elsewhere: ${canonical}`);
  }
  if (!types.has('BlogPosting') && !types.has('Article') && !types.has('NewsArticle')) add('error', 'schema_article', 'No BlogPosting or Article structured data');
  if (!types.has('BreadcrumbList')) add('warn', 'schema_breadcrumb', 'No BreadcrumbList structured data');
  if (limits.faq_min_questions > 0) {
    if (!hasFaq) add('warn', 'faq_missing', 'No FAQ section');
    else if (faqQs < limits.faq_min_questions) add('warn', 'faq_short', `FAQ has ${faqQs} questions (aim for ${limits.faq_min_questions}+)`);
    if (hasFaq && !types.has('FAQPage')) add('warn', 'schema_faq', 'FAQ section without FAQPage structured data');
  }
  if (!/"author"|rel=["']author["']/i.test(html)) add('warn', 'author', 'No author in the page or its structured data');
  if (!/dateModified|article:modified_time/i.test(html)) add('warn', 'date_modified', 'No modified date');
  if (internalLinks < limits.min_internal_links) add('warn', 'internal_links', `${internalLinks} links to other blog posts (aim for ${limits.min_internal_links}+)`);
  if (words < limits.min_words) add('warn', 'thin', `About ${words} words of body text`);

  const score = Math.max(0, 100 - issues.reduce((s, i) => s + (i.level === 'error' ? 15 : 5), 0));
  return {
    status_code: status, title, title_len: title?.length ?? null, meta_description: desc, desc_len: desc?.length ?? null,
    h1_count: h1s.length, h1: h1s[0] || null, canonical, schema_types: [...types], has_faq_section: hasFaq,
    word_count: words, internal_links: internalLinks, score, issues,
  };
}

export async function auditBusiness(biz) {
  const limits = limitsFrom(await latestRulebook().catch(() => null));
  const urls = await sitemapUrls(biz.domain);
  const runAt = new Date().toISOString();
  const rows = [];
  let i = 0;
  async function worker() {
    while (i < urls.length) {
      const url = urls[i++];
      try {
        const first = await get(url, { redirect: 'manual' });
        if (first.status >= 300 && first.status < 400) {
          rows.push({ run_at: runAt, business_id: biz.id, url, status_code: first.status, schema_types: [], score: 40, issues: [{ level: 'error', code: 'status', message: `Redirects (${first.status}) to ${first.location || 'another URL'}; list the final URL in the sitemap instead` }] });
          continue;
        }
        rows.push({ run_at: runAt, business_id: biz.id, url, ...checkPage(url, first.body, first.status, limits) });
      } catch (err) {
        rows.push({ run_at: runAt, business_id: biz.id, url, status_code: null, schema_types: [], score: 0, issues: [{ level: 'error', code: 'fetch', message: `Could not load: ${err.message}` }] });
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  // Duplicate titles across the blog (cannibalization smell).
  const byTitle = new Map();
  for (const r of rows) if (r.title) byTitle.set(r.title.toLowerCase(), [...(byTitle.get(r.title.toLowerCase()) || []), r]);
  for (const group of byTitle.values()) {
    if (group.length < 2) continue;
    for (const r of group) {
      r.issues = [...(r.issues || []), { level: 'error', code: 'title_duplicate', message: `Same title as ${group.length - 1} other post(s)` }];
      r.score = Math.max(0, (r.score ?? 100) - 15);
    }
  }

  for (let k = 0; k < rows.length; k += 100) {
    const { error } = await supabase.from('blog_seo_audits').insert(rows.slice(k, k + 100));
    if (error) throw new Error(error.message);
  }

  // Keep the last KEEP_RUNS runs per business.
  const { data: runs } = await supabase.from('blog_seo_audits').select('run_at').eq('business_id', biz.id).order('run_at', { ascending: false }).limit(5000);
  const distinct = [...new Set((runs || []).map(r => r.run_at))];
  if (distinct.length > KEEP_RUNS) await supabase.from('blog_seo_audits').delete().eq('business_id', biz.id).lt('run_at', distinct[KEEP_RUNS - 1]);

  const errors = rows.reduce((s, r) => s + (r.issues || []).filter(x => x.level === 'error').length, 0);
  const avg = rows.length ? Math.round(rows.reduce((s, r) => s + (r.score || 0), 0) / rows.length) : null;
  return { business: biz.slug, pages: rows.length, errors, averageScore: avg };
}
