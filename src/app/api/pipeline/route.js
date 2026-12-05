import { NextResponse } from 'next/server';
import { startDraft, runNextStep } from '@/lib/pipeline.js';

export const maxDuration = 300;

/**
 * POST /api/pipeline
 *   { action: 'start', businessSlug, keyword, postType, notes, titleSuggestion, force }
 *       researches the topic and creates the draft (one call)
 *   { action: 'step', postId }
 *       runs the next step (write, check or fix). The dashboard calls this until
 *       the draft lands in review. Nothing here publishes.
 */
export async function POST(request) {
  const body = await request.json().catch(() => ({}));
  try {
    if (body.action === 'start') {
      const res = await startDraft(body.businessSlug, {
        keyword: body.keyword,
        postType: body.postType || 'guide',
        notes: body.notes || '',
        titleSuggestion: body.titleSuggestion || null,
        queueId: body.queueId || null,
        force: !!body.force,
        origin: 'manual',
      });
      if (res.blocked) return NextResponse.json({ blocked: true, reason: res.reason, conflicts: res.conflicts || [] }, { status: 409 });
      return NextResponse.json({ post: slim(res.post) });
    }
    if (body.action === 'step') {
      if (!body.postId) return NextResponse.json({ error: 'postId is required' }, { status: 400 });
      const post = await runNextStep(body.postId);
      return NextResponse.json({ post: slim(post) });
    }
    return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  } catch (err) {
    console.error('[pipeline]', err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

function slim(p) {
  if (!p) return null;
  return { id: p.id, title: p.title, status: p.status, pipeline_step: p.pipeline_step, step_attempts: p.step_attempts };
}
