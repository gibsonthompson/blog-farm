import { NextResponse } from 'next/server';
import supabase from '@/lib/supabase.js';
import { recommendNextPosts } from '@/lib/content-strategist.js';

export const maxDuration = 300;

const POST_TYPES = ['guide', 'how-to', 'comparison', 'cost-analysis', 'industry', 'statistics', 'about'];

async function bizFor(slug) {
  const { data } = await supabase.from('blog_businesses').select('id, slug').eq('slug', slug).maybeSingle();
  return data;
}

/**
 * Ideas = blog_content_queue.
 *   status 'pending'  an idea Gibson wants written (the autopilot takes these in order)
 *   status 'queued'   an AI suggestion waiting for Gibson to keep or drop
 *
 * GET  /api/ideas?business=slug
 * POST { action: 'add', businessSlug, keyword, postType, notes, title }
 *      { action: 'keep', id }        suggestion -> idea
 *      { action: 'delete', id }
 *      { action: 'suggest', businessSlug, count }   AI suggestions from the topic planner
 */
export async function GET(request) {
  const slug = new URL(request.url).searchParams.get('business');
  const biz = slug ? await bizFor(slug) : null;
  if (!biz) return NextResponse.json({ error: 'Business not found' }, { status: 404 });
  const { data } = await supabase.from('blog_content_queue')
    .select('id, target_keyword, post_type, title_suggestion, notes, status, created_at, generated_post_id')
    .eq('business_id', biz.id)
    .is('rewrite_post_id', null) // rewrites of live posts have their own pass, not the Ideas list
    .in('status', ['pending', 'queued', 'generating', 'in_review'])
    .order('created_at', { ascending: true });
  return NextResponse.json({ ideas: data || [] });
}

export async function POST(request) {
  const body = await request.json().catch(() => ({}));
  try {
    if (body.action === 'add') {
      const biz = await bizFor(body.businessSlug);
      if (!biz) return NextResponse.json({ error: 'Business not found' }, { status: 404 });
      const keyword = String(body.keyword || '').trim();
      if (!keyword) return NextResponse.json({ error: 'Add a topic' }, { status: 400 });
      const { data, error } = await supabase.from('blog_content_queue').insert({
        business_id: biz.id,
        target_keyword: keyword.slice(0, 200),
        post_type: POST_TYPES.includes(body.postType) ? body.postType : 'guide',
        title_suggestion: (body.title || '').trim() || null,
        notes: (body.notes || '').trim() || null,
        status: 'pending',
      }).select().single();
      if (error) throw new Error(error.message);
      return NextResponse.json({ idea: data });
    }
    if (body.action === 'keep') {
      await supabase.from('blog_content_queue').update({ status: 'pending' }).eq('id', body.id);
      return NextResponse.json({ ok: true });
    }
    if (body.action === 'delete') {
      await supabase.from('blog_content_queue').delete().eq('id', body.id).in('status', ['pending', 'queued', 'skipped']);
      return NextResponse.json({ ok: true });
    }
    if (body.action === 'suggest') {
      const biz = await bizFor(body.businessSlug);
      if (!biz) return NextResponse.json({ error: 'Business not found' }, { status: 404 });
      const count = Math.min(Math.max(parseInt(body.count, 10) || 5, 1), 8);
      const strategy = await recommendNextPosts(biz.slug, count);
      const recs = strategy?.recommendations || [];
      const rows = recs.filter(r => r.target_keyword || r.keyword).map(r => ({
        business_id: biz.id,
        target_keyword: String(r.target_keyword || r.keyword).slice(0, 200),
        post_type: POST_TYPES.includes(r.post_type) ? r.post_type : 'guide',
        title_suggestion: r.title || null,
        notes: [r.reasoning || r.notes || '', r.cluster ? `Cluster: ${r.cluster}` : ''].filter(Boolean).join(' | ') || null,
        status: 'queued',
      }));
      if (rows.length) await supabase.from('blog_content_queue').insert(rows);
      return NextResponse.json({ added: rows.length });
    }
    return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
