import Anthropic from '@anthropic-ai/sdk';
import supabase from './supabase.js';
import { MODELS, responseText } from '@/lib/models.js';

// Created on first use, so the dashboard, review and publishing keep working
// with no Anthropic key set (AI writing switched off).
let client = null;
const anthropic = {
  get messages() {
    if (!process.env.ANTHROPIC_API_KEY) throw new Error('AI writing is switched off. Use Write A Post to write it in Claude by hand');
    client = client || new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    return client.messages;
  },
};

// ─────────────────────────────────────────────────────────
//  STOP WORDS
//  Words that appear in almost every title for a business carry no signal.
//  The meaningful difference between two topics is in the OTHER words.
//  General stop words apply everywhere; business stop words are built per
//  business (its name, its location words, its niche words).
// ─────────────────────────────────────────────────────────
const GENERAL_STOP_WORDS = new Set([
  'a','an','the','for','and','or','but','in','on','at','to','of','is','it',
  'by','with','from','as','are','was','were','be','been','being','have','has',
  'had','do','does','did','will','would','shall','should','may','might','can',
  'could','your','my','our','their','his','her','its','this','that','these',
  'those','what','which','who','whom','how','why','when','where','vs','versus',
  'top','guide','complete','ultimate','about','need','know','get','step',
  'best','tips','explained','everything','homeowners','homeowner',
  '2024','2025','2026','2027','2028',
]);

// Location words that show up in nearly every local-service title.
const LOCATION_STOP_WORDS = [
  'atlanta','ga','georgia','metro','north','gwinnett','cobb','bay','area','ca','california',
  'menifee','gainesville','near','me','local',
];

// Niche words per business: on these sites the word is in every title.
const NICHE_STOP_WORDS = {
  callbird: ['ai','receptionist','receptionists','callbird','call','bird','answering','service','phone','virtual'],
  'voiceai-connect': ['ai','receptionist','receptionists','voiceai','connect','voice','agency','agencies','white','label','platform'],
};

function buildStopWords(biz) {
  const set = new Set(LOCATION_STOP_WORDS);
  for (const w of (biz?.name || '').toLowerCase().split(/[^a-z0-9]+/)) if (w.length > 1) set.add(w);
  for (const w of (NICHE_STOP_WORDS[biz?.slug] || [])) set.add(w);
  return set;
}

async function loadBusiness(businessId) {
  const { data } = await supabase.from('blog_businesses').select('id, slug, name, domain').eq('id', businessId).maybeSingle();
  return data;
}

async function loadAllPosts(businessId, fields, excludeGeneratedId = null) {
  const { data: existing } = await supabase
    .from('blog_existing_posts')
    .select(fields)
    .eq('business_id', businessId);
  let genQuery = supabase
    .from('blog_generated_posts')
    .select(fields)
    .eq('business_id', businessId)
    .in('status', ['pending', 'awaiting_review', 'approved', 'published', 'revision_needed', 'retired']);
  if (excludeGeneratedId) genQuery = genQuery.neq('id', excludeGeneratedId);
  const { data: generated } = await genQuery;
  // Same post can be in both tables (published posts are mirrored). Dedupe by slug.
  const bySlug = new Map();
  for (const p of [...(existing || []), ...(generated || [])]) {
    if (p?.slug && !bySlug.has(p.slug)) bySlug.set(p.slug, p);
  }
  return [...bySlug.values()];
}

/**
 * Pre-generation validation.
 *
 * 1. Exact slug match → hard block (true duplicate)
 * 2. High word overlap after removing noise words and light stemming → Claude judges INTENT
 * 3. Low overlap → safe
 *
 * opts.failClosed: when Claude's judgment can't be read, treat as NOT safe.
 * Autopilot uses failClosed so an unreadable answer never lets a duplicate through.
 */
