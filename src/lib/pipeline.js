import supabase from './supabase.js';
import { latestRulebook, limitsFrom } from './seo-research.js';
import {
  runResearch, writeContent, reviseContent, wrapInTemplate,
  sanitizeGeneratedHtml, injectFaqSchema, loadBusinessContext,
} from './claude.js';
import { runQualityControl } from './quality-control.js';
import { validatePost } from './post-validation.js';
import { validateNextjsPost } from './post-validation-nextjs.js';
import { validateKeywordUniqueness, validatePostUniqueness } from './dedup-validator.js';
import { extractContentAttributes } from './performance.js';
import { notifyReviewReady } from './notify.js';
import { syncSite, ownedPhraseConflict, addressConflict, liveSlugs } from './site-sync.js';
import { getKnowledge } from './knowledge.js';

/*
 * ONE PIPELINE FOR EVERY DRAFT (autopilot and the Write A Post button).
 * Nothing here publishes. Every draft ends in front of Gibson.
 *
 *   status 'pending', pipeline_step 1  researched      -> next: write
 *   status 'pending', pipeline_step 2  written         -> next: check
 *   status 'pending', pipeline_step 3  fixes queued    -> next: fix, then check again
 *   status 'awaiting_review'           ready for Gibson (texted)
 *   status 'revision_needed'           reached Gibson with open problems (texted)
 *   status 'published' / 'rejected'   Gibson decided
 *
 * Each step is one model call and fits inside a single 300s function. The
 * autopilot and the dashboard both call runNextStep() until the draft lands.
 */

export const STEP_LABELS = { 1: 'Writing', 2: 'Checking', 3: 'Fixing' };
// Rough seconds per step, used by the autopilot to decide whether another step
// fits in the time it has left.
export const STEP_SECONDS = { research: 120, 1: 210, 2: 170, 3: 210 };
const MAX_STEP_ATTEMPTS = 3;
const MAX_AUTO_FIXES = 1;

export function slugify(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').substring(0, 80);
}

function wordCount(html) {
  return String(html || '').replace(/<[^>]*>/g, ' ').split(/\s+/).filter(Boolean).length;
}

function parseJson(text, fallback) {
  try { return JSON.parse(text || ''); } catch { return fallback; }
}

async function logStep(postId, step, status, details, ms) {
  try { await supabase.from('blog_generation_logs').insert({ post_id: postId, step, status, details, duration_ms: ms }); } catch { /* ignore */ }
}

// ─────────────────────────────────────────────────────────
//  START: topic -> research -> draft row
// ─────────────────────────────────────────────────────────

// The address a draft will be live at: its own slug, or for a rewrite the
// slug of the post it replaces (the draft row carries a temporary slug).
export function liveSlugOf(post) {
  return post?.rewrite_of ? String(post.slug || '').replace(/--rewrite-[a-z0-9]+$/, '') : post?.slug;
}

// Plain text of a post, for the rewrite prompt.
function postText(html) {
  return String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<h([2-4])[^>]*>/gi, (_, n) => `\n${'#'.repeat(Number(n))} `)
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|li|tr|h[2-4])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

/**
 * startRewrite(postId, { notes, queueId })
 * A fresh, researched rewrite of a post that is already live. The draft goes
 * through the normal write, check and fix steps and the owner's review. On
 * approval it replaces the live post's content at the same address (publish.js);
 * the address, publish date and inbound links stay the same.
 */
