import { NextResponse } from 'next/server';
import supabase from '@/lib/supabase.js';
import { publishPost } from '@/lib/publish.js';
import { requestChanges, rejectDraft, titleCase } from '@/lib/pipeline.js';
import { latestRulebook, limitsFrom } from '@/lib/seo-research.js';

export const maxDuration = 300;

function parse(text) { try { return JSON.parse(text || ''); } catch { return {}; } }

/**
 * GET /api/review?id=...   the draft, its business, and the editor's review
 */
export async function GET(request) {
  const id = new URL(request.url).searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'id is required' }, { status: 400 });
  const { data: post } = await supabase.from('blog_generated_posts')
    .select('*, blog_businesses(id, slug, name, domain, publish_mode, blog_file_prefix, timezone)')
    .eq('id', id).maybeSingle();
  if (!post) return NextResponse.json({ error: 'Post not found' }, { status: 404 });

  const qc = parse(post.qc_notes);
  const research = parse(post.generation_prompt).research || {};
  const biz = post.blog_businesses;
  // A rewrite replaces a live post: it goes live at that post's address.
  let rewriteOf = null;
  if (post.rewrite_of) {
    const { data: orig } = await supabase.from('blog_generated_posts').select('id, slug, title, publish_date, word_count').eq('id', post.rewrite_of).maybeSingle();
    if (orig) rewriteOf = { ...orig, url: `https://${biz.domain}/blog/${orig.slug}` };
  }
  const liveUrl = rewriteOf ? rewriteOf.url : biz.publish_mode === 'nextjs'
    ? `https://${biz.domain}/blog/${post.slug}`
    : `https://${biz.domain}/${biz.blog_file_prefix || 'blog-'}${post.slug}`;

  return NextResponse.json({
    post: {
      id: post.id, title: post.title, slug: post.slug, status: post.status,
      pipeline_step: post.pipeline_step, meta_description: post.meta_description,
      primary_keyword: post.primary_keyword, category: post.category, excerpt: post.excerpt,
      word_count: post.word_count, created_at: post.created_at, publish_date: post.publish_date,
      reviewed_at: post.reviewed_at, review_notes: post.review_notes, revision_count: post.revision_count,
      html: articleOnly(post.html_content || ''), origin: post.origin, scheduled_for: post.scheduled_for,
    },
    business: { slug: biz.slug, name: biz.name, domain: biz.domain, publish_mode: biz.publish_mode, timezone: biz.timezone },
    liveUrl,
    rewriteOf,
    review: {
      verdict: qc.verdict || null,
      summary: qc.summary || '',
      scores: qc.scores || post.qc_score || {},
      fact_errors: qc.fact_errors || [],
      issues: qc.issues || [],
      suggestions: qc.suggestions || [],
      invented_sources: qc.hallucination_flags || [],
      validation: qc.validation || post.validation || { errors: [], warnings: [] },
    },
    research: {
      search_intent: research.search_intent || '',
      unique_angle: research.unique_angle || '',
      sources: (research.external_urls || []).map(u => ({ url: u.url, title: u.title })),
    },
  });
}

// Static (CallBird) drafts are full pages; the review screen only needs the article.
function articleOnly(html) {
  const a = html.match(/<article[\s\S]*<\/article>/i);
  let out = a ? a[0] : html;
  out = out.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '');
  return out;
}

/**
 * POST /api/review
 *   { id, action: 'save', title, meta_description }      edit the title / description
 *   { id, action: 'approve', title?, meta_description? }  publish now
 *   { id, action: 'changes', notes }                       rewrite with notes (then the page runs /api/pipeline step)
 *   { id, action: 'reject', reason }                       drop it; the reason teaches the writer
 */
export async function POST(request) {
  const body = await request.json().catch(() => ({}));
  const { id, action } = body;
  if (!id || !action) return NextResponse.json({ error: 'id and action are required' }, { status: 400 });

  try {
    if (action === 'save' || action === 'approve') {
      const edits = {};
      const limits = limitsFrom(await latestRulebook().catch(() => null));
      const clean = (v) => String(v).replace(/\s*\u2014\s*/g, ': ').replace(/\s+/g, ' ').trim();
      if (typeof body.title === 'string' && body.title.trim()) {
        const t = titleCase(clean(body.title));
        if (t.length > limits.title_max_chars) return NextResponse.json({ error: `The title is ${t.length} characters. Keep it to ${limits.title_max_chars} or less so Google shows all of it.` }, { status: 400 });
        edits.title = t;
      }
      if (typeof body.meta_description === 'string') {
        const d = clean(body.meta_description);
        if (d.length > limits.meta_desc_max || d.length < limits.meta_desc_min) return NextResponse.json({ error: `The description is ${d.length} characters. Make it ${limits.meta_desc_min} to ${limits.meta_desc_max}.` }, { status: 400 });
        edits.meta_description = d;
      }
      if (Object.keys(edits).length) {
        edits.updated_at = new Date().toISOString();
        await supabase.from('blog_generated_posts').update(edits).eq('id', id);
      }
      if (action === 'save') return NextResponse.json({ ok: true });
    }

    if (action === 'approve') {
      const { data: post } = await supabase.from('blog_generated_posts').select('id, status, generation_prompt').eq('id', id).single();
      if (!post) return NextResponse.json({ error: 'Post not found' }, { status: 404 });
      if (!['awaiting_review', 'revision_needed', 'approved', 'scheduled'].includes(post.status)) {
        return NextResponse.json({ error: `This post is ${post.status}, it can't be approved from here.` }, { status: 409 });
      }
      // Mark approved first so a publish hiccup is retried by the autopilot
      // instead of being lost.
      await supabase.from('blog_generated_posts').update({ status: 'approved', reviewed_at: new Date().toISOString() }).eq('id', id);
      try {
        const result = await publishPost(id, { skipCadence: true });
        const queueId = parse(post.generation_prompt).queueId;
        if (queueId) await supabase.from('blog_content_queue').update({ status: 'published' }).eq('id', queueId);
        return NextResponse.json({ ok: true, published: true, warnings: (result.errors || []).map(e => `${e.step}: ${e.error}`) });
      } catch (err) {
        return NextResponse.json({ ok: true, published: false, error: `Approved, but publishing failed: ${err.message}. It will retry on the next autopilot run.` });
      }
    }

    if (action === 'changes') {
      await requestChanges(id, body.notes);
      return NextResponse.json({ ok: true });
    }

    // A hand-written post that failed a site check: keep its publishing day anyway.
    if (action === 'keep_schedule') {
      const { data: post } = await supabase.from('blog_generated_posts').select('id, status, scheduled_for').eq('id', id).single();
      if (!post?.scheduled_for || post.status !== 'revision_needed') return NextResponse.json({ error: 'This post has no publishing day to keep.' }, { status: 409 });
      await supabase.from('blog_generated_posts').update({ status: 'scheduled', reviewed_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', id);
      return NextResponse.json({ ok: true });
    }

    if (action === 'reject') {
      await rejectDraft(id, body.reason || '');
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
