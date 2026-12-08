import { NextResponse } from 'next/server';
import supabase from '@/lib/supabase.js';
import { verifySessionToken, COOKIE_NAME, hasCronBearer } from '@/lib/auth.js';
import { checkHandWritten } from '@/lib/pipeline.js';
import { publishPost } from '@/lib/publish.js';
import { saveWritingBrief } from '@/lib/claude.js';

export const maxDuration = 300;
export const dynamic = 'force-dynamic';

async function authorized(request) {
  if (hasCronBearer(request)) return true;
  return verifySessionToken(request.cookies.get(COOKIE_NAME)?.value);
}

function parse(text) { try { return JSON.parse(text || ''); } catch { return {}; } }

/**
 * Hourly. No AI anywhere in here.
 * 1. Posts handed over from a claude.ai chat (status 'submitted'): run the site
 *    checks. Pass: 'scheduled'. Fail: Review, with a text to Gibson.
 * 2. Scheduled posts whose time has come: publish them.
 * 3. Refresh the writing brief of any business that changed, and any brief
 *    older than a day, so the next chat sees the current posts and schedule.
 */
export async function GET(request) {
  if (!(await authorized(request))) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const t0 = Date.now();
  const out = { checked: [], flagged: [], published: [], failed: [], briefs: [] };
  const touched = new Set();
  const { data: businesses } = await supabase.from('blog_businesses').select('*');
  const bizById = new Map((businesses || []).map(b => [b.id, b]));

  // 1. Check what was handed over.
  const { data: submitted } = await supabase.from('blog_generated_posts')
    .select('*').eq('status', 'submitted').order('created_at', { ascending: true }).limit(20);
  for (const post of submitted || []) {
    const biz = bizById.get(post.business_id);
    if (!biz) continue;
    try {
      const { post: done } = await checkHandWritten(post, biz);
      (done?.status === 'scheduled' ? out.checked : out.flagged).push(`${biz.slug}: ${done?.title || post.title}`);
      touched.add(biz.slug);
    } catch (err) {
      out.failed.push(`${biz.slug}: check "${post.title}": ${err.message}`);
    }
  }

  // 2. Publish what is due.
  const { data: due } = await supabase.from('blog_generated_posts')
    .select('id, business_id, title, generation_prompt').eq('status', 'scheduled')
    .lte('scheduled_for', new Date().toISOString()).order('scheduled_for', { ascending: true }).limit(10);
  for (const post of due || []) {
    const biz = bizById.get(post.business_id);
    try {
      const result = await publishPost(post.id, { skipCadence: true });
      const queueId = parse(post.generation_prompt).queueId;
      if (queueId) await supabase.from('blog_content_queue').update({ status: 'published' }).eq('id', queueId);
      out.published.push(`${biz?.slug}: ${post.title}${(result.errors || []).length ? ` (warnings: ${result.errors.map(e => e.step).join(', ')})` : ''}`);
      touched.add(biz?.slug);
    } catch (err) {
      // Stays scheduled, so the next hour tries again.
      out.failed.push(`${biz?.slug}: publish "${post.title}": ${err.message}`);
    }
  }

  // 3. Keep the writing briefs current.
  const { data: briefs } = await supabase.from('blog_writing_briefs').select('business_id, updated_at');
  const briefAt = new Map((briefs || []).map(b => [b.business_id, Date.parse(b.updated_at)]));
  for (const biz of businesses || []) {
    if ((biz.publish_mode || 'static') !== 'nextjs' || !(biz.publish_days || []).length) continue;
    const stale = !briefAt.has(biz.id) || Date.now() - briefAt.get(biz.id) > 20 * 3600 * 1000;
    if (!stale && !touched.has(biz.slug)) continue;
    if (Date.now() - t0 > 220 * 1000) break;
    try { await saveWritingBrief(biz.slug); out.briefs.push(biz.slug); }
    catch (err) { out.failed.push(`${biz.slug}: brief: ${err.message}`); }
  }

  const worked = out.checked.length + out.flagged.length + out.published.length + out.failed.length;
  if (worked) {
    await supabase.from('blog_cron_logs').insert({
      business_slug: 'all', is_vercel_cron: true, auth_present: true, auth_match: true,
      result: `publish: ${JSON.stringify(out)}`.slice(0, 1500),
      error: out.failed.length ? out.failed.join(' | ').slice(0, 500) : null,
    }).then(() => {}, () => {});
  }
  return NextResponse.json({ ok: true, seconds: Math.round((Date.now() - t0) / 1000), ...out });
}