export async function startRewrite(postId, opts = {}) {
  const { notes = '', queueId = null } = opts;
  const { data: orig } = await supabase.from('blog_generated_posts').select('*').eq('id', postId).single();
  if (!orig) throw new Error('The post to rewrite was not found');
  if (orig.status !== 'published') return { blocked: true, reason: `"${orig.title}" is not live (${orig.status}), so there is nothing to rewrite.` };
  const { data: open } = await supabase.from('blog_generated_posts').select('id, status')
    .eq('rewrite_of', orig.id).in('status', ['pending', 'awaiting_review', 'revision_needed', 'approved']).limit(1).maybeSingle();
  if (open) return { blocked: true, reason: `"${orig.title}" already has a rewrite in progress.` };

  const { data: biz } = await supabase.from('blog_businesses').select('*').eq('id', orig.business_id).single();
  const { data: brandKit } = await supabase.from('blog_brand_kits').select('*').eq('business_id', biz.id).maybeSingle();

  const t0 = Date.now();
  const keyword = orig.primary_keyword || orig.title;
  const rewriteNotes = [
    `This is a rewrite of a live post ("${orig.title}"). Check every claim the current version makes: find a source for each local fact, rule, rebate, fee and market price it states, and list the ones you cannot confirm under unverified.`,
    notes,
  ].filter(Boolean).join(' ');
  const research = await runResearch(keyword, orig.category || 'guide', biz, brandKit, rewriteNotes);

  const draftSlug = `${orig.slug}--rewrite-${Date.now().toString(36)}`;
  const { data: post, error } = await supabase.from('blog_generated_posts').insert({
    business_id: biz.id,
    title: orig.title,
    slug: draftSlug,
    primary_keyword: keyword,
    category: orig.category,
    cluster: orig.cluster,
    html_content: '',
    status: 'pending',
    pipeline_step: 1,
    origin: 'rewrite',
    rewrite_of: orig.id,
    generation_prompt: JSON.stringify({
      research, targetKeyword: keyword, postType: orig.category || 'guide', notes, queueId,
      rewrite: { id: orig.id, slug: orig.slug, title: orig.title, text: postText(orig.html_content).slice(0, 30000) },
    }),
    word_count: 0,
  }).select().single();
  if (error) throw new Error(`Could not save the rewrite: ${error.message}`);

  if (queueId) await supabase.from('blog_content_queue').update({ status: 'generating', generated_post_id: post.id }).eq('id', queueId);
  await logStep(post.id, 'research', 'success', { rewrite_of: orig.slug, stats: (research.verified_statistics || []).length, unverified: (research.unverified || []).length }, Date.now() - t0);
  return { post };
}

/**
 * startDraft(businessSlug, { keyword, postType, notes, titleSuggestion, queueId, origin, force })
 * Returns { post } or { blocked: true, reason, conflicts }.
 */
export async function startDraft(businessSlug, opts) {
  const { keyword, postType = 'guide', notes = '', titleSuggestion = null, queueId = null, origin = 'manual', force = false } = opts;
  if (!keyword || !String(keyword).trim()) throw new Error('A topic is required');
  const targetKeyword = String(keyword).trim();

  const { data: biz } = await supabase.from('blog_businesses').select('*').eq('slug', businessSlug).single();
  if (!biz) throw new Error(`Business "${businessSlug}" not found`);
  const { data: brandKit } = await supabase.from('blog_brand_kits').select('*').eq('business_id', biz.id).maybeSingle();

  const baseSlug = slugify(targetKeyword);

  // A slug already used by a live, retired or in-progress post is never reused.
  const { data: sameSlug } = await supabase.from('blog_generated_posts')
    .select('id, title, status').eq('business_id', biz.id).eq('slug', baseSlug);
  const taken = (sameSlug || []).find(r => !['rejected', 'archived'].includes(r.status));
  if (taken) return { blocked: true, reason: `That topic already has a post ("${taken.title}", ${taken.status}).`, conflicts: [taken] };
  const dead = (sameSlug || []).map(r => r.id);
  if (dead.length) {
    // Free the slug held by old rejected/archived drafts (their notes stay in the logs).
    await supabase.from('blog_generated_posts').update({ slug: `${baseSlug}-old-${Date.now().toString(36)}` }).in('id', dead);
  }

  // Bring the list of live posts in line with the site first, so the checks
  // below (and the writer's link list) see every hand-built post and none that
  // were removed or redirected.
  let registry = null;
  try { registry = (await syncSite(biz)).registry; } catch (err) { console.warn(`[site-sync] ${biz.slug}: ${err.message}`); }

  // Never on: a phrase a marketing page or a hand-built post owns, or an
  // address that already shows a page or redirects away. Not overridable,
  // because a post there would compete with that page or never be seen.
  const owned = ownedPhraseConflict(registry, targetKeyword);
  if (owned) return { blocked: true, reason: owned, conflicts: [] };
  const taken2 = await addressConflict(biz, baseSlug, { registry });
  if (taken2) return { blocked: true, reason: taken2, conflicts: [] };

  const sibling = await siblingConflict(biz, targetKeyword);
  if (sibling) return { blocked: true, reason: sibling, conflicts: [] };

  if (!force) {
    const dup = await validateKeywordUniqueness(biz.id, targetKeyword, postType, { failClosed: origin === 'autopilot' });
    if (!dup.safe) return { blocked: true, reason: dup.reason, conflicts: dup.conflicts };
  }

  const t0 = Date.now();
  const research = await runResearch(targetKeyword, postType, biz, brandKit, notes);
  const clusterMatch = (notes || '').match(/Cluster:\s*([^|]+)/i);

  const { data: post, error } = await supabase.from('blog_generated_posts').insert({
    business_id: biz.id,
    title: titleSuggestion || targetKeyword,
    slug: baseSlug,
    primary_keyword: targetKeyword,
    category: postType,
    cluster: clusterMatch ? clusterMatch[1].trim() : null,
    html_content: '',
    status: 'pending',
    pipeline_step: 1,
    origin,
    generation_prompt: JSON.stringify({ research, targetKeyword, postType, notes, titleSuggestion, queueId }),
    word_count: 0,
  }).select().single();
  if (error) throw new Error(`Could not save the draft: ${error.message}`);

  if (queueId) await supabase.from('blog_content_queue').update({ status: 'generating', generated_post_id: post.id }).eq('id', queueId);
  await logStep(post.id, 'research', 'success', {
    angle: research.unique_angle, stats: (research.verified_statistics || []).length,
    links: (research.external_urls || []).length,
  }, Date.now() - t0);
  return { post };
}

