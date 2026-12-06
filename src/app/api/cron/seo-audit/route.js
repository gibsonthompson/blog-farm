import { NextResponse } from 'next/server';
import supabase from '@/lib/supabase.js';
import { verifySessionToken, COOKIE_NAME, hasCronBearer } from '@/lib/auth.js';
import { auditBusiness } from '@/lib/seo-audit.js';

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
  try {
    if (slug) {
      biz = (await supabase.from('blog_businesses').select('*').eq('slug', slug).single()).data;
    } else {
      const { data: all } = await supabase.from('blog_businesses').select('*').eq('active', true);
      const ages = [];
      for (const b of all || []) {
        const { data: lastRow } = await supabase.from('blog_seo_audits').select('run_at').eq('business_id', b.id).order('run_at', { ascending: false }).limit(1).maybeSingle();
        ages.push({ b, at: lastRow ? Date.parse(lastRow.run_at) : 0 });
      }
      ages.sort((a, b) => a.at - b.at);
      biz = ages.find(a => Date.now() - a.at > 6 * 864e5)?.b || null;
    }
    if (!biz) return NextResponse.json({ success: true, skipped: 'Every active business was audited in the last 6 days' });
    const result = await auditBusiness(biz);
    await supabase.from('blog_cron_logs').insert({ business_slug: biz.slug, is_vercel_cron: true, auth_present: true, auth_match: true, result: `seo-audit ok in ${Math.round((Date.now() - t0) / 1000)}s: ${JSON.stringify(result)}` }).then(() => {}, () => {});
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    await supabase.from('blog_cron_logs').insert({ business_slug: biz?.slug || 'all', is_vercel_cron: true, auth_present: true, auth_match: true, error: `seo-audit: ${err.message}` }).then(() => {}, () => {});
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
