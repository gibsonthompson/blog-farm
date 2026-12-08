import Anthropic from '@anthropic-ai/sdk';
import supabase from './supabase.js';
import { MODELS, thinking, responseText, parseJsonReply } from './models.js';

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
 * WEEKLY SEO RESEARCH (Dec 2026)
 *
 * Search changes under our feet: Google ended FAQ rich results on May 7, 2026,
 * published guidance for AI Overviews and AI Mode the same spring, and keeps
 * changing how titles and snippets show. Two weekly jobs keep the farm current
 * instead of writing to last year's rules:
 *
 *  1. refreshSeoRulebook()  researches what Google Search Central, Bing and the
 *     AI answer engines currently say and reward, compares it with last week,
 *     and saves the result. The newest rulebook goes into every writer and
 *     editor prompt (rulebookBlock), and its limits drive the hard checks.
 *  2. researchSerps(biz)    looks at what actually ranks right now for each
 *     business's upcoming topics and its best Search Console queries, and saves
 *     the intent, top results, sections and open questions. The writer reads
 *     the latest snapshot for its keyword (serpBlock).
 */

const SEARCH = (uses) => ({ type: 'web_search_20250305', name: 'web_search', max_uses: uses });

// Baseline limits, used until the first weekly run (and as a floor if a run
// returns something odd).
export const DEFAULT_LIMITS = {
  title_max_chars: 60,
  meta_desc_min: 70,
  meta_desc_max: 155,
  faq_min_questions: 3,
  min_internal_links: 2,
  min_words: 700,
};

// ── Rulebook ─────────────────────────────────────────────

export async function latestRulebook() {
  const { data } = await supabase.from('blog_seo_rulebook').select('*').order('created_at', { ascending: false }).limit(1).maybeSingle();
  return data || null;
}

export function limitsFrom(rulebook) {
  const l = { ...DEFAULT_LIMITS, ...(rulebook?.limits || {}) };
  // Keep the numbers sane whatever the research says.
  l.title_max_chars = Math.min(Math.max(Number(l.title_max_chars) || 60, 45), 70);
  l.meta_desc_max = Math.min(Math.max(Number(l.meta_desc_max) || 155, 120), 170);
  l.meta_desc_min = Math.min(Math.max(Number(l.meta_desc_min) || 70, 50), l.meta_desc_max - 20);
  l.faq_min_questions = Math.min(Math.max(Number(l.faq_min_questions) || 3, 0), 6);
  return l;
}