// ─────────────────────────────────────────────────────────
//  NEXT STEP
// ─────────────────────────────────────────────────────────

/**
 * Runs exactly one step for a draft that is in progress.
 * Returns the updated post row.
 */
export async function runNextStep(postId) {
  const { data: post } = await supabase.from('blog_generated_posts').select('*').eq('id', postId).single();
  if (!post) throw new Error('Draft not found');
  if (post.status !== 'pending' || ![1, 2, 3].includes(post.pipeline_step)) return post;

  const attempts = (post.step_attempts || 0) + 1;
  if (attempts > MAX_STEP_ATTEMPTS) {
    await supabase.from('blog_generated_posts').update({
      status: 'revision_needed', pipeline_step: 4,
      qc_notes: JSON.stringify({ ...parseJson(post.qc_notes, {}), summary: `The ${STEP_LABELS[post.pipeline_step].toLowerCase()} step failed ${MAX_STEP_ATTEMPTS} times, so this draft stopped. Delete it or request changes to try again.` }),
    }).eq('id', postId);
    return (await supabase.from('blog_generated_posts').select('*').eq('id', postId).single()).data;
  }
  await supabase.from('blog_generated_posts').update({ step_attempts: attempts }).eq('id', postId);

  const { data: biz } = await supabase.from('blog_businesses').select('*').eq('id', post.business_id).single();
  try {
    if (post.pipeline_step === 1) await stepWrite(post, biz);
    else if (post.pipeline_step === 2) await stepCheck(post, biz);
    else if (post.pipeline_step === 3) await stepFix(post, biz);
  } catch (err) {
    await logStep(postId, `step_${post.pipeline_step}`, 'error', { error: err.message, attempt: attempts }, 0);
    throw err;
  }
  return (await supabase.from('blog_generated_posts').select('*').eq('id', postId).single()).data;
}

// ── Step 1 -> 2: write ──
async function stepWrite(post, biz) {
  const t0 = Date.now();
  const prompt = parseJson(post.generation_prompt, {});
  const ctx = await loadBusinessContext(biz.slug);
  const output = await writeContent({
    biz: ctx.business, brandKit: ctx.brandKit,
    existingPosts: ctx.linkablePosts.filter(p => p.slug !== liveSlugOf(post)),
    referencePosts: ctx.referencePosts,
    research: prompt.research || {},
    postType: prompt.postType || post.category,
    targetKeyword: prompt.targetKeyword || post.primary_keyword,
    notes: prompt.notes || '',
    titleSuggestion: prompt.titleSuggestion || null,
    rewrite: prompt.rewrite || null,
  });
  if (!output || output.length < 1500 || !/<content>/i.test(output)) throw new Error('The writer returned an incomplete draft');

  const meta = extractMetadata(output, post);
  await supabase.from('blog_generated_posts').update({
    source_content: output,
    title: meta.title || post.title,
    html_content: extractBody(output),
    word_count: wordCount(extractBody(output)),
    pipeline_step: 2, step_attempts: 0,
    updated_at: new Date().toISOString(),
  }).eq('id', post.id);
  await logStep(post.id, 'write', 'success', { chars: output.length }, Date.now() - t0);
}

