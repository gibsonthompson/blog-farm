import { NextResponse } from 'next/server';
import supabase from '@/lib/supabase.js';
import { checkKnowledge } from '@/lib/knowledge.js';

/**
 * GET  /api/businesses?knowledge=slug   checks that business's knowledge source
 * POST { slug, active, allow_ai_topics, max_waiting_review, max_posts_per_month, knowledge_url }
 */
export async function GET(request) {
  const slug = new URL(request.url).searchParams.get('knowledge');
  if (!slug) return NextResponse.json({ error: 'knowledge=slug is required' }, { status: 400 });
  const { data: biz } = await supabase.from('blog_businesses').select('slug, knowledge_url').eq('slug', slug).maybeSingle();
  if (!biz) return NextResponse.json({ error: 'Business not found' }, { status: 404 });
  if (!biz.knowledge_url) return NextResponse.json({ connected: false, chars: 0, none: true });
  return NextResponse.json(await checkKnowledge(biz));
}

export async function POST(request) {
  const body = await request.json().catch(() => ({}));
  if (!body.slug) return NextResponse.json({ error: 'slug is required' }, { status: 400 });
  const u = {};
  if (typeof body.active === 'boolean') u.active = body.active;
  if (typeof body.allow_ai_topics === 'boolean') u.allow_ai_topics = body.allow_ai_topics;
  const int = (v, lo, hi) => Math.min(Math.max(parseInt(v, 10), lo), hi);
  if (body.max_waiting_review !== undefined && Number.isFinite(parseInt(body.max_waiting_review, 10))) u.max_waiting_review = int(body.max_waiting_review, 0, 20);
  if (body.max_posts_per_month !== undefined && Number.isFinite(parseInt(body.max_posts_per_month, 10))) u.max_posts_per_month = int(body.max_posts_per_month, 0, 60);
  if (typeof body.knowledge_url === 'string') {
    const url = body.knowledge_url.trim();
    if (url && !/^https:\/\//i.test(url)) return NextResponse.json({ error: 'The knowledge source must be an https:// link' }, { status: 400 });
    u.knowledge_url = url || null;
  }
  if (!Object.keys(u).length) return NextResponse.json({ error: 'Nothing to update' }, { status: 400 });
  const { error } = await supabase.from('blog_businesses').update(u).eq('slug', body.slug);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
