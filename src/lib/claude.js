import Anthropic from '@anthropic-ai/sdk';
import supabase from './supabase.js';
import { getWinningPatternsForPrompt } from './performance.js';
import { MODELS, WEB_SEARCH_TOOL, thinking, responseText, parseJsonReply } from './models.js';
import { requireKnowledge, knowledgeBlock, getKnowledgeData, isLocal } from './knowledge.js';
import { rulebookBlock, serpBlock } from './seo-research.js';
import {
  CALLBIRD_BLOG_CSS,
  CALLBIRD_NAV_HTML,
  CALLBIRD_FOOTER_HTML,
  CALLBIRD_FAQ_SCRIPT,
  TEMPLATE_INSTRUCTIONS,
} from '../templates/callbird-blog-template.js';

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

/*
 * WHY THESE PROMPTS LOOK THE WAY THEY DO (Dec 2026 rebuild)
 *
 * Search Console showed the hand-built posts earning nearly all the clicks while
 * the farm's posts earned almost none. The old prompts were a long SEO checklist
 * (forced question headings, "price in the first 200 words", stat quotas, stat
 * boxes) and every post came out the same shape. Google treats that pattern as
 * scaled content.
 *
 * The rebuild writes like the hand-built posts that win: one reader, one real
 * question, a straight answer early, specific numbers that are true, tables and
 * steps where they genuinely help, and no filler. Product facts come from the
 * business's live knowledge source (for VoiceAI Connect, the Support Brain), and
 * Gibson's own review notes on past drafts are fed back in so the writer learns
 * what he approves and what he sends back.
 */

// ─────────────────────────────────────────────────────────
//  AUTHOR
// ─────────────────────────────────────────────────────────

export function authorFor(brandKit, companyName) {
  let name = 'Gibson Thompson';
  let title = 'Founder';
  let isOrg = false;
  const strategy = brandKit?.content_strategy || '';
  const orgMatch = strategy.match(/Author is the ORGANIZATION\s+([^,.\n]+)/i);
  const personMatch = strategy.match(/Author is ALWAYS\s+([^,.\n]+)/i);
  if (orgMatch) {
    name = orgMatch[1].trim(); title = ''; isOrg = true;
  } else if (personMatch) {
    name = personMatch[1].trim();
    const t = strategy.match(/Author is ALWAYS\s+[^,]+,\s*([^.\n]+)/i);
    if (t) title = t[1].trim();
  }
  return { name, title, isOrg, companyName };
}

// ─────────────────────────────────────────────────────────
//  REVIEW FEEDBACK (what Gibson approved / sent back)
// ─────────────────────────────────────────────────────────

export async function loadReviewFeedback(businessId, limit = 12) {
  const { data } = await supabase
    .from('blog_generated_posts')
    .select('title, status, review_notes, reviewed_at')
    .eq('business_id', businessId)
    .not('review_notes', 'is', null)
    .neq('status', 'archived')
    .order('reviewed_at', { ascending: false, nullsFirst: false })
    .limit(limit);
  const rows = (data || []).filter(r => (r.review_notes || '').trim());
  if (!rows.length) return '';
  const lines = rows.map(r => {
    const verdict = r.status === 'rejected' ? 'REJECTED' : r.status === 'published' ? 'APPROVED AFTER CHANGES' : 'SENT BACK';
    return `- ${verdict}: "${r.title}" -> ${String(r.review_notes).trim().replace(/\s+/g, ' ').slice(0, 400)}`;
  });
  return `<owner_feedback>
The owner reviews every post before it goes live. These are his notes on recent drafts. Treat them as standing instructions: do not repeat what he rejected or sent back.
${lines.join('\n')}
</owner_feedback>`;
}

// ─────────────────────────────────────────────────────────
//  STEP 1: RESEARCH (web search)
// ─────────────────────────────────────────────────────────