export async function validateKeywordUniqueness(businessId, targetKeyword, postType, opts = {}) {
  const biz = await loadBusiness(businessId);
  const stop = buildStopWords(biz);
  const allPosts = await loadAllPosts(businessId, 'title, slug, primary_keyword, category');
  if (allPosts.length === 0) return { safe: true, conflicts: [] };

  const targetSlug = slugify(targetKeyword);
  const slugMatch = allPosts.find(p => p.slug === targetSlug);
  if (slugMatch) {
    return {
      safe: false,
      conflicts: [slugMatch],
      reason: `Exact slug collision: "${targetSlug}" already exists as "${slugMatch.title}".`,
    };
  }

  const targetWords = topicWords(targetKeyword, stop);
  const candidates = [];
  for (const post of allPosts) {
    const forms = [post.title, post.primary_keyword, post.slug.replace(/-/g, ' ')].filter(Boolean).map(f => topicWords(f, stop));
    const jac = Math.max(...forms.map(f => jaccard(targetWords, f)));
    const ovl = Math.max(...forms.map(f => overlap(targetWords, f)));
    if (ovl > 0) {
      candidates.push({ title: post.title, keyword: post.primary_keyword, slug: post.slug, category: post.category, overlapScore: jac, sharedScore: ovl });
    }
  }

  if (candidates.length === 0) return { safe: true, conflicts: [] };

  // Near-identical topic words (e.g. "before finishing" vs "before finishing basement"):
  // block without spending a model call.
  const byJaccard = [...candidates].sort((a, b) => b.overlapScore - a.overlapScore);
  if (byJaccard[0].overlapScore >= 0.8) {
    return { safe: false, conflicts: byJaccard.slice(0, 5), reason: `Near-duplicate of "${byJaccard[0].title}" (${Math.round(byJaccard[0].overlapScore * 100)}% topic overlap).` };
  }

  // Rewordings ("basement flooded during storm" vs "basement flooding") share few exact
  // words, so word overlap can't clear a topic on its own. Send the closest posts to a
  // quick intent check whenever they share at least half of the new topic's words.
  const top = [...candidates]
    .filter(c => c.sharedScore >= 0.5)
    .sort((a, b) => (b.sharedScore - a.sharedScore) || (b.overlapScore - a.overlapScore))
    .slice(0, 12);
  if (top.length === 0) return { safe: true, conflicts: [] };

  return await judgeWithClaude(biz, targetKeyword, postType, top, opts);
}

/**
 * Post-generation validation.
 * Checks the GENERATED title/keyword (which may have drifted from the target).
 */
export async function validatePostUniqueness(businessId, newTitle, newKeyword, newSlug, opts = {}) {
  const biz = await loadBusiness(businessId);
  const stop = buildStopWords(biz);
  // opts.excludeId: the draft being checked, so it doesn't match itself.
  const allPosts = await loadAllPosts(businessId, 'title, slug, primary_keyword', opts.excludeId || null);

  const slugMatch = allPosts.find(p => normalize(p.slug) === normalize(newSlug));
  if (slugMatch) {
    return {
      unique: false,
      conflicts: [{ ...slugMatch, matchType: 'exact_slug' }],
      recommendation: `Slug "${newSlug}" already exists. Needs a different slug.`,
    };
  }

  const newTitleWords = topicWords(newTitle, stop);
  const newKwWords = newKeyword ? topicWords(newKeyword, stop) : '';
  const conflicts = [];
  for (const post of allPosts) {
    const titleScore = jaccard(newTitleWords, topicWords(post.title, stop));
    const kwScore = newKwWords && post.primary_keyword ? jaccard(newKwWords, topicWords(post.primary_keyword, stop)) : 0;
    const score = Math.max(titleScore, kwScore);
    if (score >= 0.6) conflicts.push({ ...post, matchType: 'similar', titleSimilarity: score });
  }

  if (conflicts.length === 0) return { unique: true, conflicts: [] };

  return {
    unique: false,
    conflicts,
    recommendation: `Generated post "${newTitle}" may overlap with: ${conflicts.map(c => `"${c.title}"`).join(', ')}. Review before publishing.`,
  };
}

