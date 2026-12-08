import { NextResponse } from 'next/server';
import { recommendNextPosts } from '@/lib/content-strategist.js';
import { startDraft, startRewrite, runNextStep, STEP_SECONDS } from '@/lib/pipeline.js';
import { publishPost } from '@/lib/publish.js';
import { planLocalTopics } from '@/lib/local-topics.js';
import supabase from '@/lib/supabase.js';

export const maxDuration = 300;

// Leave headroom under Vercel's 300s limit.
const BUDGET_MS = 285 * 1000;

async function logCron(entry) {
  try { await supabase.from('blog_cron_logs').insert(entry); } catch { /* optional table */ }
}

/**
 * GET /api/cron/autopilot?business=voiceai-connect
 *
 * The autopilot only ever prepares drafts. Nothing is published unless Gibson
 * approved it on the review screen. Each run, in order:
 *   1. Publish a post Gibson approved that is still waiting to go out.
 *   2. Move the oldest in-progress draft forward (write, check, fix), as many
 *      steps as fit in the time left.
 *   3. If nothing is in progress, start one new draft, but only when this
 *      business has room: fewer drafts waiting for Gibson than its limit, and
 *      under its monthly post limit.
 * When a draft finishes it lands in Review and Gibson gets a text.
 */
export async function GET(request) {
  const started = Date.now();
  const { searchParams } = new URL(request.url);
  const businessSlug = searchParams.get('business') || 'callbird';
  const authHeader = request.headers.get('authorization');
  const userAgent = request.headers.get('user-agent') || 'unknown';
  const cronLog = {
    business_slug: businessSlug,
    invoked_at: new Date().toISOString(),
    user_agent: userAgent.substring(0, 200),
    auth_present: !!authHeader,
    auth_match: authHeader === `Bearer ${process.env.CRON_SECRET}`,
    is_vercel_cron: userAgent.includes('vercel-cron'),
    result: null,
    error: null,
  };

  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    cronLog.result = 'auth_failed';
    await logCron(cronLog);
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const steps = [];
  const timeLeft = () => BUDGET_MS - (Date.now() - started);

  try {
    const { data: biz } = await supabase.from('blog_businesses').select('*').eq('slug', businessSlug).single();
    if (!biz) {
      cronLog.result = 'business_not_found';
      await logCron(cronLog);
      return NextResponse.json({ error: `Business "${businessSlug}" not found` }, { status: 404 });
    }

    // Autopilot off: do nothing at all (posts Gibson already approved still go out).
    const autopilotOn = biz.active !== false;

    // 1. Approved by Gibson but not out yet (a publish error earlier).
    const { data: approved } = await supabase.from('blog_generated_posts')
      .select('id, title').eq('business_id', biz.id).eq('status', 'approved')
      .order('reviewed_at', { ascending: true }).limit(1).maybeSingle();
    if (approved) {
      try {
        await publishPost(approved.id, { skipCadence: true });
        steps.push({ step: 'publish_approved', id: approved.id });
      } catch (err) {
        steps.push({ step: 'publish_approved', id: approved.id, error: err.message });
      }
    }

    if (!autopilotOn) {
      cronLog.result = approved ? 'paused_published_approved' : 'paused';
      await logCron(cronLog);
      return NextResponse.json({ success: true, business: businessSlug, result: cronLog.result, steps });
    }

    // 2. Advance in-progress drafts as far as time allows.
    let started_new = false;
    for (;;) {
      const { data: inFlight } = await supabase.from('blog_generated_posts')
        .select('id, pipeline_step, title').eq('business_id', biz.id).eq('status', 'pending')
        .in('pipeline_step', [1, 2, 3]).order('created_at', { ascending: true }).limit(1).maybeSingle();

      if (inFlight) {
        const need = (STEP_SECONDS[inFlight.pipeline_step] || 200) * 1000;
        if (timeLeft() < need && steps.some(s => s.step !== 'publish_approved')) break;
        try {
          const after = await runNextStep(inFlight.id);
          steps.push({ step: `step_${inFlight.pipeline_step}`, id: inFlight.id, now: after?.status, pipeline_step: after?.pipeline_step });
          if (after?.status !== 'pending') break; // landed in review
        } catch (err) {
          steps.push({ step: `step_${inFlight.pipeline_step}`, id: inFlight.id, error: err.message });
          break;
        }
        continue;
      }

      // 3. Nothing in progress: start a new draft if there is room.
      if (started_new || timeLeft() < STEP_SECONDS.research * 1000) break;
      const room = await hasRoom(biz);
      if (!room.ok) { steps.push({ step: 'no_new_draft', reason: room.reason }); break; }

      const topic = await nextTopic(biz);
      if (topic?.planned !== undefined) { steps.push({ step: 'planned_topics', ...topic }); break; }
      if (!topic) { steps.push({ step: 'no_new_draft', reason: 'No topic available' }); break; }

      const res = topic.rewritePostId
        ? await startRewrite(topic.rewritePostId, { notes: topic.notes, queueId: topic.queueId })
        : await startDraft(biz.slug, { ...topic, origin: 'autopilot' });
      started_new = true;
      if (res.blocked) {
        steps.push({ step: 'topic_skipped', keyword: topic.keyword, reason: res.reason });
        if (topic.queueId) await supabase.from('blog_content_queue').update({ status: 'skipped', notes: `Skipped: ${res.reason}` }).eq('id', topic.queueId);
        break;
      }
      steps.push({ step: topic.rewritePostId ? 'rewrite_research' : 'research', id: res.post.id, keyword: topic.keyword });
    }

    cronLog.result = steps.length ? steps.map(s => s.error ? `${s.step}:error` : s.step).join(',').slice(0, 200) : 'idle';
    await logCron(cronLog);
    return NextResponse.json({ success: true, business: businessSlug, steps, elapsed_ms: Date.now() - started });
  } catch (err) {
    cronLog.result = 'fatal_error';
    cronLog.error = String(err.message).substring(0, 500);
    await logCron(cronLog);
    return NextResponse.json({ error: err.message, steps }, { status: 500 });
  }
}