export async function runResearch(targetKeyword, postType, biz = null, brandKit = null, notes = '') {
  const companyName = biz?.name || 'the company';
  const domain = biz?.domain || '';
  const audience = (brandKit?.target_audience || 'the business\'s customers').slice(0, 400);
  const local = isLocal(biz);
  const localTask = local ? `
6. LOCAL FACTS. This is a local service business, so the post will make claims about specific cities and the region. Find a credible source (city or county .gov, the local water district, UC Agriculture and Natural Resources / UC IPM / UC Master Gardeners, NOAA or the National Weather Service, CalRecycle, the local waste or recycling authority) for every local fact the post is likely to need: climate and rainfall, soil, watering rules and rebates, burn or fire-clearance rules, yard waste and bulky item rules, disposal and dump fees, permit rules. Each one goes in verified_statistics with its exact URL.
7. PRICES. Market prices for this kind of work only from a page you actually opened that states them (cost guides from Angi, HomeAdvisor, Thumbtack, HomeGuide, Fixr, or local providers' published prices), with the URL and the area it covers. Never estimate one.
8. List anything you looked for and could not confirm under "unverified" so the writer leaves it out.
` : '';

  const response = await anthropic.messages.create({
    model: MODELS.RESEARCH,
    max_tokens: 4000,
    tools: [WEB_SEARCH_TOOL],
    messages: [{
      role: 'user',
      content: `You are doing the research for a blog post on ${domain} (${companyName}).

Topic / search phrase: "${targetKeyword}"
Post type: ${postType}
Reader: ${audience}
${notes ? `Owner's notes for this post: ${notes}\n` : ''}
Search the web and work out:
1. What the person typing this phrase actually wants to know or do (search intent), in one or two sentences.
2. What the top results already cover, and where they are weak, vague, outdated or wrong.
3. The concrete questions a reader still has after reading them.
4. Real, current facts and numbers from credible sources (government, industry bodies, major publications, official docs). Only include a number if you actually saw it in a result, with its source and exact URL.
5. 2 to 5 credible pages worth linking to (not direct competitors' sales pages).
${localTask}
Do not research ${companyName}'s own ${local ? 'services, prices or reviews; the writer has its website' : 'product details; the writer has the official product knowledge'}.

Return only JSON:
{
  "search_intent": "what the searcher wants",
  "top_results_summary": "what ranks now and its specific weaknesses",
  "content_gaps": ["questions or angles the top results miss"],
  "unique_angle": "the one thing this post can do better than what ranks",
  "reader_questions": ["real questions people ask about this"],
  "verified_statistics": [{"stat": "", "source": "", "source_url": "", "context": ""}],
  "external_urls": [{"url": "", "title": "", "why_useful": ""}],
  "suggested_outline": ["section ideas in a sensible order"]${local ? `,
  "unverified": ["claims you could not confirm, so the writer must not make them"]` : ''}
}
An empty array is better than an invented entry.`,
    }],
  });

  const parsed = parseJsonReply(responseText(response));
  if (parsed && (parsed.unique_angle || parsed.content_gaps || parsed.verified_statistics)) {
    parsed.questions_people_ask = parsed.questions_people_ask || parsed.reader_questions || [];
    parsed.unverified = Array.isArray(parsed.unverified) ? parsed.unverified : [];
    return parsed;
  }
  console.warn('[blog-farm] research JSON did not parse, continuing without it');
  return {
    search_intent: '', top_results_summary: 'Research did not return usable results.',
    content_gaps: [], unique_angle: '', reader_questions: [], questions_people_ask: [],
    verified_statistics: [], external_urls: [], suggested_outline: [], unverified: [],
  };
}

// ─────────────────────────────────────────────────────────
//  SHARED PROMPT PIECES
// ─────────────────────────────────────────────────────────

function linkFormat(biz) {
  const nextjs = (biz?.publish_mode || 'static') === 'nextjs';
  return {
    prefix: nextjs ? '/blog/' : 'blog-',
    suffix: nextjs ? '' : '.html',
    serviceBase: nextjs ? '' : `https://${biz?.domain || ''}`,
  };
}

function postTypeGuidance(postType, companyName) {
  const g = {
    'how-to': 'A practical walkthrough. Numbered steps where order matters, each step something the reader can actually do. Call out the mistakes people make.',
    'comparison': `An honest comparison. Lead with who each option fits, then a comparison table, then the differences that actually matter. Be fair about other options; make the case for ${companyName} with facts, not adjectives. If you are unsure of a competitor's current price or feature, say it may have changed rather than guessing.`,
    'cost-analysis': 'Answer "what does it cost" with real numbers and show the math. Use a table for ranges. Explain what moves the price up or down.',
    'statistics': 'Lead with the most useful numbers, each with its source. Explain what each number means for the reader. No number without a source.',
    'industry': 'Written for one specific industry. Use its real workflows, terms and situations. Skip anything that would read the same for every industry.',
    'guide': 'A clear, well-organized answer to the topic. Cover what the reader needs to decide or act, skip background they do not need.',
    'about': `A clear, factual explanation of what ${companyName} is, who it is for, how it works and what it costs. Plain and specific, easy for a person or an AI assistant to quote.`,
  };
  return g[postType] || `Write the post that best answers the topic for this reader. Format: ${postType}.`;
}

function companyContext(brandKit, biz, knowledgeText) {
  const lines = [];
  if (!knowledgeText) {
    if (brandKit?.company_description) lines.push(brandKit.company_description);
    if (brandKit?.pricing_info) lines.push(`Pricing: ${brandKit.pricing_info}`);
    if ((brandKit?.value_propositions || []).length) lines.push(`What it offers:\n${brandKit.value_propositions.map(v => `- ${v}`).join('\n')}`);
  } else {
    lines.push('All product facts, plans and prices: use <product_knowledge> above.');
  }
  if (biz?.phone) lines.push(`Phone: ${biz.phone}`);
  if ((brandKit?.cta_templates || []).length) lines.push(`Calls to action you can adapt:\n${brandKit.cta_templates.map(c => `- ${c}`).join('\n')}`);
  return lines.join('\n\n');
}

function styleExamples(referencePosts) {
  if (!referencePosts?.length) return '';
  const blocks = referencePosts.slice(0, 3).map((r, i) =>
    `--- EXAMPLE ${i + 1}: "${r.title}" ---\n${String(r.text_content || '').slice(0, 5000)}\n--- END EXAMPLE ${i + 1} ---`);
  return `<style_examples>
These are posts from this site that real readers found useful. Match their voice, directness and level of detail. Do not copy their structure or wording.
${blocks.join('\n\n')}
</style_examples>`;
}

const WRITING_RULES = `<how_to_write>
Write for one reader with one question. Answer it plainly near the top (the first two or three sentences), then give them what they need to act on it.

- Be specific. Real numbers, real steps, real examples of situations the reader is in. Cut any sentence that would fit in a post about a different topic.
- Short paragraphs. Use a table when you compare things or list prices or options. Use numbered steps when order matters. Do not force either.
- Headings should tell the reader what the section answers. Phrase a heading as a question when that is how people would ask it, not by quota.
- Mention the company where it genuinely helps the reader, usually once in the body and once at the end. The post must be useful to someone who never buys.
- Plain words. No hype, no "game-changing", no "in today's world", no "let's dive in", no "in conclusion", no paragraph starting with "Moreover", "Furthermore" or "Additionally".
- Never use the em dash character. Use commas, periods or parentheses.
- Never invent experience ("I've helped hundreds of businesses"), testimonials, case studies, customer names, survey results or sample sizes.
- Only cite statistics and sources from the research section, with their links. If you have no source for a number, either show the math from known prices or say it qualitatively.
- Only link to external URLs listed in the research. Only link internally to slugs in the list provided. No invented links.
- Use the current year (${new Date().getFullYear()}) only where a date genuinely matters (prices, rules, "best of" lists). Do not put the year in every title.
</how_to_write>`;

// Extra rules for local service businesses (lawn care, hauling, ...). Written
// after the Dec 2026 audit of JB Lawn and Green Line: every JB title used the
// same "[Keyword] East Bay 2026: The X Problem" shape, 69 of 73 posts leaned on
// "clay soil", hundreds of prices and local "facts" (temperatures, elevations,
// soil series) were invented, and JB's Berkeley post contradicted Green Line's.
const LOCAL_RULES = (companyName) => `<local_business_rules>
- Everything about ${companyName} (services, what is included, prices, phone, service area, reviews) comes from <business_knowledge>. If it is not there, leave it out.
- No price or price range for ${companyName} unless it is on the website. Market prices only from <research>, with the link and the area it covers. If neither has a number, explain what moves the price and invite the reader to send photos or call for a quote.
- Local facts (temperatures, rainfall, elevations, soil types and series, fog patterns, water district rules, rebates and their amounts, city rules, dump and disposal fees) only when <research> lists them with a source. Otherwise speak in general terms without numbers ("inland cities run hotter in summer") or leave it out. Never present a guess as a measurement.
- Do not lean on the same angle as other posts on this site (for example clay soil, fog or microclimates) unless the topic is genuinely about it. Pick the angle this reader's question needs.
- No invented experience: no "what I see in the field", "in our experience", "most of our customers", "a homeowner in Hayward called us". Describe what the service includes and how it works instead.
- Write for a homeowner who wants a straight answer. 900 to 1,600 words. Shorter is fine when the question is simple.
- Title: plain words for what the reader gets. No year. No "Keyword: The X Problem / Math / Trap / Window / Tax / Framework" pattern, and do not reuse the shape of the titles already on this site (see the link list).
- City posts must be about that city: real neighborhoods, the local water district and city rules from research. Never a copy of another city post with the name swapped.
</local_business_rules>`;

const OUTPUT_FORMAT = (targetKeyword, postType, local = false) => `<output_format>
Return exactly two blocks.

<metadata>
{
  "title": "under 60 characters, says plainly what the reader gets, includes the topic naturally, no clickbait, no 'Ultimate Guide', no year unless the post is about that year, avoid the '[Keyword]: [Year] Guide' pattern",
  "slug": "short-url-slug",
  "meta_description": "under 155 characters, the specific answer or benefit",
  "primary_keyword": "${targetKeyword}",
  "secondary_keywords": ["2 to 4 related phrases"],
  "category": "the content pillar from the content strategy if one fits, otherwise ${postType}",
  "read_time": "X min read",
  "emoji": "one relevant emoji",
  "excerpt": "2 sentences that tell a reader exactly what they will learn"
}
</metadata>

<content>
The post body as clean semantic HTML: h2 (each with an id), h3, p, ul, ol, li, table, strong, a, blockquote.
No h1 (the page adds it). No <html>, <head>, <body>, <style> or <script>.

Available building blocks (use when they help, not by default):
- <div class="quick-answer"><strong>Quick answer:</strong> ...</div>  a 40 to 60 word direct answer near the top. Use it when the topic is a clear question.
- <div class="table-wrap"><table>...</table></div>  for comparisons, prices, options.
- <div class="callout">...</div>  one important tip or warning.
- <div class="cta-box">...</div>  at most one, near the end.
- <div class="faq-section" id="faq"><h2 id="faq-heading">Frequently Asked Questions</h2><div class="faq-item"><h3>Question?</h3><p>Answer that stands alone.</p></div></div>  REQUIRED near the end: 3 to 5 real questions readers ask that the body did not already answer word for word, each answer 40 to 80 words and complete on its own (AI answer engines quote these).
- <div class="key-takeaways"><strong>Key takeaways:</strong><ul><li>...</li></ul></div>  optional closing summary for longer posts.

Internal links: <a href="LINK_PREFIX{slug}LINK_SUFFIX">descriptive text</a>. External: <a href="URL" target="_blank">descriptive text</a>.
${local ? 'Aim for roughly 900 to 1,600 words.' : 'Aim for roughly 1,200 to 2,200 words.'} Long enough to fully answer, no padding to hit a number.
</content>
</output_format>`;

// ─────────────────────────────────────────────────────────
//  STEP 2: WRITE
// ─────────────────────────────────────────────────────────

/**
 * writeContent({ biz, brandKit, existingPosts, referencePosts, research, postType, targetKeyword, notes, titleSuggestion })
 * Returns the raw "<metadata>...</metadata><content>...</content>" output.
 */
export async function writeContent(opts) {
  const { biz, brandKit, existingPosts = [], referencePosts = [], research = {}, postType, targetKeyword, notes = '', titleSuggestion = null, rewrite = null } = opts;
  const companyName = biz?.name || 'the company';
  const author = authorFor(brandKit, companyName);
  const links = linkFormat(biz);
  const knowledgeText = await requireKnowledge(biz);
  const local = isLocal(biz);
  const knowledgeLinks = local ? ((await getKnowledgeData(biz).catch(() => null))?.links || []) : [];
  const feedback = await loadReviewFeedback(biz.id).catch(() => '');

  let performance = '';
  try {
    const patterns = await getWinningPatternsForPrompt(biz.id);
    if (patterns) performance = `<what_works_on_this_site>\nFrom this site's Search Console data:\n${patterns}\n</what_works_on_this_site>`;
  } catch { /* no GSC data yet */ }

  const existingList = existingPosts.map(p => `- "${p.title}" -> ${links.prefix}${p.slug}${links.suffix}`).join('\n');
  // Local businesses: the pages that exist on the website right now (from the
  // crawl), never the brand kit's list, which drifts.
  const serviceLinks = knowledgeLinks.length
    ? knowledgeLinks.map(l => `- ${l.url}${l.title ? ` (${l.title})` : ''}`).join('\n')
    : JSON.stringify(brandKit?.internal_link_targets || [], null, 2);
  // Weekly research: current search guidance, and what ranks now for this topic.
  const seoRules = await rulebookBlock().catch(() => '');
  const rankingNow = await serpBlock(biz.id, targetKeyword).catch(() => '');

  const role = local
    ? `You write ${companyName}'s blog${author.isOrg ? '' : ` under ${author.name}'s byline`}. You explain the kind of work ${companyName} does to homeowners clearly and accurately. Write as the business ("we") only where it describes what ${companyName} actually offers, and never invent jobs, customers or things you have seen.`
    : author.isOrg
    ? `You write for ${author.name}. You know this subject from doing the work, and you write to help the reader, not to fill a keyword slot.`
    : `You are ${author.name}${author.title ? `, ${author.title} of ${companyName}` : ''}. You know this subject from building and running the business, and you write to help the reader, not to fill a keyword slot.`;

  const prompt = `<role>${role}</role>

<reader>${brandKit?.target_audience || ''}</reader>

${knowledgeBlock(knowledgeText, companyName, biz)}

<company>
${companyContext(brandKit, biz, knowledgeText)}
</company>

<brand_voice>${brandKit?.brand_voice || 'Direct, specific, friendly, confident without hype.'}</brand_voice>

${brandKit?.content_strategy ? `<business_rules>\nRules specific to this business. Follow them, except that <product_knowledge> wins on any product fact.\n${brandKit.content_strategy}\n</business_rules>` : ''}

${(brandKit?.dos || []).length || (brandKit?.donts || []).length ? `<dos_and_donts>
${(brandKit.dos || []).map(d => `Do: ${d}`).join('\n')}
${(brandKit.donts || []).map(d => `Don't: ${d}`).join('\n')}
</dos_and_donts>` : ''}

${feedback}

${performance}

${seoRules}

${rankingNow}

<research>
What the searcher wants: ${research.search_intent || 'Work it out from the topic.'}
What ranks now and its weaknesses: ${research.top_results_summary || 'Not available.'}
Gaps to fill: ${(research.content_gaps || []).join('; ') || 'None found.'}
Best angle: ${research.unique_angle || 'Answer the question better and more specifically than what ranks.'}
Reader questions: ${(research.reader_questions || research.questions_people_ask || []).join('; ') || 'None found.'}
Outline ideas: ${(research.suggested_outline || research.suggested_sections || []).join('; ') || 'Your call.'}

${local && (research.unverified || []).length ? `Could not be confirmed (do not claim these): ${research.unverified.join('; ')}\n\n` : ''}Statistics and local facts you may cite (only these):
${(research.verified_statistics || []).map(s => `- ${s.stat} (${s.source}${s.source_url ? `, ${s.source_url}` : ''})${s.context ? `: ${s.context}` : ''}`).join('\n') || '- None. Do not cite outside statistics.'}

External pages you may link (only these):
${(research.external_urls || []).map(u => `- ${u.url} (${u.title})`).join('\n') || '- None. Skip external links.'}
</research>

<links>
Internal blog posts you may link to (2 to 4 where genuinely relevant, only these slugs):
${existingList || '(none yet)'}

${local ? 'Website pages (the only service, city and contact pages that exist; link with the path, for example /services/mowing)' : 'Service pages'}:
${serviceLinks}
</links>

${styleExamples(referencePosts)}

${rewrite ? `<rewrite>
This post replaces one that is already live at /blog/${rewrite.slug} ("${rewrite.title}"). Google already knows that address, so keep the same topic and answer the same search ("${targetKeyword}"), but write it fresh and better.

The current version was written without these rules and is not trusted. Treat it as a list of topics to consider, never as a source:
- Keep a point only if it is correct and useful for this reader. Every fact about ${companyName} must match the business knowledge; every price, local fact, rule, rebate or fee must be in <research> with its link, or be removed or said generally without the number.
- Drop the invented parts: made-up price ranges, temperatures, elevations, soil series, "what I see in the field" stories, and anything that contradicts the business knowledge.
- Give it a new plain title (no year, no "Keyword: The X Problem"), and a new meta description.
- Keep it focused, and shorter than the old version if the old one was padded.
- Do not link to /blog/${rewrite.slug} (that is this post).

<current_live_version>
${rewrite.text}
</current_live_version>
</rewrite>

` : ''}<assignment>
Topic / search phrase: "${targetKeyword}"
${titleSuggestion ? `Working title (improve it if you can): ${titleSuggestion}\n` : ''}Post type: ${postType}. ${postTypeGuidance(postType, companyName)}
Author byline: ${author.name}${author.isOrg ? ' (organization)' : ''}.
${notes ? `Owner's notes for this post (follow them): ${notes}` : ''}
Before writing, decide the single most useful thing this post tells the reader that the current top results do not. Build the post around it.
</assignment>

${WRITING_RULES}

${local ? LOCAL_RULES(companyName) : ''}

${OUTPUT_FORMAT(targetKeyword, postType, local).replace('LINK_PREFIX', links.prefix).replace('LINK_SUFFIX', links.suffix)}`;

  const response = await anthropic.messages.create({
    model: MODELS.WRITER,
    max_tokens: 24000,
    ...thinking('high'),
    messages: [{ role: 'user', content: prompt }],
  });
  return responseText(response);
}

// ─────────────────────────────────────────────────────────
//  REVISE (owner's change requests, or the editor's fixes)
// ─────────────────────────────────────────────────────────

/**
 * reviseContent({ biz, brandKit, existingPosts, source, instructions, factErrors })
 * source is the current "<metadata>..</metadata><content>..</content>" output.
 * Returns the full revised output in the same two-block format.
 */
export async function reviseContent(opts) {
  const { biz, brandKit, existingPosts = [], source, instructions = '', factErrors = [], problems = [] } = opts;
  const companyName = biz?.name || 'the company';
  const links = linkFormat(biz);
  const knowledgeText = await requireKnowledge(biz);
  const existingList = existingPosts.map(p => `- ${links.prefix}${p.slug}${links.suffix}`).join('\n');

  const fixes = [
    ...factErrors.map(f => `- Fact fix: "${f.claim}" is wrong. Correct: ${f.correction}`),
    ...problems.map(p => `- Problem: ${p}`),
  ].join('\n');

  const prompt = `You are editing a blog post for ${companyName} before it is published.

${knowledgeBlock(knowledgeText, companyName, biz)}

<changes_to_make>
${instructions ? `From the owner (these come first):\n${instructions}\n` : ''}${fixes ? `From the editor:\n${fixes}` : ''}
</changes_to_make>

<rules>
- Make the requested changes fully. Keep everything else that is good.
- Every product fact must match <product_knowledge> when it is provided.
- Only keep internal links whose slug is in this list:
${existingList || '(none)'}
- Keep external links only if they were already in the post. Never add invented URLs.
- Never use the em dash character.${isLocal(biz) ? `
- Any price, phone number, service or claim about ${companyName} must match <business_knowledge>. Remove local facts (temperatures, elevations, soil series, rebate amounts, city rules) that have no source link in the post.
- No year in the title, and no "Keyword: The X Problem" title pattern.` : ''}
- Keep the same output format: a <metadata> JSON block and a <content> HTML block. Update the metadata if the changes affect the title, description or keyword.
</rules>

<current_post>
${source}
</current_post>

Return the complete revised post in the two blocks, nothing else.`;

  const response = await anthropic.messages.create({
    model: MODELS.WRITER,
    max_tokens: 24000,
    ...thinking('medium'),
    messages: [{ role: 'user', content: prompt }],
  });
  return responseText(response);
}

// ─────────────────────────────────────────────────────────
//  STEP 3: WRAP IN HTML TEMPLATE (~15s)
//  Only used for static (CallBird) mode, nextjs mode
//  extracts metadata+content in the generate route instead
// ─────────────────────────────────────────────────────────

export async function wrapInTemplate(contentOutput, domain, phone, gtmId, blogPrefix) {
  const metaMatch = contentOutput.match(/<metadata>([\s\S]*?)<\/metadata>/);
  const contentMatch = contentOutput.match(/<content>([\s\S]*?)<\/content>/);

  if (!metaMatch) throw new Error('No <metadata> in content output');
  if (!contentMatch) throw new Error('No <content> in content output');

  let metadata;
  try { metadata = JSON.parse(metaMatch[1].replace(/```json\n?|```/g, '').trim()); }
  catch (e) { throw new Error(`Metadata parse failed: ${e.message}`); }

  const articleContent = contentMatch[1].trim();
  const today = new Date().toISOString().split('T')[0];

  const prompt = `Take this blog post content and wrap it in a complete, standalone HTML file.

=== METADATA ===
${JSON.stringify(metadata, null, 2)}

=== ARTICLE CONTENT ===
${articleContent}

=== TEMPLATE PARTS TO USE VERBATIM ===

CSS (put in <style> in <head>):
${CALLBIRD_BLOG_CSS}

NAV (put right after <body>):
${CALLBIRD_NAV_HTML}

FOOTER (put before </body>):
${CALLBIRD_FOOTER_HTML}

FAQ SCRIPT (put before </body>):
${CALLBIRD_FAQ_SCRIPT}

=== INSTRUCTIONS ===
${TEMPLATE_INSTRUCTIONS}

Build a complete HTML file with:
1. <!DOCTYPE html> with proper <head> (title, meta description, canonical, OG tags, GTM)
2. Domain: https://${domain}
3. Phone: ${phone}
4. GTM ID: ${gtmId}
5. Canonical URL: https://${domain}/${blogPrefix}${metadata.slug}
6. Article schema + FAQPage schema in single @graph JSON-LD with datePublished: "${today}", dateModified: "${today}", author: "Gibson Thompson"
7. The nav HTML verbatim
8. Hero section with title, meta, read time
9. The article content
10. The footer HTML verbatim
11. The FAQ script verbatim

Return ONLY the complete HTML. No explanation, no markdown fences. Start with <!DOCTYPE html>.`;

  const response = await anthropic.messages.create({
    model: MODELS.FAST,
    max_tokens: 16000,
    messages: [{ role: 'user', content: prompt }],
  });

  let html = responseText(response);
  html = html.replace(/^```html\n?/, '').replace(/\n?```$/, '');

  return { metadata, html };
}


// ─────────────────────────────────────────────────────────
//  CONTEXT LOADER
// ─────────────────────────────────────────────────────────

export async function loadBusinessContext(businessSlug) {
  const { data: biz } = await supabase
    .from('blog_businesses').select('*').eq('slug', businessSlug).single();
  if (!biz) throw new Error(`Business "${businessSlug}" not found`);

  const { data: brandKit } = await supabase
    .from('blog_brand_kits').select('*').eq('business_id', biz.id).single();
  if (!brandKit) throw new Error(`Brand kit for "${businessSlug}" not found`);

  // Live posts only. Retired / redirected posts must never be linked to.
  const { data: livePosts } = await supabase
    .from('blog_existing_posts')
    .select('title, slug, primary_keyword, category')
    .eq('business_id', biz.id)
    .or('status.is.null,status.eq.published')
    .order('publish_date', { ascending: false });

  const { data: generatedPosts } = await supabase
    .from('blog_generated_posts')
    .select('title, slug, primary_keyword, category, status')
    .eq('business_id', biz.id)
    .in('status', ['pending', 'awaiting_review', 'approved', 'revision_needed', 'published', 'submitted', 'scheduled']);

  const liveSlugs = new Set((livePosts || []).map(p => p.slug));
  const publishedGenerated = (generatedPosts || []).filter(p => p.status === 'published' && !liveSlugs.has(p.slug));
  const inProgress = (generatedPosts || []).filter(p => p.status !== 'published');

  // Style examples: the posts marked as reference (best hand-built posts).
  const { data: referencePosts } = await supabase
    .from('blog_existing_posts')
    .select('title, slug, text_content')
    .eq('business_id', biz.id)
    .eq('is_reference', true)
    .not('text_content', 'is', null)
    .limit(3);

  const linkablePosts = [...(livePosts || []), ...publishedGenerated];
  return {
    business: biz,
    brandKit,
    linkablePosts,
    // Live + in progress, so topic planning and dedup see everything.
    existingPosts: [...linkablePosts, ...inProgress],
    referencePosts: referencePosts || [],
  };
}

// ─────────────────────────────────────────────────────────
//  HTML SANITIZER, runs after template generation
//  Only used for static mode (CallBird)
// ─────────────────────────────────────────────────────────

/**
 * Deterministic post-processing that fixes common generation errors.
 * Runs AFTER wrapInTemplate, BEFORE validation.
 * This is more reliable than prompting, code doesn't hallucinate.
 */
export function sanitizeGeneratedHtml(html, existingSlugs = []) {
  let sanitized = html;

  // Pass 1: Fix multiple H1 tags, keep only the first, convert rest to H2
  const h1Matches = sanitized.match(/<h1[^>]*>/g);
  if (h1Matches && h1Matches.length > 1) {
    let firstH1Found = false;
    sanitized = sanitized.replace(/<h1([^>]*)>([\s\S]*?)<\/h1>/g, (match, attrs, content) => {
      if (!firstH1Found) { firstH1Found = true; return match; }
      return `<h2${attrs}>${content}</h2>`;
    });
  }

  // Pass 2: Fix broken internal links
  // Remove links to non-existent posts
  sanitized = sanitized.replace(/<a\s+href="blog-([^"]+)\.html"([^>]*)>([\s\S]*?)<\/a>/g, (match, slug, attrs, text) => {
    if (existingSlugs.includes(slug)) return match;
    return text; // Keep the text, remove the link
  });

  // Also fix /blog/ format links for nextjs mode
  sanitized = sanitized.replace(/<a\s+href="\/blog\/([^"]+)"([^>]*)>([\s\S]*?)<\/a>/g, (match, slug, attrs, text) => {
    if (existingSlugs.includes(slug)) return match;
    return text;
  });

  // Pass 3: Fix CSS injection, remove any inline <style> tags in article body
  // (Template CSS goes in <head>, not in the article)
  const bodyStart = sanitized.indexOf('<article') || sanitized.indexOf('class="article');
  if (bodyStart > 0) {
    const beforeBody = sanitized.substring(0, bodyStart);
    let afterBody = sanitized.substring(bodyStart);
    afterBody = afterBody.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
    sanitized = beforeBody + afterBody;
  }

  return sanitized;
}

/**
 * Programmatically inject/fix FAQPage JSON-LD schema in static HTML pages.
 * Extracts Q&A pairs from .faq-question/.faq-answer-inner elements,
 * then ensures the JSON-LD @graph includes a FAQPage entry.
 * 
 * This is a safety net, the template prompt asks Haiku to generate schema,
 * but Haiku sometimes omits FAQPage or formats it wrong. This function
 * guarantees correct schema every time.
 */
export function injectFaqSchema(html, metadata, domain, blogPrefix, authorName = 'Gibson Thompson', publisherName = 'CallBird AI') {
  // Extract FAQ Q&A pairs from the HTML
  const faqItems = [];
  const faqRegex = /<button[^>]*class="faq-question"[^>]*>([\s\S]*?)<\/button>\s*<div[^>]*class="faq-answer"[^>]*><div[^>]*class="faq-answer-inner"[^>]*>([\s\S]*?)<\/div><\/div>/gi;
  let match;
  while ((match = faqRegex.exec(html)) !== null) {
    const question = match[1].replace(/<[^>]*>/g, '').trim();
    const answer = match[2].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    if (question && answer) {
      faqItems.push({ question, answer });
    }
  }

  if (faqItems.length === 0) return html;

  const faqPageSchema = {
    '@type': 'FAQPage',
    mainEntity: faqItems.map(faq => ({
      '@type': 'Question',
      name: faq.question,
      acceptedAnswer: {
        '@type': 'Answer',
        text: faq.answer,
      },
    })),
  };

  // Check if there's already a JSON-LD script
  const ldMatch = html.match(/<script\s+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/i);

  if (ldMatch) {
    try {
      const existing = JSON.parse(ldMatch[1]);
      // If it has @graph, check for existing FAQPage
      if (existing['@graph']) {
        const hasFaq = existing['@graph'].some(item => item['@type'] === 'FAQPage');
        if (!hasFaq) {
          existing['@graph'].push(faqPageSchema);
        } else {
          // Replace existing FAQPage with our programmatic version (more reliable)
          existing['@graph'] = existing['@graph'].map(item =>
            item['@type'] === 'FAQPage' ? faqPageSchema : item
          );
        }
      } else if (existing['@type'] && existing['@type'] !== 'FAQPage') {
        // Convert single schema to @graph with FAQPage
        const graph = { '@context': 'https://schema.org', '@graph': [existing, faqPageSchema] };
        return html.replace(ldMatch[0], `<script type="application/ld+json">${JSON.stringify(graph)}</script>`);
      }
      return html.replace(ldMatch[0], `<script type="application/ld+json">${JSON.stringify(existing)}</script>`);
    } catch {
      // JSON parse failed, inject fresh schema before </head>
    }
  }

  // No existing JSON-LD found or parse failed, inject before </head>
  const today = new Date().toISOString().split('T')[0];
  const fullSchema = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Article',
        headline: metadata?.title || '',
        description: metadata?.meta_description || '',
        datePublished: today,
        dateModified: today,
        author: { '@type': 'Person', name: authorName },
        publisher: { '@type': 'Organization', name: publisherName, url: `https://${domain}` },
        mainEntityOfPage: `https://${domain}/${blogPrefix}${metadata?.slug || ''}.html`,
      },
      faqPageSchema,
    ],
  };

  const schemaTag = `<script type="application/ld+json">${JSON.stringify(fullSchema)}</script>`;
  return html.replace('</head>', `${schemaTag}\n</head>`);
}
// ─────────────────────────────────────────────────────────
//  WRITING BRIEF (for writing by hand in Claude Code or claude.ai)
// ─────────────────────────────────────────────────────────

/**
 * Everything the farm's writer would get, as one prompt to paste into Claude
 * Code or claude.ai (on the subscription, where web search costs nothing).
 * Claude does the research itself, then returns the same two blocks that
 * Add A Finished Post takes. No API calls here.
 */
export async function buildWritingBrief(businessSlug) {
  const { business: biz, brandKit, linkablePosts, existingPosts, referencePosts } = await loadBusinessContext(businessSlug);
  const companyName = biz.name || 'the company';
  const author = authorFor(brandKit, companyName);
  const links = linkFormat(biz);
  const local = isLocal(biz);
  const knowledgeText = await requireKnowledge(biz);
  const knowledgeLinks = local ? ((await getKnowledgeData(biz).catch(() => null))?.links || []) : [];
  const feedback = await loadReviewFeedback(biz.id).catch(() => '');
  let performance = '';
  try {
    const patterns = await getWinningPatternsForPrompt(biz.id);
    if (patterns) performance = `<what_works_on_this_site>\nFrom this site's Search Console data:\n${patterns}\n</what_works_on_this_site>`;
  } catch { /* no Search Console data yet */ }
  const seoRules = await rulebookBlock().catch(() => '');

  // Topic ideas waiting for this business (best first).
  const { data: ideas } = await supabase.from('blog_content_queue')
    .select('target_keyword, post_type, title_suggestion, notes, priority')
    .eq('business_id', biz.id).eq('status', 'queued').is('rewrite_post_id', null)
    .order('priority', { ascending: false, nullsFirst: false }).order('created_at', { ascending: true }).limit(5);
  const topIdea = ideas?.[0] || null;
  const rankingNow = topIdea ? await serpBlock(biz.id, topIdea.target_keyword).catch(() => '') : '';

  const existingList = linkablePosts.map(p => `- "${p.title}" -> ${links.prefix}${p.slug}${links.suffix}`).join('\n');
  const coveredList = existingPosts.map(p => `- ${p.title}${p.primary_keyword && p.primary_keyword !== p.title ? ` (${p.primary_keyword})` : ''}${p.status && p.status !== 'published' ? ` [${p.status === 'scheduled' || p.status === 'submitted' ? 'scheduled' : 'in progress'}]` : ''}`).join('\n');
  const tz = biz.timezone || 'America/New_York';
  const { data: upcoming } = await supabase.from('blog_generated_posts')
    .select('title, scheduled_for').eq('business_id', biz.id).in('status', ['submitted', 'scheduled'])
    .order('scheduled_for', { ascending: true });
  const fmt = (t) => new Date(t).toLocaleString('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const DAYS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
  const scheduleLine = (biz.publish_days || []).length
    ? `${companyName} publishes on ${(biz.publish_days || []).map(d => DAYS[d]).join(' and ')} at ${((biz.publish_hour + 11) % 12) + 1} ${biz.publish_hour < 12 ? 'AM' : 'PM'} (${tz}). Each submitted post takes the next open day automatically.`
    : `${companyName} has no publishing days set yet, so a submitted post will be refused until Gibson sets them in the farm.`;
  const serviceLinks = knowledgeLinks.length
    ? knowledgeLinks.map(l => `- ${l.url}${l.title ? ` (${l.title})` : ''}`).join('\n')
    : JSON.stringify(brandKit?.internal_link_targets || [], null, 2);

  const role = local
    ? `You write ${companyName}'s blog${author.isOrg ? '' : ` under ${author.name}'s byline`}. You explain the kind of work ${companyName} does to homeowners clearly and accurately. Write as the business ("we") only where it describes what ${companyName} actually offers, and never invent jobs, customers or things you have seen.`
    : author.isOrg
    ? `You write for ${author.name}. You know this subject from doing the work, and you write to help the reader, not to fill a keyword slot.`
    : `You are ${author.name}${author.title ? `, ${author.title} of ${companyName}` : ''}. You know this subject from building and running the business, and you write to help the reader, not to fill a keyword slot.`;

  const topicBlock = ideas?.length
    ? `Write the first idea below unless your research shows it is weak or already covered by a post in <already_covered>; then take the next one.\n${ideas.map((i, n) => `${n + 1}. "${i.target_keyword}" (${i.post_type || 'guide'})${i.title_suggestion ? `, working title: ${i.title_suggestion}` : ''}${i.notes ? `. Notes: ${i.notes}` : ''}`).join('\n')}\nKeep "primary_keyword" in the metadata exactly as the idea's phrase, so the idea is marked done.`
    : `There is no idea waiting. Pick one topic real ${local ? 'homeowners in the service area' : 'buyers'} search for that the site does not cover yet (see <already_covered>), using <what_works_on_this_site> and the business knowledge. Say which topic you picked and why in one line before the two blocks.`;
  const keywordForFormat = topIdea?.target_keyword || 'the topic you picked';
  const typeForFormat = topIdea?.post_type || 'guide';

  return `<role>${role}</role>

<reader>${brandKit?.target_audience || ''}</reader>

${knowledgeBlock(knowledgeText, companyName, biz)}

<company>
${companyContext(brandKit, biz, knowledgeText)}
</company>

<brand_voice>${brandKit?.brand_voice || 'Direct, specific, friendly, confident without hype.'}</brand_voice>

${brandKit?.content_strategy ? `<business_rules>\nRules specific to this business. Follow them, except that the business knowledge wins on any fact.\n${brandKit.content_strategy}\n</business_rules>` : ''}

${(brandKit?.dos || []).length || (brandKit?.donts || []).length ? `<dos_and_donts>
${(brandKit.dos || []).map(d => `Do: ${d}`).join('\n')}
${(brandKit.donts || []).map(d => `Don't: ${d}`).join('\n')}
</dos_and_donts>` : ''}

${feedback}

${performance}

${seoRules}

${rankingNow}

<topic>
${topicBlock}
</topic>

<already_covered>
Topics this site already has a post on, live or scheduled (do not write another one on these):
${coveredList || '(none yet)'}
</already_covered>

<schedule>
${scheduleLine}
Already scheduled: ${(upcoming || []).length ? (upcoming || []).map(u => `"${u.title}" (${fmt(u.scheduled_for)})`).join('; ') : 'nothing yet'}.
</schedule>

<research_first>
Before writing, research with web search:
1. Search the topic and read the top results. Note what the searcher wants, what those pages miss, and the questions readers ask.
2. Every statistic, market price, local fact, rule, rebate or fee you use needs a real page you opened that states it. Keep its link and cite it in the post. If you cannot find a source, leave the number out or say it in general terms.
3. Every fact about ${companyName} comes only from the business knowledge above, never from search results or memory.
4. Decide the single most useful thing this post tells the reader that the top results do not, and build the post around it.
</research_first>

<links>
Internal blog posts you may link to (2 to 4 where genuinely relevant, only these slugs):
${existingList || '(none yet)'}

${local ? 'Website pages (the only service, city and contact pages that exist; link with the path, for example /services/mowing)' : 'Service pages'}:
${serviceLinks}

External links: only pages you opened during research.
</links>

${styleExamples(referencePosts)}

<assignment>
Post type guidance: ${postTypeGuidance(typeForFormat, companyName)}
Author byline: ${author.name}${author.isOrg ? ' (organization)' : ''}.
</assignment>

${WRITING_RULES}

${local ? LOCAL_RULES(companyName) : ''}

${OUTPUT_FORMAT(keywordForFormat, typeForFormat, local).replace('LINK_PREFIX', links.prefix).replace('LINK_SUFFIX', links.suffix)}

<finish>
Check your draft against every rule above before handing it over: no em dashes, no invented experience, every number has a source link, prices for ${companyName} only from the business knowledge, the FAQ section is there.

Then hand it to the farm:
- If you have the Supabase tool, run this on project oschjeuhejqibymdaqxw, with the two blocks in place of POST (keep the $post$ markers exactly):
  select blog_submit_post('${biz.slug}', $post$POST$post$);
  To go out on a specific day instead of the next open one, add the date: select blog_submit_post('${biz.slug}', $post$POST$post$, '2027-01-12');
  It returns the date and time the post goes live. Tell Gibson the title and that date in one line. If it returns an error, fix what it says and submit again.
- Without the Supabase tool, return the two blocks in one code block so Gibson can paste them into Write A Post in the farm.

Writing several posts in one go: take the ideas in <topic> in order, one post each, and submit each one before starting the next. Each takes the next open day.
</finish>`.replace(/\n{3,}/g, '\n\n');
}

// The brief is kept in blog_writing_briefs so a claude.ai chat can read it with
// the Supabase tool (view blog_brief_parts splits it into readable parts).
export async function saveWritingBrief(businessSlug) {
  const brief = await buildWritingBrief(businessSlug);
  const { data: biz } = await supabase.from('blog_businesses').select('id').eq('slug', businessSlug).single();
  await supabase.from('blog_writing_briefs').upsert({ business_id: biz.id, brief, updated_at: new Date().toISOString() }, { onConflict: 'business_id' });
  return brief;
}
