import { NextResponse } from 'next/server';
import supabase from '@/lib/supabase.js';
import { verifySessionToken, COOKIE_NAME, hasCronBearer } from '@/lib/auth.js';
import { refreshSeoRulebook, researchSerps, latestRulebook } from '@/lib/seo-research.js';

export const maxDuration = 300;

// Weekly SEO research.
//   ?job=rulebook  refresh the SEO rulebook (Mondays; skipped if one exists from the last 6 days unless &force=1)
//   ?job=serp      research what ranks for the one active business whose last
//                  check is oldest (over 6 days), so a daily cron covers every
//                  business once a week without a vercel.json entry per business.
//                  &business=<slug> runs one business on demand.
async function authorized(request) {
  if (hasCronBearer(request)) return true;
  return verifySessionToken(request.cookies.get(COOKIE_NAME)?.value);
}

export async function GET(request) {
  if (!(await authorized(request))) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { searchParams } = new URL(request.url);
  const job = searchParams.get('job') || 'rulebook';
  const force = searchParams.get('force') === '1';
  const t0 = Date.now();
  try {
    if (job === 'rulebook') {
      const last = await latestRulebook();
      if (!force && last && Date.now() - Date.parse(last.created_at) < 6 * 864e5) {
        return NextResponse.json({ success: true, skipped: 'Rulebook already refreshed this week', last: last.created_at });
      }
      const rb = await refreshSeoRulebook();
      await log('seo-research:rulebook', { rules: rb.rules.length, changes: rb.changes.length }, t0);
      return NextResponse.json({ success: true, rules: rb.rules.length, changes: rb.changes });
    }

    if (job === 'serp') {
      const slug = searchParams.get('business');
      let biz = null;
      if (slug) {
        biz = (await supabase.from('blog_businesses').select('*').eq('slug', slug).single()).data;
      } else {
        const { data: all } = await supabase.from('blog_businesses').select('*').eq('active', true);
        const ages = [];
        for (const b of all || []) {
          const { data: lastRow } = await supabase.from('blog_serp_research').select('created_at').eq('business_id', b.id).order('created_at', { ascending: false }).limit(1).maybeSingle();
          ages.push({ b, at: lastRow ? Date.parse(lastRow.created_at) : 0 });
        }
        ages.sort((a, b) => a.at - b.at);
        // Every business that is due, oldest first. One with nothing to research
        // is passed over so it cannot block the rest of the week.
        const due = ages.filter(a => Date.now() - a.at > 6 * 864e5).map(a => a.b);
        for (const b of due) {
          const result = await researchSerps(b);
          await log('seo-research:serp', result, t0);
          if (result.keywords > 0) return NextResponse.json({ success: true, ...result });
        }
        return NextResponse.json({ success: true, skipped: due.length ? 'No search phrases to research for the businesses that are due' : 'Every active business was researched in the last 6 days' });
      }
      if (!biz) return NextResponse.json({ error: 'Business not found' }, { status: 404 });
      const result = await researchSerps(biz);
      await log('seo-research:serp', result, t0);
      return NextResponse.json({ success: true, ...result });
    }

    return NextResponse.json({ error: 'Unknown job' }, { status: 400 });
  } catch (err) {
    await log(`seo-research:${job}`, { error: err.message }, t0, 'error');
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

async function log(name, details, t0, status = 'success') {
  try {
    await supabase.from('blog_cron_logs').insert({
      business_slug: details?.business || 'all',
      is_vercel_cron: true, auth_present: true, auth_match: true,
      result: status === 'success' ? `${name} ok in ${Math.round((Date.now() - t0) / 1000)}s: ${JSON.stringify(details).slice(0, 900)}` : null,
      error: status === 'error' ? `${name}: ${details?.error || 'failed'}` : null,
    });
  } catch { /* logging is best effort */ }
}
