import { NextResponse } from 'next/server';
import supabase from '@/lib/supabase.js';
import { verifySessionToken, COOKIE_NAME, hasCronBearer } from '@/lib/auth.js';
import { auditBusiness } from '@/lib/seo-audit.js';
import { syncSite } from '@/lib/site-sync.js';
import { getSiteKnowledge } from '@/lib/site-knowledge.js';

// Every run (daily) re-reads the website of every local service business, so
// a change to a price, phone number, service or city page reaches the writer
// within a day even when no draft is being written.
async function refreshLocalKnowledge() {
  const { data: locals } = await supabase.from('blog_businesses').select('*').eq('kind', 'local_service');
  const out = {};
  for (const b of locals || []) {
    const before = (await supabase.from('blog_site_knowledge').select('content_hash').eq('business_id', b.id).maybeSingle()).data?.content_hash;
    const row = await getSiteKnowledge(b, { force: true }).catch(err => ({ error: err.message }));
    out[b.slug] = row?.error ? `error: ${row.error}` : `${row?.pages} pages${before && row?.content_hash !== before ? ', website changed' : ''}`;
  }
  return out;
}

export const maxDuration = 300;

// Weekly crawl audit of every live blog URL. With no ?business it audits the
// one active business whose last audit is oldest (over 6 days), so a daily cron
// covers every business once a week. ?business=<slug> runs one on demand.
async function authorized(request) {
  if (hasCronBearer(request)) return true;
  return verifySessionToken(request.cookies.get(COOKIE_NAME)?.value);
}

export async function GET(request) {
  if (!(await authorized(request))) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const slug = new URL(request.url).searchParams.get('business');
  const t0 = Date.now();
  let biz = null;
  const knowledge = slug ? null : await refreshLocalKnowledge().catch(err => ({ error: err.message }));
  try {
    if (slug) {
      biz = (await supabase.from('blog_businesses').select('*').eq('slug', slug).single()).data;
    } else {
      // Every business, on or off: the farm no longer writes, but the audit (no AI) keeps running.
      const { data: all } = await supabase.from('blog_businesses').select('*');
      const ages = [];
      for (const b of all || []) {
        const { data: lastRow } = await supabase.from('blog_seo_audits').select('run_at').eq('business_id', b.id).order('run_at', { ascending: false }).limit(1).maybeSingle();
        ages.push({ b, at: lastRow ? Date.parse(lastRow.run_at) : 0 });
      }
      ages.sort((a, b) => a.at - b.at);
      biz = ages.find(a => Date.now() - a.at > 6 * 864e5)?.b || null;
    }
    if (!biz) {
      if (knowledge) await supabase.from('blog_cron_logs').insert({ business_slug: 'all', is_vercel_cron: true, auth_present: true, auth_match: true, result: `knowledge refresh: ${JSON.stringify(knowledge)}`.slice(0, 500) }).then(() => {}, () => {});
      return NextResponse.json({ success: true, knowledge, skipped: 'Every business was audited in the last 6 days' });
    }
    // Keep the farm's list of live posts in line with the site before crawling.
    let sync = null;
    try { sync = await syncSite(biz, { force: true }); } catch (err) { sync = { error: err.message }; }
    const result = { ...(await auditBusiness(biz)), knowledge, synced: sync ? { imported: sync.imported, retired: sync.retired, error: sync.error } : null };
    await supabase.from('blog_cron_logs').insert({ business_slug: biz.slug, is_vercel_cron: true, auth_present: true, auth_match: true, result: `seo-audit ok in ${Math.round((Date.now() - t0) / 1000)}s: ${JSON.stringify(result)}` }).then(() => {}, () => {});
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    await supabase.from('blog_cron_logs').insert({ business_slug: biz?.slug || 'all', is_vercel_cron: true, auth_present: true, auth_match: true, error: `seo-audit: ${err.message}` }).then(() => {}, () => {});
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