// ── Step 2 -> review (or 3): prepare, validate, editor review ──
async function stepCheck(post, biz) {
  const t0 = Date.now();
  const source = post.source_content || post.html_content;
  const prepared = await prepareForSite(source, post, biz);

  await supabase.from('blog_generated_posts').update({
    title: prepared.metadata.title || post.title,
    slug: prepared.slug,
    meta_description: prepared.metadata.meta_description || null,
    primary_keyword: prepared.metadata.primary_keyword || post.primary_keyword,
    secondary_keywords: prepared.metadata.secondary_keywords || [],
    category: prepared.metadata.category || post.category,
    read_time: prepared.metadata.read_time || null,
    emoji: prepared.metadata.emoji || null,
    excerpt: prepared.metadata.excerpt || null,
    html_content: prepared.html,
    word_count: wordCount(prepared.html),
  }).eq('id', post.id);

  const { data: brandKit } = await supabase.from('blog_brand_kits').select('*').eq('business_id', biz.id).maybeSingle();
  const qc = await runQualityControl(post.id, biz, brandKit);

  // Save what the site checks found next to the editor's review.
  const notes = { ...qc, validation: prepared.validation };
  await supabase.from('blog_generated_posts').update({
    validation: prepared.validation,
    qc_notes: JSON.stringify({
      scores: qc.scores, verdict: qc.verdict, summary: qc.summary || '',
      fact_errors: qc.fact_errors, issues: qc.issues, suggestions: qc.suggestions,
      hallucination_flags: qc.hallucination_flags, business_protection_flags: qc.business_protection_flags,
      validation: prepared.validation,
    }),
  }).eq('id', post.id);

  try {
    const attrs = extractContentAttributes(prepared.html, prepared.metadata, qc);
    attrs.post_id = post.id;
    attrs.qc_overall = qc.scores?.overall || null;
    attrs.qc_info_gain = qc.scores?.originality || null;
    await supabase.from('blog_post_attributes').upsert(attrs, { onConflict: 'post_id' });
  } catch { /* attributes are optional */ }

  const blocking = prepared.validation.errors || [];
  const hasFixes = (qc.fact_errors || []).length > 0 || blocking.length > 0;
  const autoFixesLeft = (post.auto_fix_count || 0) < MAX_AUTO_FIXES;

  // Wrong facts or broken site checks: fix them once automatically before Gibson
  // sees the draft. A second failure goes to him flagged, with the reasons.
  if (hasFixes && autoFixesLeft) {
    await supabase.from('blog_generated_posts').update({ pipeline_step: 3, step_attempts: 0 }).eq('id', post.id);
    await logStep(post.id, 'check', 'auto_fix_queued', { fact_errors: qc.fact_errors.length, blocking }, Date.now() - t0);
    return;
  }

  const flagged = hasFixes || qc.verdict === 'REJECT';
  const { data: done } = await supabase.from('blog_generated_posts').update({
    status: flagged ? 'revision_needed' : 'awaiting_review',
    pipeline_step: 4, step_attempts: 0,
    qc_passed: !flagged && qc.verdict === 'PASS',
    updated_at: new Date().toISOString(),
  }).eq('id', post.id).select().single();

  const prompt = parseJson(post.generation_prompt, {});
  if (prompt.queueId) await supabase.from('blog_content_queue').update({ status: 'in_review', generated_post_id: post.id }).eq('id', prompt.queueId);

  await logStep(post.id, 'check', flagged ? 'flagged' : 'ready', { verdict: qc.verdict, overall: qc.scores?.overall, notes }, Date.now() - t0);
  await notifyReviewReady(done, biz);
}

// ── Step 3 -> 2: revise with the owner's notes or the editor's fixes ──
async function stepFix(post, biz) {
  const t0 = Date.now();
  const ctx = await loadBusinessContext(biz.slug);
  const qcNotes = parseJson(post.qc_notes, {});
  const byOwner = !!(post.pending_instructions || '').trim();

  const revised = await reviseContent({
    biz: ctx.business, brandKit: ctx.brandKit,
    existingPosts: ctx.linkablePosts.filter(p => p.slug !== liveSlugOf(post)),
    source: post.source_content || post.html_content,
    instructions: post.pending_instructions || '',
    // Owner revisions also carry the editor's fact fixes, so nothing wrong survives.
    factErrors: qcNotes.fact_errors || [],
    problems: (qcNotes.validation?.errors || []),
  });
  if (!revised || revised.length < 1500 || !/<content>/i.test(revised)) throw new Error('The revision came back incomplete');

  await supabase.from('blog_generated_posts').update({
    source_content: revised,
    html_content: extractBody(revised),
    word_count: wordCount(extractBody(revised)),
    pending_instructions: null,
    revision_count: (post.revision_count || 0) + 1,
    auto_fix_count: byOwner ? (post.auto_fix_count || 0) : (post.auto_fix_count || 0) + 1,
    pipeline_step: 2, step_attempts: 0,
    updated_at: new Date().toISOString(),
  }).eq('id', post.id);
  await logStep(post.id, 'fix', 'success', { byOwner, fact_errors: (qcNotes.fact_errors || []).length }, Date.now() - t0);
}