// ── Helpers ──────────────────────────────────────────────

function slugify(str) {
  return String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
}

// Light stemming so "flooding" / "flooded" / "floods" all compare as "flood".
function stem(w) {
  if (w.length <= 4) return w;
  if (w.endsWith('ies') && w.length > 5) return w.slice(0, -3) + 'y';
  if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3);
  if (w.endsWith('ed') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('es') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

/**
 * Normalize to the words that actually distinguish the topic:
 * lowercase, strip punctuation, drop general + business stop words, light-stem.
 */
export function topicWords(str, stop = new Set()) {
  if (!str) return '';
  return [...new Set(
    String(str)
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 1 && !GENERAL_STOP_WORDS.has(w) && !stop.has(w))
      .map(stem)
  )].join(' ');
}

// Share of the smaller word set found in the other (catches a short topic inside a longer title).
export function overlap(a, b) {
  if (!a || !b) return 0;
  const setA = new Set(a.split(/\s+/).filter(Boolean));
  const setB = new Set(b.split(/\s+/).filter(Boolean));
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const w of setA) if (setB.has(w)) intersection++;
  return intersection / Math.min(setA.size, setB.size);
}

function normalize(str) {
  if (!str) return '';
  return str.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function jaccard(a, b) {
  if (!a || !b) return 0;
  const setA = new Set(a.split(/\s+/).filter(Boolean));
  const setB = new Set(b.split(/\s+/).filter(Boolean));
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const w of setA) if (setB.has(w)) intersection++;
  return intersection / (setA.size + setB.size - intersection);
}

/**
 * Claude judges SEARCH INTENT overlap, not word similarity.
 */
async function judgeWithClaude(biz, targetKeyword, postType, candidates, opts = {}) {
  const candidateList = candidates
    .map(c => `- "${c.title}" [keyword: ${c.keyword || 'n/a'}] [shared words: ${Math.round((c.sharedScore ?? c.overlapScore) * 100)}%]`)
    .join('\n');

  let response;
  try {
    response = await anthropic.messages.create({
      model: MODELS.FAST,
      max_tokens: 400,
      messages: [{
        role: 'user',
        content: `You check blog topics for keyword CANNIBALIZATION: two pages competing for the same search and the same reader intent.

Site: ${biz?.name || 'the business'} (${biz?.domain || ''})
Proposed new "${postType}" post targeting: "${targetKeyword}"

Existing posts with word overlap:
${candidateList}

Decide: would someone searching "${targetKeyword}" be equally well served by one of the existing posts? If yes, it is cannibalization and the new post should NOT be written (the existing post should be improved instead).

NOT cannibalization: different service, different problem, different stage of the decision (cost vs how-to vs signs), different audience.
Cannibalization: same problem and same question with different wording, a narrower or seasonal re-spin of the same question, or a near-duplicate title.

Respond with ONLY valid JSON: {"safe": true/false, "reason": "one sentence", "overlaps_with": "title of the closest existing post or empty"}`,
      }],
    });
  } catch (err) {
    return { safe: !opts.failClosed, conflicts: candidates, reason: `Intent check failed (${err.message}).` };
  }

  try {
    const text = responseText(response).replace(/```json\n?|```/g, '');
    const match = text.match(/\{[\s\S]*\}/);
    const result = JSON.parse(match ? match[0] : text);
    return {
      safe: result.safe === true,
      conflicts: candidates,
      reason: result.reason,
      overlapsWith: result.overlaps_with || null,
    };
  } catch {
    return {
      safe: !opts.failClosed,
      conflicts: candidates,
      reason: opts.failClosed ? 'Could not read the intent check, holding back to be safe.' : 'Could not parse judgment, allowing with caution.',
    };
  }
}
