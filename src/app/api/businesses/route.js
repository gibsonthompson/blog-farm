import { NextResponse } from 'next/server';
import supabase from '@/lib/supabase.js';
import { checkKnowledge } from '@/lib/knowledge.js';
import { TIMEZONES } from '@/lib/schedule.js';

/**
 * GET  /api/businesses?knowledge=slug   checks that business's knowledge source
 * POST { slug, active, allow_ai_topics, max_waiting_review, max_posts_per_month, knowledge_url, run_hours, run_days, publish_days, publish_hour, timezone }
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
  // Schedule: the hours (0-23, in the business's time zone) and days (0 = Sunday) the autopilot runs.
  const ints = (arr, lo, hi) => [...new Set((Array.isArray(arr) ? arr : []).map(n => parseInt(n, 10)).filter(n => Number.isInteger(n) && n >= lo && n <= hi))].sort((a, b) => a - b);
  if (body.run_hours !== undefined) u.run_hours = ints(body.run_hours, 0, 23);
  if (body.run_days !== undefined) {
    const d = ints(body.run_days, 0, 6);
    if (!d.length) return NextResponse.json({ error: 'Pick at least one day' }, { status: 400 });
    u.run_days = d;
  }
  // Publishing: the weekdays (0 = Sunday) and the hour scheduled posts go live.
  if (body.publish_days !== undefined) u.publish_days = ints(body.publish_days, 0, 6);
  if (body.publish_hour !== undefined && Number.isFinite(parseInt(body.publish_hour, 10))) u.publish_hour = int(body.publish_hour, 0, 23);
  if (typeof body.timezone === 'string') {
    if (!TIMEZONES.some(t => t.value === body.timezone)) return NextResponse.json({ error: 'Unknown time zone' }, { status: 400 });
    u.timezone = body.timezone;
  }
  if (!Object.keys(u).length) return NextResponse.json({ error: 'Nothing to update' }, { status: 400 });
  const { error } = await supabase.from('blog_businesses').update(u).eq('slug', body.slug);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