// ─────────────────────────────────────────────────────────
//  PREPARE FOR THE SITE
// ─────────────────────────────────────────────────────────

// Title Case for headlines: capitalize the first letter of every word, leave
// words that already have capitals (AI, HVAC, iPhone) alone, keep "vs" lowercase.
const ACRONYMS = new Set(['ai','seo','sms','crm','roi','hvac','faq','faqs','api','smma','tcpa','gdpr','ivr','a2p','10dlc','soc','saas','ghl','usa','us','llc','kpi','b2b','b2c','diy']);
const SMALL = new Set(['vs', 'vs.']);
function capWord(w) {
  if (!w) return w;
  if (/[A-Z]/.test(w)) return w; // already has capitals (iPhone, HVAC, GoHighLevel): leave it
  const core = w.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  if (SMALL.has(core) || SMALL.has(w)) return w;
  if (ACRONYMS.has(core)) return w.replace(core, core.toUpperCase());
  return w.replace(/^([^a-z]*)([a-z])/, (_, pre, c) => pre + c.toUpperCase());
}
export function titleCase(str) {
  return String(str || '').split(/(\s+)/).map(w => (!w.trim() ? w : w.split('-').map(capWord).join('-'))).join('');
}

// No em dashes anywhere a reader sees (title, description, excerpt).
function cleanLine(str) {
  return String(str || '').replace(/\s*\u2014\s*/g, ': ').replace(/:\s*:/g, ':').replace(/\s+/g, ' ').trim();
}

export function extractMetadata(output, post) {
  const m = String(output || '').match(/<metadata>\s*([\s\S]*?)\s*<\/metadata>/i);
  let meta = null;
  if (m) {
    const raw = m[1].replace(/```json\n?|```/g, '').trim();
    try { meta = JSON.parse(raw); } catch {
      // Common model slips: smart quotes and trailing commas.
      try { meta = JSON.parse(raw.replace(/[\u201C\u201D]/g, '"').replace(/,\s*([}\]])/g, '$1')); } catch { meta = null; }
    }
  }
  if (!meta) meta = { title: post.title, slug: post.slug, meta_description: post.meta_description || '', primary_keyword: post.primary_keyword, _unparsed: true };
  meta.title = titleCase(cleanLine(meta.title));
  meta.meta_description = cleanLine(meta.meta_description);
  if (meta.excerpt) meta.excerpt = cleanLine(meta.excerpt);
  return meta;
}

export function extractBody(output) {
  const m = String(output || '').match(/<content>\s*([\s\S]*?)\s*<\/content>/i);
  let html = m ? m[1].trim() : String(output || '').replace(/<metadata>[\s\S]*?<\/metadata>/i, '').trim();
  html = html.replace(/<!DOCTYPE[^>]*>/gi, '').replace(/<\/?html[^>]*>/gi, '')
    .replace(/<head>[\s\S]*?<\/head>/gi, '').replace(/<\/?body[^>]*>/gi, '')
    .replace(/<self_review>[\s\S]*?<\/self_review>/gi, '')
    .replace(/\s*\u2014\s*/g, ', ')
    .trim();
  return html;
}

export function seoHardChecks(html, metadata, limits) {
  const out = [];
  const title = String(metadata.title || '').trim();
  const desc = String(metadata.meta_description || '').trim();
  if (!title) out.push('No title in the metadata');
  if (/\u2014/.test(String(html || ''))) out.push('The post still contains em dashes; replace them with commas, periods or parentheses');
  else if (title.length > limits.title_max_chars) out.push(`Title is ${title.length} characters; shorten it to ${limits.title_max_chars} or less without losing the topic`);
  if (!desc) out.push('No meta description in the metadata');
  else if (desc.length > limits.meta_desc_max || desc.length < limits.meta_desc_min) out.push(`Meta description is ${desc.length} characters; make it ${limits.meta_desc_min} to ${limits.meta_desc_max}`);
  const body = String(html || '');
  const faqAt = body.search(/class="[^"]*faq-section|id="faq"/i);
  const faqQs = faqAt >= 0 ? (body.slice(faqAt).match(/<h3[^>]*>[\s\S]*?\?\s*<\/h3>/gi) || []).length : 0;
  if (limits.faq_min_questions > 0 && faqQs < limits.faq_min_questions) out.push(`FAQ section needs at least ${limits.faq_min_questions} real questions (found ${faqQs}); add <div class="faq-section" id="faq"> with h3 questions near the end`);
  return out;
}

