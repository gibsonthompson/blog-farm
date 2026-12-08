import { NextResponse } from 'next/server';
import supabase from '@/lib/supabase.js';

export const dynamic = 'force-dynamic';

function parse(text) { try { return JSON.parse(text || ''); } catch { return {}; } }

/**
 * GET /api/overview
 * Everything the dashboard needs in one call: businesses, what is waiting for
 * review, what is being written, and recent published posts with their Search
 * Console numbers.
 */
export async function GET() {
  const { data: businesses } = await supabase.from('blog_businesses')
    .select('id, slug, name, domain, active, publish_mode, blog_file_prefix, knowledge_url, max_waiting_review, max_posts_per_month, allow_ai_topics, kind, market, run_hours, run_days, timezone, short_name, publish_days, publish_hour')
    .order('name');
  const bizById = new Map((businesses || []).map(b => [b.id, b]));

  const { data: open } = await supabase.from('blog_generated_posts')
    .select('id, business_id, title, primary_keyword, status, pipeline_step, step_attempts, qc_notes, word_count, created_at, updated_at, origin, revision_count')
    .in('status', ['pending', 'awaiting_review', 'revision_needed', 'approved'])
    .order('created_at', { ascending: false });

  const review = [];
  const inProgress = [];
  for (const p of open || []) {
    const biz = bizById.get(p.business_id);
    const qc = parse(p.qc_notes);
    const row = {
      id: p.id, title: p.title, keyword: p.primary_keyword, status: p.status,
      pipeline_step: p.pipeline_step, step_attempts: p.step_attempts, word_count: p.word_count,
      created_at: p.created_at, updated_at: p.updated_at, origin: p.origin, revision_count: p.revision_count,
      business: biz ? { slug: biz.slug, name: biz.name } : null,
      overall: qc.scores?.overall ?? null,
      verdict: qc.verdict || null,
      summary: qc.summary || '',
      problems: (qc.fact_errors || []).length + ((qc.validation?.errors) || []).length,
    };
    if (p.status === 'pending') inProgress.push(row); else review.push(row);
  }

  // Handed over and waiting for their publish day.
  const { data: sched } = await supabase.from('blog_generated_posts')
    .select('id, business_id, title, slug, status, scheduled_for, word_count')
    .in('status', ['submitted', 'scheduled'])
    .order('scheduled_for', { ascending: true });
  const scheduled = (sched || []).map(p => {
    const biz = bizById.get(p.business_id);
    return {
      id: p.id, title: p.title, slug: p.slug, status: p.status, scheduled_for: p.scheduled_for, word_count: p.word_count,
      url: biz ? `https://${biz.domain}/blog/${p.slug}` : null,
      business: biz ? { slug: biz.slug, name: biz.name, timezone: biz.timezone } : null,
    };
  });

  // Next open publishing day per business.
  const nextSlot = new Map();
  await Promise.all((businesses || []).filter(b => (b.publish_days || []).length).map(async b => {
    const { data } = await supabase.rpc('blog_next_slot', { p_business_id: b.id });
    if (data) nextSlot.set(b.id, data);
  }));

  // Published in the last 120 days, farm and hand-built, with GSC numbers.
  const since = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const { data: pubs } = await supabase.from('blog_generated_posts')
    .select('id, business_id, title, slug, publish_date, word_count')
    .eq('status', 'published').gte('publish_date', since)
    .order('publish_date', { ascending: false }).limit(60);

  const { data: lastSnap } = await supabase.from('blog_post_performance')
    .select('snapshot_date').order('snapshot_date', { ascending: false }).limit(1).maybeSingle();
  const perfBySlug = new Map();
  if (lastSnap?.snapshot_date && pubs?.length) {
    const { data: existing } = await supabase.from('blog_existing_posts')
      .select('id, business_id, slug').in('slug', pubs.map(p => p.slug));
    const ids = (existing || []).map(e => e.id);
    if (ids.length) {
      const { data: perf } = await supabase.from('blog_post_performance')
        .select('post_id, clicks_28d, impressions_28d, position_28d')
        .eq('snapshot_date', lastSnap.snapshot_date).in('post_id', ids);
      const byId = new Map((perf || []).map(r => [r.post_id, r]));
      for (const e of existing || []) {
        const r = byId.get(e.id);
        if (r) perfBySlug.set(`${e.business_id}:${e.slug}`, r);
      }
    }
  }

  const published = (pubs || []).map(p => {
    const biz = bizById.get(p.business_id);
    const perf = perfBySlug.get(`${p.business_id}:${p.slug}`);
    const url = biz?.publish_mode === 'nextjs' ? `https://${biz.domain}/blog/${p.slug}` : `https://${biz?.domain}/${biz?.blog_file_prefix || 'blog-'}${p.slug}`;
    return {
      id: p.id, title: p.title, slug: p.slug, publish_date: p.publish_date, url,
      business: biz ? { slug: biz.slug, name: biz.name } : null,
      clicks: perf?.clicks_28d ?? null, impressions: perf?.impressions_28d ?? null,
      position: perf?.position_28d ? Number(perf.position_28d).toFixed(1) : null,
    };
  });

  // Counts per business for the Businesses screen.
  const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const { data: recent } = await supabase.from('blog_generated_posts')
    .select('business_id, status, created_at').gte('created_at', monthAgo)
    .not('status', 'in', '(archived,rejected)');
  const { data: ideas } = await supabase.from('blog_content_queue')
    .select('business_id, status, rewrite_post_id').in('status', ['pending', 'queued']);

  // Latest autopilot run per business (seo and knowledge jobs log here too).
  const { data: runs } = await supabase.from('blog_cron_logs')
    .select('business_slug, result, error, created_at')
    .gte('created_at', new Date(Date.now() - 7 * 864e5).toISOString())
    .order('created_at', { ascending: false }).limit(400);
  const lastRun = new Map();
  for (const r of runs || []) {
    if (lastRun.has(r.business_slug)) continue;
    if (/^(seo-|knowledge)/.test(r.result || '') || /^seo-/.test(r.error || '')) continue;
    lastRun.set(r.business_slug, r);
  }

  const bizRows = (businesses || []).map(b => ({
    last_run_at: lastRun.get(b.slug)?.created_at || null,
    last_run_result: lastRun.get(b.slug)?.error ? `error: ${lastRun.get(b.slug).error}` : (lastRun.get(b.slug)?.result || null),
    ...b,
    waiting: review.filter(r => r.business?.slug === b.slug).length,
    writing: inProgress.filter(r => r.business?.slug === b.slug).length,
    scheduled: scheduled.filter(r => r.business?.slug === b.slug).length,
    next_slot: nextSlot.get(b.id) || null,
    started_30d: (recent || []).filter(r => r.business_id === b.id).length,
    ideas_ready: (ideas || []).filter(i => i.business_id === b.id && i.status === 'pending' && !i.rewrite_post_id).length,
    rewrites_left: (ideas || []).filter(i => i.business_id === b.id && i.rewrite_post_id).length,
    ideas_suggested: (ideas || []).filter(i => i.business_id === b.id && i.status === 'queued' && !i.rewrite_post_id).length,
  }));

  return NextResponse.json({
    businesses: bizRows,
    review,
    inProgress,
    scheduled,
    published,
    publishedThisMonth: (pubs || []).filter(p => p.publish_date >= monthAgo.split('T')[0]).length,
    snapshotDate: lastSnap?.snapshot_date || null,
  });
}