export async function refreshSeoRulebook() {
  const prev = await latestRulebook();
  const prevBlock = prev
    ? `Last week's rulebook (${String(prev.created_at).slice(0, 10)}):\n${JSON.stringify({ summary: prev.summary, rules: prev.rules, limits: prev.limits }).slice(0, 12000)}`
    : 'There is no previous rulebook; this is the first run.';

  const response = await anthropic.messages.create({
    model: MODELS.RESEARCH,
    max_tokens: 12000,
    ...thinking('medium'),
    tools: [SEARCH(12)],
    messages: [{
      role: 'user',
      content: `You maintain the SEO rulebook for a set of small-business blogs (Next.js and static sites). Every post the team writes follows this rulebook, so it must reflect what search engines and AI answer engines reward RIGHT NOW, not what was true years ago.

Today is ${new Date().toISOString().slice(0, 10)}. Search the web and check the current state of:
1. Google Search Central documentation and blog posts from the last few months: helpful content, spam policies (scaled content, site reputation abuse), core and spam updates, title links and snippets, structured data that still produces rich results and what was retired (FAQ rich results ended May 7, 2026; confirm whether anything else changed).
2. Google's guidance for AI Overviews and AI Mode ("Optimizing your website for generative AI features"), plus what Bing, ChatGPT search and Perplexity say about how they pick sources.
3. Current, well-supported findings on title length (characters and pixels before truncation), meta description length, heading structure, author and date signals, internal linking, and answer-first formatting.
4. Anything announced in the last 30 days that a blog should change because of.

Prefer primary sources (developers.google.com, blog.google, Bing Webmaster blog, OpenAI and Perplexity docs) and well-known industry reporting. Never state a rule you did not find support for.

${prevBlock}

Return only JSON:
{
  "summary": "3 to 5 sentences: what matters most for blog posts right now",
  "rules": [{"area": "titles|descriptions|headings|structure|schema|faq|authorship|freshness|linking|ai_answers|spam|technical", "rule": "a concrete instruction a writer can follow", "why": "one sentence", "source_url": "https://..."}],
  "limits": {"title_max_chars": 60, "meta_desc_min": 70, "meta_desc_max": 155, "faq_min_questions": 3, "min_internal_links": 2, "min_words": 700},
  "changes": ["what is different from last week's rulebook and why (empty if nothing changed)"],
  "sources": [{"title": "", "url": ""}]
}
Keep it to the 15 to 25 rules that actually change how a post is written or built.`,
    }],
  });

  const parsed = parseJsonReply(responseText(response));
  if (!parsed || !Array.isArray(parsed.rules) || !parsed.rules.length) throw new Error('The rulebook research came back empty');
  const row = {
    summary: parsed.summary || '',
    rules: parsed.rules.slice(0, 30),
    limits: limitsFrom({ limits: parsed.limits }),
    changes: Array.isArray(parsed.changes) ? parsed.changes : [],
    sources: Array.isArray(parsed.sources) ? parsed.sources.slice(0, 30) : [],
    model: MODELS.RESEARCH,
  };
  const { data, error } = await supabase.from('blog_seo_rulebook').insert(row).select().single();
  if (error) throw new Error(error.message);
  return data;
}

// For the writer and editor prompts.
export async function rulebookBlock() {
  const rb = await latestRulebook().catch(() => null);
  const l = limitsFrom(rb);
  const rules = (rb?.rules || []).map(r => `- [${r.area}] ${r.rule}`).join('\n');
  return `<seo_rulebook>
Current search guidance${rb ? ` (researched ${String(rb.created_at).slice(0, 10)})` : ''}. Follow it; it overrides older habits.
${rb?.summary ? `${rb.summary}\n` : ''}Hard limits: title ${l.title_max_chars} characters or less, meta description ${l.meta_desc_min} to ${l.meta_desc_max} characters, an FAQ section with at least ${l.faq_min_questions} real questions, at least ${l.min_internal_links} internal links, no h1 in the body.
${rules}
</seo_rulebook>`;
}

// ── Search results research per business ─────────────────

async function keywordsFor(biz, max = 8) {
  const out = [];
  const seen = new Set();
  const add = (k, source) => {
    const key = String(k || '').trim().toLowerCase();
    if (!key || seen.has(key) || out.length >= max) return;
    seen.add(key);
    out.push({ keyword: String(k).trim(), source });
  };
  // Topics about to be written.
  const { data: queue } = await supabase.from('blog_content_queue')
    .select('target_keyword, priority, status').eq('business_id', biz.id)
    .in('status', ['queued', 'pending'])
    .order('priority', { ascending: false }).limit(6);
  for (const q of queue || []) add(q.target_keyword, 'queue');
  // The queries already bringing impressions (latest snapshot per post).
  const { data: posts } = await supabase.from('blog_generated_posts').select('id').eq('business_id', biz.id).eq('status', 'published');
  const ids = (posts || []).map(p => p.id);
  if (ids.length) {
    const { data: perf } = await supabase.from('blog_post_performance')
      .select('top_queries, impressions_28d, snapshot_date').in('post_id', ids)
      .order('snapshot_date', { ascending: false }).order('impressions_28d', { ascending: false }).limit(40);
    const queries = [];
    for (const p of perf || []) {
      for (const q of Array.isArray(p.top_queries) ? p.top_queries : []) {
        if (q && typeof q === 'object' && q.query) queries.push(q);
      }
    }
    queries.sort((a, b) => (b.impressions || 0) - (a.impressions || 0));
    for (const q of queries) add(q.query, 'search_console');
  }
  // Nothing queued and no Search Console data yet (new or static sites): use
  // the main keywords of its most recent posts, so every business gets checked.
  if (out.length < 3) {
    const { data: recent } = await supabase.from('blog_generated_posts')
      .select('primary_keyword').eq('business_id', biz.id)
      .in('status', ['published', 'awaiting_review'])
      .order('created_at', { ascending: false }).limit(10);
    for (const r of recent || []) add(r.primary_keyword, 'recent_post');
  }
  return out;
}