// What the local-business checks need: the website text (prices, phone), the
// other businesses in the same market (never mention them or use their
// number), and this site's other titles (no repeated title template).
async function localContext(biz, excludeIds = []) {
  if (biz.kind !== 'local_service') return {};
  const knowledgeText = await getKnowledge(biz).catch(() => null);
  const siblings = biz.market
    ? ((await supabase.from('blog_businesses').select('id, name, domain, phone').eq('market', biz.market).neq('id', biz.id)).data || [])
    : [];
  let q = supabase.from('blog_generated_posts').select('title').eq('business_id', biz.id).in('status', ['published', 'awaiting_review', 'revision_needed', 'approved', 'submitted', 'scheduled']);
  const skip = [].concat(excludeIds || []).filter(Boolean);
  if (skip.length) q = q.not('id', 'in', `(${skip.join(',')})`);
  const { data: titles } = await q;
  return { knowledgeText, phone: biz.phone, siblings, existingTitles: (titles || []).map(t => t.title) };
}

// Two businesses in the same market (JB Lawn and Green Line both serve the
// East Bay) each get their own topics. A topic the other one already covers,
// or is writing now, is blocked so they never publish the same post.
const TOPIC_STOP = new Set(['the','a','an','and','or','of','in','for','to','how','what','why','when','is','are','do','does','your','my','you','near','me','ca','california','east','bay','area','best','guide','service','services','company','companies','local']);
function topicTokens(str) {
  return new Set(String(str || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 1 && !TOPIC_STOP.has(w)).map(w => w.replace(/(ing|s)$/, '')));
}
export function topicOverlap(a, b) {
  const A = topicTokens(a), B = topicTokens(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const t of A) if (B.has(t)) n++;
  return n / Math.min(A.size, B.size);
}
export async function siblingConflict(biz, keyword) {
  if (biz.kind !== 'local_service' || !biz.market) return null;
  const { data: sibs } = await supabase.from('blog_businesses').select('id, name').eq('market', biz.market).neq('id', biz.id);
  if (!sibs?.length) return null;
  const { data: posts } = await supabase.from('blog_generated_posts').select('business_id, title, primary_keyword, status')
    .in('business_id', sibs.map(x => x.id)).in('status', ['published', 'pending', 'awaiting_review', 'revision_needed', 'approved']);
  const { data: queued } = await supabase.from('blog_content_queue').select('business_id, target_keyword, status')
    .in('business_id', sibs.map(x => x.id)).in('status', ['pending', 'queued', 'generating', 'in_review']);
  const all = [...(posts || []).map(p => ({ id: p.business_id, text: p.primary_keyword || p.title, label: p.title })),
               ...(queued || []).map(q => ({ id: q.business_id, text: q.target_keyword, label: q.target_keyword }))];
  for (const p of all) {
    if (topicOverlap(keyword, p.text) >= 0.75) {
      const who = sibs.find(x => x.id === p.id)?.name || 'Another business';
      return `${who} already covers this topic ("${p.label}"). Each business gets its own topics, so pick a different one.`;
    }
  }
  return null;
}

