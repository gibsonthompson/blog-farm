import Anthropic from '@anthropic-ai/sdk';
import supabase from './supabase.js';
import { MODELS, thinking, responseText, parseJsonReply } from './models.js';
import { requireKnowledge, isLocal } from './knowledge.js';
import { authorFor } from './claude.js';
import { rulebookBlock } from './seo-research.js';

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

/**
 * The editor review. Runs on every finished draft before it reaches Gibson.
 *
 * It does three jobs:
 *  1. Fact check every claim about the company against the business's knowledge
 *     source (the Support Brain for VoiceAI Connect) and the brand kit. Each wrong
 *     claim comes back with the correction, so the pipeline can fix it before
 *     Gibson ever sees the draft.
 *  2. Judge whether the post is genuinely useful and different from what already
 *     ranks, the way an experienced editor would (not a checklist of SEO tricks).
 *  3. Write a short plain-English summary for Gibson's review screen.
 *
 * Returns { scores, verdict, summary, fact_errors[], issues[], suggestions[],
 *           hallucination_flags[], business_protection_flags[] }
 * and saves it on the post (qc_score, qc_notes, qc_passed). It does not change
 * the post's status; the pipeline decides what happens next.
 */
export async function runQualityControl(postId, business, brandKit) {
  const { data: post } = await supabase.from('blog_generated_posts').select('*').eq('id', postId).single();
  if (!post) throw new Error('Post not found');

  const startTime = Date.now();
  const companyName = business.name;
  const author = authorFor(brandKit, companyName);
  const knowledgeText = await requireKnowledge(business);

  // Static (CallBird) posts are full HTML pages. Review the article only.
  let html = post.html_content || '';
  const article = html.match(/<article[\s\S]*<\/article>/i);
  if (article) html = article[0];
  html = html.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<script[\s\S]*?<\/script>/gi, '');

  const local = isLocal(business);
  let research = {};
  try { research = JSON.parse(post.generation_prompt || '{}').research || {}; } catch { /* none */ }
  const sources = (research.verified_statistics || []).map(x => `- ${x.stat} (${x.source}${x.source_url ? `, ${x.source_url}` : ''})`).join('\n') || '- none';
  const localCheck = local ? `
=== LOCAL FACTS THE RESEARCH CONFIRMED (with sources) ===
${sources}
Could not be confirmed: ${(research.unverified || []).join('; ') || 'nothing listed'}

LOCAL FACT CHECK (this is a local service business): also list as a fact error every specific local claim that is not in the confirmed list above and has no source link in the post: temperatures or temperature differences, rainfall amounts, elevations, named soil types or soil series, fog timing, water district or city rules, rebate amounts, permit or disposal fees, and every price or price range not on ${companyName}'s website. Correction: "remove it or say it generally without the number". Also list any invented experience ("what I see", "our customers tell us", a specific customer or job) and any phone number, service or price for ${companyName} that does not match the website.
` : '';
  const factSource = knowledgeText
    ? `=== ${local ? `${companyName}'S WEBSITE, GOOGLE POSTS AND OWNER NOTES (the truth about the business)` : `OFFICIAL PRODUCT KNOWLEDGE (the truth about ${companyName})`} ===\n${knowledgeText}${localCheck}`
    : `=== WHAT WE KNOW ABOUT ${companyName.toUpperCase()} ===\n${brandKit?.company_description || ''}\n\nPricing: ${brandKit?.pricing_info || 'not provided'}\n\nOffers:\n${(brandKit?.value_propositions || []).map(v => `- ${v}`).join('\n')}`;

  const seoRules = await rulebookBlock().catch(() => '');

  const response = await anthropic.messages.create({
    model: MODELS.QC,
    max_tokens: 12000,
    ...thinking('medium'),
    system: `You are the senior editor for ${companyName}'s blog. A draft lands on your desk before the owner sees it. You are fair, specific and hard to impress. You care about two things above all: every claim about ${companyName} is true, and the post is genuinely worth a reader's time compared to what already ranks on Google. Return only valid JSON.`,
    messages: [{
      role: 'user',
      content: `${factSource}

=== RULES FOR THIS BUSINESS ===
${(brandKit?.dos || []).map(d => `Do: ${d}`).join('\n')}
${(brandKit?.donts || []).map(d => `Don't: ${d}`).join('\n')}
Expected author: ${author.name}${author.isOrg ? ' (organization)' : ''}

=== CURRENT SEARCH GUIDANCE (score "seo" against this) ===
${seoRules}

=== THE DRAFT ===
Title: ${post.title}
Meta description: ${post.meta_description || '(none)'}
Primary keyword: ${post.primary_keyword || '(none)'}

${html}

=== YOUR REVIEW ===
1. FACT CHECK. Go through every statement about ${companyName}: what it does, plans, prices, limits, features, trial terms, setup steps, names of pages or buttons, integrations. Compare each against the official knowledge above. List every one that is wrong, overstated, or not supported, with the exact correction from the knowledge. Do not list things that are correct. Claims about the wider world (industry numbers, other companies) count only if they are named as from a source and look invented.
2. Score 1 to 10:
   - factual_accuracy: 10 = no wrong company facts and no invented sources.
   - usefulness: would a real reader searching "${post.primary_keyword}" get a clear, specific, correct answer they can act on?
   - originality: does it add something the usual top results do not (a method, real numbers, a clearer answer), or is it the same post everyone has?
   - readability: plain, direct, well organized, no filler or AI tells (em dashes, "in today's world", "let's dive in", stacked buzzwords).
   - seo: title and meta are clear and specific, topic is covered, headings describe sections, sensible internal links.
   - brand_fit: on voice, the company appears where it helps, nothing that would embarrass or mislead.
   - overall: your honest judgment of whether this should be published as is.
3. Verdict: "PASS" (publishable as is), "NEEDS_REVISION" (good bones, specific fixes needed), or "REJECT" (not worth fixing: thin, generic, duplicate, or wrong at its core).
4. Summary for the owner: 2 or 3 plain sentences. What the post does well, what is weak, and what you would change. No jargon.

Return only this JSON:
{
  "scores": { "factual_accuracy": 0, "usefulness": 0, "originality": 0, "readability": 0, "seo": 0, "brand_fit": 0, "overall": 0 },
  "verdict": "PASS",
  "summary": "",
  "fact_errors": [ { "claim": "what the post says", "correction": "what is actually true, from the knowledge" } ],
  "invented_sources": ["any named study, survey, organization or statistic that looks made up"],
  "issues": ["specific problems besides facts"],
  "suggestions": ["specific improvements"],
  "business_protection_flags": ["anything that steers readers away from ${companyName} or misrepresents it"]
}`,
    }],
  });

  const qc = parseJsonReply(responseText(response));
  if (!qc || !qc.scores) throw new Error('Editor review did not return valid JSON');

  qc.fact_errors = Array.isArray(qc.fact_errors) ? qc.fact_errors.filter(f => f && f.claim) : [];
  qc.hallucination_flags = Array.isArray(qc.invented_sources) ? qc.invented_sources : [];
  qc.issues = Array.isArray(qc.issues) ? qc.issues : [];
  qc.suggestions = Array.isArray(qc.suggestions) ? qc.suggestions : [];
  qc.business_protection_flags = Array.isArray(qc.business_protection_flags) ? qc.business_protection_flags : [];
  qc.verdict = String(qc.verdict || 'NEEDS_REVISION').toUpperCase();
  // Kept for older screens and the performance tables that read these names.
  qc.scores.information_gain = qc.scores.originality;
  qc.scores.content_quality = qc.scores.usefulness;
  qc.scores.brand_voice = qc.scores.brand_fit;

  await supabase.from('blog_generated_posts').update({
    qc_score: qc.scores,
    qc_notes: JSON.stringify({
      scores: qc.scores,
      verdict: qc.verdict,
      summary: qc.summary || '',
      fact_errors: qc.fact_errors,
      issues: qc.issues,
      suggestions: qc.suggestions,
      hallucination_flags: qc.hallucination_flags,
      business_protection_flags: qc.business_protection_flags,
      knowledge_checked: !!knowledgeText,
    }),
    qc_passed: qc.verdict === 'PASS' && qc.fact_errors.length === 0,
    updated_at: new Date().toISOString(),
  }).eq('id', postId);

  await supabase.from('blog_generation_logs').insert({
    post_id: postId, step: 'qc', status: qc.verdict.toLowerCase(),
    details: qc, duration_ms: Date.now() - startTime,
  });

  return qc;
}