// Room for a new draft: under the waiting-for-review limit and the monthly limit.
async function hasRoom(biz) {
  const maxWaiting = Number.isFinite(biz.max_waiting_review) ? biz.max_waiting_review : 2;
  const { count: waiting } = await supabase.from('blog_generated_posts')
    .select('id', { count: 'exact', head: true })
    .eq('business_id', biz.id).in('status', ['awaiting_review', 'revision_needed']);
  if ((waiting || 0) >= maxWaiting) return { ok: false, reason: `${waiting} drafts already waiting for review` };

  const perMonth = Number.isFinite(biz.max_posts_per_month) ? biz.max_posts_per_month : 4;
  if (perMonth <= 0) return { ok: false, reason: 'Monthly limit is 0' };
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const { count: recent } = await supabase.from('blog_generated_posts')
    .select('id', { count: 'exact', head: true })
    .eq('business_id', biz.id).gte('created_at', since)
    .not('status', 'in', '(archived,rejected)')
    .or('origin.is.null,origin.neq.rewrite'); // rewrites of live posts do not count as new posts
  if ((recent || 0) >= perMonth) return { ok: false, reason: `${recent} drafts started in the last 30 days (limit ${perMonth})` };

  return { ok: true };
}

// Gibson's own ideas first (the Ideas list), then the topic planner.
async function nextTopic(biz) {
  const today = new Date().toISOString().split('T')[0];
  const local = biz.kind === 'local_service';

  // Rewrites of live posts come first and run as their own pass: while any are
  // queued, no new topics start.
  const { data: rw } = await supabase.from('blog_content_queue')
    .select('*').eq('business_id', biz.id).in('status', ['pending', 'queued']).not('rewrite_post_id', 'is', null)
    .order('priority', { ascending: false, nullsFirst: false }).order('created_at', { ascending: true })
    .limit(1).maybeSingle();
  if (rw) return { keyword: rw.target_keyword, rewritePostId: rw.rewrite_post_id, notes: rw.notes || '', queueId: rw.id };

  let q = supabase.from('blog_content_queue')
    .select('*').eq('business_id', biz.id).eq('status', 'pending').is('rewrite_post_id', null)
    .or(`scheduled_date.is.null,scheduled_date.lte.${today}`);
  // Local businesses: the planner ranks its topics, so the best one goes first.
  if (local) q = q.order('priority', { ascending: false, nullsFirst: false });
  const { data: queued } = await q.order('created_at', { ascending: true }).limit(1).maybeSingle();
  if (queued) {
    return {
      keyword: queued.target_keyword,
      postType: queued.post_type || 'guide',
      notes: queued.notes || '',
      titleSuggestion: queued.title_suggestion || null,
      queueId: queued.id,
    };
  }
  if (biz.allow_ai_topics === false) return null;
  // Local businesses: plan a fresh batch of researched topics into the Ideas
  // list. The next run writes the best one (planning and writing do not both
  // fit in one run).
  if (local) {
    try { return await planLocalTopics(biz, 6); }
    catch (err) { return { planned: 0, error: err.message }; }
  }
  try {
    const strategy = await recommendNextPosts(biz.slug, 1);
    const rec = strategy?.recommendations?.[0];
    if (!rec) return null;
    return {
      keyword: rec.target_keyword || rec.keyword || rec.title,
      postType: rec.post_type || 'guide',
      notes: rec.notes || rec.rationale || '',
      titleSuggestion: rec.title || null,
      queueId: null,
    };
  } catch {
    return null;
  }
}