async function prepareForSite(source, post, biz, opts = {}) {
  const metadata = extractMetadata(source, post);
  // Keep the slug the draft started with unless the writer's slug is clearly better
  // and free. Changing slugs late breaks queue links, so prefer stability.
  const slug = post.slug || slugify(metadata.slug || metadata.title);
  metadata.slug = slug;
  const errors = [];
  const warnings = [];
  let html;

  if ((biz.publish_mode || 'static') === 'nextjs') {
    html = extractBody(source).replace(/href="blog-([^"]+)\.html"/gi, 'href="/blog/$1"');
    // Internal links only to posts that are live right now. A link to a post
    // that was removed or redirected becomes plain text.
    const live = await liveSlugs(biz);
    const dead = [];
    html = html.replace(/<a\s+([^>]*?)href="(?:https?:\/\/(?:www\.)?[^"/]*)?\/blog\/([a-z0-9-]+)\/?"([^>]*)>([\s\S]*?)<\/a>/gi, (all, pre, slug, post_, text) => {
      if (post.rewrite_of && slug === liveSlugOf(post)) return text; // a rewrite never links to itself
      if (slug === post.slug || live.has(slug)) return all;
      dead.push(slug);
      return text;
    });
    if (dead.length) warnings.push(`Removed links to posts that are not live: ${[...new Set(dead)].join(', ')}`);
    if (metadata._unparsed) errors.push('The metadata block (title, description) could not be read; rewrite it as valid JSON');
    const check = validateNextjsPost(html, metadata, biz, await localContext(biz, [post.id, post.rewrite_of].filter(Boolean)).catch(() => ({})));
    errors.push(...check.errors);
    warnings.push(...check.warnings);
  } else {
    const wrapped = await wrapInTemplate(source, biz.domain, biz.phone, biz.gtm_id, biz.blog_file_prefix);
    const { data: allExisting } = await supabase.from('blog_existing_posts').select('slug').eq('business_id', biz.id);
    const existingSlugs = (allExisting || []).map(p => p.slug);
    html = sanitizeGeneratedHtml(wrapped.html, existingSlugs);
    html = injectFaqSchema(html, metadata, biz.domain, biz.blog_file_prefix);
    const check = validatePost(html, metadata, existingSlugs, biz);
    errors.push(...(check.errors || []).map(e => e.message || String(e)));
    warnings.push(...(check.warnings || []).map(w => w.message || String(w)));
  }

  // The rulebook's hard limits (refreshed weekly). Failing one sends the draft
  // through the automatic fix step before Gibson sees it.
  errors.push(...seoHardChecks(html, metadata, limitsFrom(await latestRulebook().catch(() => null))));

  // A rewrite replaces its own post, so it is not checked for overlap with it.
  if (!post.rewrite_of && !opts.noAi) try {
    const dup = await validatePostUniqueness(biz.id, metadata.title, metadata.primary_keyword || post.primary_keyword, slug, { excludeId: post.id });
    if (dup && dup.safe === false) warnings.push(`Possible overlap with an existing post: ${dup.reason}`);
  } catch { /* dedup is advisory here */ }

  return { metadata, html, slug, validation: { errors, warnings } };
}

// ─────────────────────────────────────────────────────────
//  OWNER ACTIONS
// ─────────────────────────────────────────────────────────

function appendNote(existing, note) {
  const stamp = new Date().toISOString().split('T')[0];
  const line = `[${stamp}] ${String(note).trim()}`;
  return existing ? `${existing}\n${line}` : line;
}

// Queue a revision with Gibson's notes. The caller then runs runNextStep until
// the draft is back in review.
// ─────────────────────────────────────────────────────────
//  ADD A FINISHED POST (written by hand, no AI)
// ─────────────────────────────────────────────────────────

/**
 * Takes a post written outside the farm (Claude Code, by hand) in the same
 * two-block format, runs the site checks only (no AI), and puts it in Review.
 * Approving it there publishes it the normal way.
 */
export async function importFinishedPost(businessSlug, source) {
  const text = String(source || '').trim();
  if (!/<metadata>[\s\S]*<\/metadata>/i.test(text) || !/<content>[\s\S]*<\/content>/i.test(text)) {
    throw new Error('Paste the whole post: a <metadata> block and a <content> block');
  }
  const { data: biz } = await supabase.from('blog_businesses').select('*').eq('slug', businessSlug).single();
  if (!biz) throw new Error(`Business "${businessSlug}" not found`);
  if ((biz.publish_mode || 'static') !== 'nextjs') {
    throw new Error(`${biz.name} uses static HTML pages. Add the post file to its website repo instead`);
  }

  const metadata = extractMetadata(text, {});
  if (metadata._unparsed || !metadata.title) throw new Error('The metadata block is not valid JSON (check quotes and commas)');
  const slug = slugify(metadata.slug || metadata.title);
  if (!slug) throw new Error('The post needs a slug or a title');

  const { data: sameSlug } = await supabase.from('blog_generated_posts')
    .select('id, title, status').eq('business_id', biz.id).eq('slug', slug);
  const taken = (sameSlug || []).find(r => !['rejected', 'archived'].includes(r.status));
  if (taken) throw new Error(`The address /blog/${slug} is already used by "${taken.title}" (${taken.status}). Change the slug`);
  const dead = (sameSlug || []).map(r => r.id);
  if (dead.length) await supabase.from('blog_generated_posts').update({ slug: `${slug}-old-${Date.now().toString(36)}` }).in('id', dead);
  try { await syncSite(biz); } catch (err) { console.warn(`[site-sync] ${biz.slug}: ${err.message}`); }
  const address = await addressConflict(biz, slug);
  if (address) throw new Error(address);

  // The idea it was written from, if any (the brief keeps the idea's phrase as the keyword).
  const keyword = String(metadata.primary_keyword || '').trim();
  const { data: idea } = keyword ? await supabase.from('blog_content_queue')
    .select('id').eq('business_id', biz.id).eq('status', 'queued').ilike('target_keyword', keyword).limit(1).maybeSingle() : { data: null };

  const { data: post, error } = await supabase.from('blog_generated_posts').insert({
    business_id: biz.id,
    title: metadata.title,
    slug,
    primary_keyword: metadata.primary_keyword || metadata.title,
    category: metadata.category || 'guide',
    html_content: '',
    source_content: text,
    status: 'pending',
    pipeline_step: 4,
    origin: 'by_hand',
    generation_prompt: JSON.stringify({ targetKeyword: metadata.primary_keyword || metadata.title, byHand: true, queueId: idea?.id || null }),
    word_count: 0,
  }).select().single();
  if (error) throw new Error(`Could not save the post: ${error.message}`);
  if (idea) await supabase.from('blog_content_queue').update({ status: 'in_review', generated_post_id: post.id }).eq('id', idea.id);

  return checkHandWritten(post, biz);
}