export async function researchSerps(biz) {
  const keywords = await keywordsFor(biz);
  if (!keywords.length) return { business: biz.slug, keywords: 0 };

  const response = await anthropic.messages.create({
    model: MODELS.RESEARCH,
    max_tokens: 14000,
    ...thinking('low'),
    tools: [SEARCH(Math.min(4 + keywords.length * 2, 20))],
    messages: [{
      role: 'user',
      content: `You research Google results for ${biz.name} (${biz.domain}). For each search phrase below, search it and report what is ranking right now so the writer can beat it.

${keywords.map((k, i) => `${i + 1}. ${k.keyword}`).join('\n')}

For each phrase work out: the searcher's intent; the top 5 results (title, URL, format such as listicle, guide, tool, comparison, forum thread, and in a few words why it ranks); the sections most of them share; the questions searchers still have (People Also Ask style); the best format and a sensible length to compete; and the one angle that would make a new or updated post clearly better. If ${biz.domain} already ranks, say where.

Return only JSON:
{"results": [{"keyword": "", "intent": "", "top_results": [{"title": "", "url": "", "format": "", "why_it_ranks": ""}], "common_sections": [""], "questions": [""], "recommended_format": "", "recommended_length": "", "angle": "", "notes": ""}]}
Only report what you actually saw. An empty field beats a guess.`,
    }],
  });

  const parsed = parseJsonReply(responseText(response));
  const results = Array.isArray(parsed?.results) ? parsed.results : [];
  const rows = results.filter(r => r?.keyword).map(r => ({
    business_id: biz.id,
    keyword: String(r.keyword).slice(0, 200),
    source: keywords.find(k => k.keyword.toLowerCase() === String(r.keyword).toLowerCase())?.source || 'queue',
    intent: r.intent || null,
    top_results: Array.isArray(r.top_results) ? r.top_results.slice(0, 6) : [],
    common_sections: Array.isArray(r.common_sections) ? r.common_sections.slice(0, 12) : [],
    questions: Array.isArray(r.questions) ? r.questions.slice(0, 10) : [],
    recommended_format: r.recommended_format || null,
    recommended_length: r.recommended_length || null,
    angle: r.angle || null,
    notes: r.notes || null,
  }));
  if (rows.length) {
    const { error } = await supabase.from('blog_serp_research').insert(rows);
    if (error) throw new Error(error.message);
  }
  return { business: biz.slug, keywords: keywords.length, saved: rows.length };
}

// Latest snapshot for one keyword (within 21 days), for the writer.
export async function serpBlock(businessId, keyword) {
  if (!businessId || !keyword) return '';
  const since = new Date(Date.now() - 21 * 864e5).toISOString();
  const { data } = await supabase.from('blog_serp_research').select('*')
    .eq('business_id', businessId).ilike('keyword', String(keyword).trim())
    .gte('created_at', since).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (!data) return '';
  const top = (data.top_results || []).map(t => `- ${t.title} (${t.format || 'page'}): ${t.why_it_ranks || ''} ${t.url || ''}`).join('\n');
  return `<ranking_now>
Weekly search-results check from ${String(data.created_at).slice(0, 10)} for "${data.keyword}".
Intent: ${data.intent || 'unknown'}
What ranks:
${top || '- not captured'}
Sections they share: ${(data.common_sections || []).join('; ') || 'n/a'}
Questions still open: ${(data.questions || []).join('; ') || 'n/a'}
Format to compete: ${data.recommended_format || 'n/a'}${data.recommended_length ? `, about ${data.recommended_length}` : ''}
Angle that beats them: ${data.angle || 'n/a'}
</ranking_now>`;
}
