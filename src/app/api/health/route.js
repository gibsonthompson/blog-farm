import { NextResponse } from 'next/server';
import supabase from '@/lib/supabase.js';
import { latestRulebook, limitsFrom } from '@/lib/seo-research.js';

// Data for the dashboard's Health tab: the current SEO rulebook, each
// business's latest crawl audit (worst pages first), and the latest weekly
// search-results research.
export async function GET(request) {
  const slug = new URL(request.url).searchParams.get('business') || 'all';
  const { data: businesses } = await supabase.from('blog_businesses').select('id, slug, name, domain, active').order('name');
  const bizById = new Map((businesses || []).map(b => [b.id, b]));

  const rulebook = await latestRulebook().catch(() => null);

  // Latest audit run per business.
  const audits = [];
  for (const b of businesses || []) {
    if (slug !== 'all' && b.slug !== slug) continue;
    const { data: last } = await supabase.from('blog_seo_audits').select('run_at').eq('business_id', b.id).order('run_at', { ascending: false }).limit(1).maybeSingle();
    if (!last) { audits.push({ business: b, runAt: null, pages: [] }); continue; }
    const { data: pages } = await supabase.from('blog_seo_audits')
      .select('url, status_code, title, title_len, desc_len, h1_count, schema_types, has_faq_section, word_count, internal_links, score, issues')
      .eq('business_id', b.id).eq('run_at', last.run_at).order('score', { ascending: true }).limit(300);
    const rows = pages || [];
    const count = (lvl) => rows.reduce((s, r) => s + (r.issues || []).filter(i => i.level === lvl).length, 0);
    const byCode = {};
    for (const r of rows) for (const i of r.issues || []) byCode[i.code] = (byCode[i.code] || 0) + 1;
    audits.push({
      business: b,
      runAt: last.run_at,
      pageCount: rows.length,
      averageScore: rows.length ? Math.round(rows.reduce((s, r) => s + (r.score || 0), 0) / rows.length) : null,
      errors: count('error'),
      warnings: count('warn'),
      topIssues: Object.entries(byCode).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([code, n]) => ({ code, n })),
      pages: rows,
    });
  }

  let serpQ = supabase.from('blog_serp_research').select('id, created_at, business_id, keyword, source, intent, recommended_format, recommended_length, angle, questions, top_results').order('created_at', { ascending: false }).limit(24);
  if (slug !== 'all') {
    const b = (businesses || []).find(x => x.slug === slug);
    if (b) serpQ = serpQ.eq('business_id', b.id);
  }
  const { data: serp } = await serpQ;

  return NextResponse.json({
    rulebook: rulebook ? { createdAt: rulebook.created_at, summary: rulebook.summary, rules: rulebook.rules, changes: rulebook.changes, sources: rulebook.sources } : null,
    limits: limitsFrom(rulebook),
    audits,
    serp: (serp || []).map(s => ({ ...s, business: bizById.get(s.business_id) || null })),
  });
}