/**
 * Site checks (no AI) for a post written by hand. Passing posts with a publish
 * date become 'scheduled' (the hourly publisher puts them live on the day);
 * passing posts without one wait in Review. Failing posts wait in Review with
 * the reasons, and Gibson gets a text.
 */
export async function checkHandWritten(post, biz) {
  const t0 = Date.now();
  const text = post.source_content || '';
  const prepared = await prepareForSite(text, post, biz, { noAi: true });
  const errors = prepared.validation.errors || [];
  const scheduled = !errors.length && post.scheduled_for;
  const summary = errors.length
    ? 'Written by hand. The site checks found problems to fix before it goes live.'
    : scheduled
    ? 'Written by hand. The site checks passed and it is scheduled.'
    : 'Written by hand. The site checks passed. The facts were not checked by the editor, so read it before approving.';
  const { data: done } = await supabase.from('blog_generated_posts').update({
    title: prepared.metadata.title,
    slug: prepared.slug,
    meta_description: prepared.metadata.meta_description || null,
    primary_keyword: prepared.metadata.primary_keyword || post.primary_keyword,
    secondary_keywords: prepared.metadata.secondary_keywords || [],
    category: prepared.metadata.category || post.category,
    read_time: prepared.metadata.read_time || null,
    emoji: prepared.metadata.emoji || null,
    excerpt: prepared.metadata.excerpt || null,
    html_content: prepared.html,
    word_count: wordCount(prepared.html),
    validation: prepared.validation,
    qc_notes: JSON.stringify({ verdict: errors.length ? 'REVISE' : 'PASS', summary, scores: {}, fact_errors: [], issues: [], suggestions: [], hallucination_flags: [], validation: prepared.validation }),
    qc_passed: !errors.length,
    status: errors.length ? 'revision_needed' : scheduled ? 'scheduled' : 'awaiting_review',
    updated_at: new Date().toISOString(),
  }).eq('id', post.id).select().single();
  await logStep(post.id, 'import', errors.length ? 'flagged' : scheduled ? 'scheduled' : 'ready', { errors, warnings: prepared.validation.warnings }, Date.now() - t0);
  if (errors.length && post.scheduled_for) await notifyReviewReady(done, biz).catch(() => null);
  return { post: done, validation: prepared.validation };
}

export async function requestChanges(postId, notes) {
  if (!String(notes || '').trim()) throw new Error('Say what should change');
  const { data: post } = await supabase.from('blog_generated_posts').select('id, review_notes, status').eq('id', postId).single();
  if (!post) throw new Error('Draft not found');
  if (['published', 'retired'].includes(post.status)) throw new Error('This post is already live');
  await supabase.from('blog_generated_posts').update({
    status: 'pending', pipeline_step: 3, step_attempts: 0,
    pending_instructions: String(notes).trim(),
    review_notes: appendNote(post.review_notes, `Changes: ${notes}`),
    reviewed_at: new Date().toISOString(),
  }).eq('id', postId);
}

export async function rejectDraft(postId, reason) {
  const { data: post } = await supabase.from('blog_generated_posts').select('id, review_notes, generation_prompt, status').eq('id', postId).single();
  if (!post) throw new Error('Draft not found');
  if (['published', 'retired'].includes(post.status)) throw new Error('This post is already live');
  await supabase.from('blog_generated_posts').update({
    status: 'rejected', pipeline_step: 4,
    review_notes: appendNote(post.review_notes, `Rejected: ${reason || 'no reason given'}`),
    reviewed_at: new Date().toISOString(),
  }).eq('id', postId);
  const prompt = parseJson(post.generation_prompt, {});
  if (prompt.queueId) await supabase.from('blog_content_queue').update({ status: 'rejected' }).eq('id', prompt.queueId);
}
