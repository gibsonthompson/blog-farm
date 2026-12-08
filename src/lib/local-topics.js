import Anthropic from '@anthropic-ai/sdk';
import supabase from './supabase.js';
import { MODELS, thinking, responseText, parseJsonReply } from './models.js';
import { getKnowledgeData } from './knowledge.js';
import { topicOverlap } from './pipeline.js';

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

const POST_TYPES = ['how-to', 'guide', 'cost-analysis', 'comparison', 'industry', 'statistics', 'about'];

/**
 * TOPIC PLANNER FOR LOCAL SERVICE BUSINESSES
 *
 * Each local business gets its own plan, built from:
 *   - its own website (services, cities, prices) and owner / Google notes
 *   - what it has already published or queued (never repeat)
 *   - what the other business in the same market covers (never overlap)
 *   - live Google research on what homeowners in its area actually search
 *   - the time of year (seasonal topics a few weeks ahead of the season)
 *
 * New topics go into the Ideas list (blog_content_queue) where the owner can
 * edit or delete them before the autopilot writes them.
 */
export async function planLocalTopics(biz, count = 6) {
  const data = await getKnowledgeData(biz);
  if (!data?.text) throw new Error(`Could not read ${biz.name}'s website to plan topics`);

  const { data: own } = await supabase.from('blog_generated_posts').select('title, primary_keyword')
    .eq('business_id', biz.id).in('status', ['published', 'pending', 'awaiting_review', 'revision_needed', 'approved']);
  const { data: ownQueue } = await supabase.from('blog_content_queue').select('target_keyword')
    .eq('business_id', biz.id).in('status', ['pending', 'queued', 'generating', 'in_review']);
  const { data: sibs } = biz.market
    ? await supabase.from('blog_businesses').select('id, name').eq('market', biz.market).neq('id', biz.id)
    : { data: [] };
  let sibTopics = [];
  if (sibs?.length) {
    const ids = sibs.map(x => x.id);
    const { data: sp } = await supabase.from('blog_generated_posts').select('title').in('business_id', ids).in('status', ['published', 'pending', 'awaiting_review', 'revision_needed', 'approved']);
    const { data: sq } = await supabase.from('blog_content_queue').select('target_keyword').in('business_id', ids).in('status', ['pending', 'queued', 'generating', 'in_review']);
    sibTopics = [...(sp || []).map(x => x.title), ...(sq || []).map(x => x.target_keyword)];
  }
  const taken = [...(own || []).map(p => p.title), ...(own || []).map(p => p.primary_keyword), ...(ownQueue || []).map(q => q.target_keyword)].filter(Boolean);

  const today = new Date();
  const month = today.toLocaleString('en-US', { month: 'long', timeZone: 'America/Los_Angeles' });

  const response = await anthropic.messages.create({
    model: MODELS.STRATEGY,
    max_tokens: 12000,
    ...thinking('medium'),
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 10 }],
    messages: [{
      role: 'user',
      content: `You plan blog topics for ${biz.name} (https://www.${String(biz.domain).replace(/^www\./, '')}), a local service business. It is ${month} ${today.getFullYear()}.

<business_website>
${data.text.slice(0, 45000)}
</business_website>

<already_on_this_site_or_planned>
${taken.map(t => `- ${t}`).join('\n') || '- nothing yet'}
</already_on_this_site_or_planned>

<covered_by_another_business_in_the_same_market>
${sibTopics.map(t => `- ${t}`).join('\n') || '- nothing'}
</covered_by_another_business_in_the_same_market>

Plan ${count} new blog topics that will bring this business customers from Google.

Use web search to check real demand: what homeowners in its service area search and ask (Google suggestions, People Also Ask, Reddit and Nextdoor-style questions, local news about rules, rebates or seasons). Prefer questions a homeowner asks right before hiring someone.

Rules:
- Each topic must connect to work this business does or can take on (its listed services, or yard and landscaping work it would handle). Never a topic that sends readers to a different kind of company.
- None may overlap anything in either list above, even reworded. A different city does not make an existing city topic new.
- Mix the intents: cost and pricing questions, how-to and timing questions, problem diagnosis ("why is my lawn ..."), and at most one seasonal topic that matters in the next 4 to 10 weeks. At most one city-specific topic, and only for a city the website lists, with a real local reason (a city rule, a water district program, a local condition you found a source for).
- No "near me" topics, no year in the keyword, no topics that only work as a list of other companies.
- keyword is the phrase a homeowner actually types (lowercase, plain). title_suggestion is a plain Title Case title under 60 characters with no year and no "Keyword: The X Problem" pattern.

Return only JSON:
{"topics": [{"keyword": "", "post_type": "how-to | guide | cost-analysis | comparison", "title_suggestion": "", "angle": "the one thing this post will answer better than what ranks now", "evidence": "what you found that shows people search or ask this", "priority": 1}]}
priority 1 to 10, 10 = most likely to bring a customer soon.`,
    }],
  });

  const parsed = parseJsonReply(responseText(response));
  const topics = Array.isArray(parsed?.topics) ? parsed.topics : [];
  const accepted = [];
  for (const t of topics) {
    const kw = String(t.keyword || '').trim().toLowerCase();
    if (!kw || /\bnear me\b|\b20\d{2}\b/.test(kw)) continue;
    if ([...taken, ...accepted.map(a => a.target_keyword)].some(x => topicOverlap(kw, x) >= 0.75)) continue;
    if (sibTopics.some(x => topicOverlap(kw, x) >= 0.75)) continue;
    accepted.push({
      business_id: biz.id,
      target_keyword: kw,
      post_type: POST_TYPES.includes(t.post_type) ? t.post_type : 'guide',
      title_suggestion: String(t.title_suggestion || '').replace(/\s*[—–]\s*/g, ': ').slice(0, 80) || null,
      notes: [t.angle && `Angle: ${t.angle}`, t.evidence && `Demand: ${t.evidence}`, 'Planned by the topic planner'].filter(Boolean).join(' | '),
      priority: Math.max(1, Math.min(10, parseInt(t.priority, 10) || 5)),
      status: 'pending',
    });
  }
  if (accepted.length) {
    const { error } = await supabase.from('blog_content_queue').insert(accepted);
    if (error) throw new Error(error.message);
  }
  return { planned: accepted.length, suggested: topics.length };
}
