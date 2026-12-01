import { NextResponse } from 'next/server';
import {
  dailyPerformanceSnapshot, analyzeWinningPatterns, detectCannibalization,
  discoverContentGaps, analyzeUnderperformers,
} from '@/lib/performance.js';
import supabase from '@/lib/supabase.js';

export const maxDuration = 120;

/**
 * GET /api/performance?business=rsa
 * Dashboard view for ONE business: latest numbers per post, farm vs hand-built
 * comparison, cleanup candidates, pending cannibalization alerts, and the
 * business's publishing controls.
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const businessSlug = searchParams.get('business') || 'callbird';
  try {
    const { data: biz } = await supabase.from('blog_businesses')
      .select('id, slug, name, domain, active, gsc_property_url, max_posts_per_month, min_days_between, allow_ai_topics, require_gsc, publish_mode')
      .eq('slug', businessSlug).single();
    if (!biz) return NextResponse.json({ error: 'Business not found' }, { status: 404 });

    const settings = {
      active: biz.active !== false,
      gscConnected: !!biz.gsc_property_url,
      maxPostsPerMonth: biz.max_posts_per_month,
      minDaysBetween: biz.min_days_between,
      allowAiTopics: !!biz.allow_ai_topics,
      requireGsc: biz.require_gsc !== false,
    };

    const { data: posts } = await supabase.from('blog_existing_posts')
      .select('id, title, slug, url, primary_keyword, category, publish_date').eq('business_id', biz.id)
      .or('status.is.null,status.neq.retired');
    const { data: generated } = await supabase.from('blog_generated_posts')
      .select('slug, status, publish_date').eq('business_id', biz.id);
    const farmSlugs = new Set((generated || []).filter(g => g.status === 'published').map(g => g.slug));
    const thirtyAgo = new Date(Date.now() - 30 * 864e5).toISOString().split('T')[0];
    const publishedLast30 = (generated || []).filter(g => g.status === 'published' && g.publish_date && g.publish_date >= thirtyAgo).length;

    const postIds = (posts || []).map(p => p.id);
    let results = [];
    let snapshotDate = null;
    if (postIds.length && settings.gscConnected) {
      const { data: latestRow } = await supabase.from('blog_post_performance')
        .select('snapshot_date').in('post_id', postIds)
        .order('snapshot_date', { ascending: false }).limit(1).maybeSingle();
      snapshotDate = latestRow?.snapshot_date || null;
      if (snapshotDate) {
        const { data: snapshots } = await supabase.from('blog_post_performance')
          .select('post_id, clicks_28d, impressions_28d, ctr_28d, position_28d, clicks_prev_28d, impressions_prev_28d, performance_tier, tier_reason, ai_overview_likely, top_queries')
          .in('post_id', postIds).eq('snapshot_date', snapshotDate);
        const postMap = new Map(posts.map(p => [p.id, p]));
        results = (snapshots || []).map(s => {
          const post = postMap.get(s.post_id);
          return { ...s, post, isFarm: farmSlugs.has(post?.slug) };
        }).filter(r => r.post);
      }
    }

    const tiers = {};
    for (const r of results) { const t = r.performance_tier || 'unknown'; tiers[t] = (tiers[t] || 0) + 1; }

    const group = (rows) => {
      const n = rows.length;
      const clicks = rows.reduce((s, r) => s + (r.clicks_28d || 0), 0);
      return {
        posts: n,
        clicks,
        impressions: rows.reduce((s, r) => s + (r.impressions_28d || 0), 0),
        clicksPerPost: n ? Math.round((clicks / n) * 100) / 100 : 0,
        zeroImpressionPosts: rows.filter(r => !r.impressions_28d).length,
      };
    };
    const farm = group(results.filter(r => r.isFarm));
    const handBuilt = group(results.filter(r => !r.isFarm));

    // Cleanup candidates: live 90+ days and Google showed them fewer than 10 times in 28 days.
    const ageDays = (d) => d ? Math.floor((Date.now() - new Date(d).getTime()) / 864e5) : null;
    const cleanup = results
      .filter(r => (ageDays(r.post.publish_date) ?? 999) >= 90 && (r.impressions_28d || 0) < 10)
      .sort((a, b) => (a.impressions_28d || 0) - (b.impressions_28d || 0))
      .map(r => ({
        title: r.post.title, slug: r.post.slug, url: r.post.url,
        impressions: r.impressions_28d || 0, clicks: r.clicks_28d || 0,
        ageDays: ageDays(r.post.publish_date), isFarm: r.isFarm, tier: r.performance_tier,
      }));

    const { data: patternsRow } = await supabase.from('blog_winning_patterns')
      .select('patterns, updated_at, sample_size').eq('business_id', biz.id).maybeSingle();
    const { data: alerts } = await supabase.from('blog_cannibalization_alerts')
      .select('*').eq('business_id', biz.id).eq('resolution', 'pending').order('detected_at', { ascending: false }).limit(20);
    const { count: alertCount } = await supabase.from('blog_cannibalization_alerts')
      .select('id', { count: 'exact', head: true }).eq('business_id', biz.id).eq('resolution', 'pending');

    return NextResponse.json({
      business: { slug: biz.slug, name: biz.name, domain: biz.domain },
      settings,
      publishedLast30,
      snapshotDate,
      posts: results.sort((a, b) => b.clicks_28d - a.clicks_28d),
      tierSummary: tiers,
      totalClicks: results.reduce((s, r) => s + (r.clicks_28d || 0), 0),
      totalClicksPrev: results.reduce((s, r) => s + (r.clicks_prev_28d || 0), 0),
      totalImpressions: results.reduce((s, r) => s + (r.impressions_28d || 0), 0),
      totalImpressionsPrev: results.reduce((s, r) => s + (r.impressions_prev_28d || 0), 0),
      farm,
      handBuilt,
      cleanup,
      winningPatterns: patternsRow?.patterns || null,
      cannibalizationAlerts: alerts || [],
      cannibalizationAlertCount: alertCount || 0,
    });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

/**
 * POST /api/performance
 * Actions: snapshot (daily), patterns (weekly), cannibalization (weekly)
 */
export async function POST(request) {
  try {
    const body = await request.json();
    const { action = 'snapshot', businessSlug = 'callbird' } = body;
    const { data: biz } = await supabase.from('blog_businesses').select('id').eq('slug', businessSlug).single();
    if (!biz) return NextResponse.json({ error: 'Business not found' }, { status: 404 });

    switch (action) {
      case 'snapshot': return NextResponse.json({ success: true, ...await dailyPerformanceSnapshot(biz.id) });
      case 'patterns': return NextResponse.json({ success: true, ...await analyzeWinningPatterns(biz.id) });
      case 'cannibalization': return NextResponse.json({ success: true, ...await detectCannibalization(biz.id) });
      case 'gaps': return NextResponse.json({ success: true, ...await discoverContentGaps(biz.id) });
      case 'underperformers': return NextResponse.json({ success: true, ...await analyzeUnderperformers(biz.id) });
      default: return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
    }
  } catch (err) {
    console.error('[Performance]', err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}