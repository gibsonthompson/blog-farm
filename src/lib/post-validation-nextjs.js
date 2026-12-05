/**
 * NEXT.JS-MODE POST VALIDATION  (VoiceAI Connect)
 *
 * The existing validatePost() in post-validation.js is written for CallBird's
 * full static HTML pages (DOCTYPE, <head>, GTM, canonical, footer, CallBird
 * pricing/phone). VoiceAI Connect posts are Next.js content FRAGMENTS with none
 * of that, which is why the pipeline currently skips validatePost in nextjs
 * mode, leaving VAC posts with no enforced quality, GEO, or pricing gate.
 *
 * This validator fills that gap. It runs on the content fragment + metadata and
 * enforces:
 *   - the GEO citation levers (statistics, external citations, quotation,
 *     self-contained answer, depth, real structure, no keyword stuffing)
 *   - VoiceAI Connect ground truth (correct pricing, no CallBird artifacts
 *     leaking into the white-label brand, correct author)
 *
 * Same return shape as validatePost:  { valid, errors[], warnings[], stats }
 *   errors   = block publishing (route sets status 'revision_needed')
 *   warnings = should fix, do not block
 */

// ─────────────────────────────────────────────────────────────
//  VoiceAI Connect ground truth  --  CONFIRM the pricing block.
//  Wrong pricing that publishes is worse than thin content, so
//  this list is the allowlist of prices that may appear. Any
//  $NN..$NNN not in validPrices (and inside the monthly range)
//  is flagged. Leave validPrices empty to disable the check.
// ─────────────────────────────────────────────────────────────
const VAC = {
  author: 'Gibson Thompson',
  domain: 'myvoiceaiconnect.com',
  // Real platform fees (what agencies pay VoiceAI Connect): Free $0, Pro $99, Scale $499.
  // Client-resale, competitor, and market-range prices are NOT VAC's price and are left alone.
  realPlatformPrices: ['$0', '$99', '$499'],
  fabTierNames: ['Starter', 'Professional', 'Enterprise'], // real plan names are Free / Pro / Scale
  priceRange: [50, 600],      // platform-fee band to inspect
  // True white-label leaks only. A2P 10DLC / SOC 2 are generic compliance standards
  // VAC can also claim, so they are NOT treated as leaks.
  callbirdArtifacts: [
    'callbirdai.com', 'callbird', '(505) 594-5806', '505-594-5806', '+15055945806',
  ],
  competitorDomains: [
    'smith.ai', 'ruby.com', 'dialzara.com', 'myaifrontdesk.com', 'goodcall.com',
    'rosie.ai', 'userosie.com', 'aira.io', 'upfirst.com', 'abbyconnect.com',
    'nexa.com', 'synthflow.ai', 'bland.ai',
  ],
};

// GEO thresholds
const MIN_WORDS_ERROR = 1000;
const MIN_WORDS_WARN = 1500;
const MIN_CITATIONS = 2;      // external sources (GEO lever)
const MIN_H2 = 3;
const KW_DENSITY_MAX = 0.035; // 3.5% -> stuffing
const LEAD_MIN = 25;
const LEAD_MAX = 80;

const BANNED_PHRASES = [
  "in today's fast-paced", "in today's competitive", "in today's digital",
  'in the ever-evolving', 'in an increasingly', "let's dive in", "let's explore",
  "let's take a closer look", "it's no secret", 'it goes without saying',
  'cutting-edge', 'game-changing', 'revolutionizing', 'leverage ai', 'leveraging ai',
  'comprehensive guide to', 'the ultimate guide',
];

export function validateNextjsPost(html, metadata = {}, biz = null) {
  // VoiceAI Connect ground-truth checks (pricing, tier names, CallBird leaks,
  // competitor links) only apply to VAC. Every other business gets the general
  // quality checks only. No biz passed = legacy VAC caller.
  const isVac = !biz || biz.slug === 'voiceai-connect';
  const ownDomain = (biz?.domain || VAC.domain).replace(/^www\./, '');
  const errors = [];
  const warnings = [];
  const text = stripHtml(html);
  const textLower = text.toLowerCase();
  const wordCount = text.split(/\s+/).filter(Boolean).length;

  // ═══ GEO LEVERS (the reason VAC content gets cited) ═══

  // Depth
  if (wordCount < MIN_WORDS_ERROR) errors.push(`Content too thin: ${wordCount} words (minimum ${MIN_WORDS_ERROR})`);
  else if (wordCount < MIN_WORDS_WARN) warnings.push(`Content is light: ${wordCount} words (target 1800+)`);

  // Statistics (Princeton: strongest citation lever)
  const stats = countStats(text);
  if (stats < 1) errors.push('No statistics found -- add 2 to 3 concrete, sourced numbers');
  else if (stats < 2) warnings.push(`Only ${stats} statistic -- target 2 to 3 sourced numbers`);

  // External citations (GEO lever). The writer degrades to zero external links when
  // research finds no URLs (rather than fabricate). Citations genuinely improve a
  // post, but on niche topics research legitimately returns nothing linkable, and
  // hard-blocking there creates an unpublishable post through no fault of the writer.
  // So this is a WARNING, never a blocking error: we keep the signal without the
  // deadlock. The strategy still requests citations and research still gathers them
  // when it can.
  const citations = countExternalCitations(html, ownDomain);
  if (citations === 0) warnings.push('No external citations -- research returned no linkable sources for this topic (post still publishable)');
  else if (citations < MIN_CITATIONS) warnings.push(`Only ${citations} external citation -- target ${MIN_CITATIONS} to 3`);

  // Quotation (GEO lever)
  if (countQuotes(html) < 1) warnings.push('No direct quotation found -- add one attributed quote');

  // Structure: H2 count + self-contained lead answer
  const h2s = (html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/gi) || []).map(h => stripHtml(h));
  if (h2s.length < MIN_H2) errors.push(`Only ${h2s.length} H2 section(s) -- need at least ${MIN_H2}, each answering a question`);
  const lead = leadAnswerWords(html);
  if (lead < LEAD_MIN || lead > LEAD_MAX) warnings.push(`Opening answer block is ${lead} words (target 40 to 60, front-loaded)`);

  // Keyword stuffing (Princeton: negative lever)
  const kw = metadata.primary_keyword || metadata.primaryKeyword;
  const density = keywordDensity(text, kw);
  if (density > KW_DENSITY_MAX) errors.push(`Keyword stuffing: "${kw}" at ${(density * 100).toFixed(1)}% density (max ${(KW_DENSITY_MAX * 100)}%)`);

  // ═══ VOICEAI CONNECT GROUND TRUTH ═══
  if (isVac) {

  // Author (from metadata -- the fragment does not carry the byline; the layout does)
  const metaAuthor = typeof metadata.author === 'string' ? metadata.author : metadata.author?.name;
  if (metaAuthor && metaAuthor !== VAC.author) warnings.push(`Author is "${metaAuthor}" -- expected "${VAC.author}"`);

  // CallBird artifacts must not leak into the white-label brand
  for (const artifact of VAC.callbirdArtifacts) {
    if (textLower.includes(artifact.toLowerCase()) || html.toLowerCase().includes(artifact.toLowerCase())) {
      errors.push(`CallBird artifact leaked into VoiceAI Connect post: "${artifact}"`);
    }
  }

  // Pricing ground truth (context-aware). Only flag a price ATTRIBUTED TO VoiceAI Connect
  // as a platform fee that is not a real tier. Resale ("charge clients $X"), competitor,
  // and market-range prices are legitimate and left alone.
  const resaleCtx = /charge|client pays|clients pay|per client|per-client|resell|resale|markup|you charge|bill your|to your client|set your own price|what to charge|retail|illustrative/;
  const competitorCtx = /echowin|smith|ruby|dialzara|goodcall|synthflow|bland|autocalls|voxtell|callin|insighto|trillet|front desk|rosie|abby|nexa|air\.?ai|alternative|competitor/;
  // Calculation context: the number is a computed RESULT (platform cost total, margin,
  // revenue) built from the real rates, not a stated plan price. The writer legitimately
  // shows "$99 + ($9.99 × 20) = $298.80" as platform cost at scale. Fabricated USAGE math
  // (invented minutes) is blocked upstream in the writer strategy, so allowing calculation
  // outputs here is safe and stops false-flagging correct arithmetic.
  const calcCtx = /=\s*\$|\+\s*\$|×|\bx\s*\$|\*\s*\$|platform cost|total|margin|revenue|gross|profit|adds up|comes to|works out|\bcosts?:|before usage|per client fee|\/client|\bfee[s)]/;
  const priceRe = /\$(\d{2,3})(?:\.\d{2})?(?!\d)/g;

  // PASS 1: Find every price value that appears in a resale/retail context ANYWHERE in
  // the post. An agency's retail price to its clients (e.g. "$149/month each") is used
  // consistently throughout an article, but the "charge your clients" verb is often only
  // near the FIRST mention. Once a value is established as retail, trust it everywhere and
  // never flag it as a VAC platform fee.
  const retailValues = new Set();
  let rp;
  const priceReScan = /\$(\d{2,3})(?:\.\d{2})?(?!\d)/g;
  while ((rp = priceReScan.exec(text)) !== null) {
    const win = text.slice(Math.max(0, rp.index - 80), Math.min(text.length, rp.index + 80)).toLowerCase();
    if (resaleCtx.test(win)) retailValues.add(rp[1]);
  }

  const badVacPrices = new Set();
  let pm;
  while ((pm = priceRe.exec(text)) !== null) {
    const n = parseInt(pm[1], 10);
    if (n < VAC.priceRange[0] || n > VAC.priceRange[1]) continue;
    if (VAC.realPlatformPrices.includes('$' + pm[1])) continue;
    if (retailValues.has(pm[1])) continue; // established as agency retail price elsewhere in the post
    const win = text.slice(Math.max(0, pm.index - 70), Math.min(text.length, pm.index + 70)).toLowerCase();
    const vacAttributed = win.includes('voiceai connect') || win.includes('platform fee') || win.includes('platform cost');
    if (!vacAttributed) continue;
    if (resaleCtx.test(win) || competitorCtx.test(win)) continue;
    if (calcCtx.test(win)) continue; // computed result from real rates, not a stated plan price
    badVacPrices.add('$' + pm[1]);
  }
  if (badVacPrices.size) {
    errors.push(`VoiceAI Connect platform price stated as ${[...badVacPrices].join(', ')} -- real plans are Free ($0), Pro ($99), Scale ($499)`);
  }

  // Fabricated tier names (VAC plans are Free / Pro / Scale). Only flag when the tier
  // word is genuinely attributed to VoiceAI Connect AND not describing a competitor.
  // Comparison posts legitimately say "Air.ai is built for Enterprise teams" etc., which
  // must NOT be flagged. Require "voiceai connect" close by AND no competitor name in the
  // window (competitor mention means the tier belongs to them, not VAC).
  const fabFound = VAC.fabTierNames.filter(name => {
    const nameLower = name.toLowerCase();
    // Scan every occurrence, not just the first.
    let idx = textLower.indexOf(nameLower);
    while (idx >= 0) {
      const around = textLower.slice(Math.max(0, idx - 80), idx + 80);
      const vacClose = around.includes('voiceai connect');
      const competitorClose = VAC.competitorNames
        ? VAC.competitorNames.some(c => around.includes(c.toLowerCase()))
        : /air\.?ai|synthflow|autocalls|echowin|smith|ruby|dialzara|goodcall|bland|voxtell|insighto|trillet|rosie|abby|nexa/.test(around);
      // Fabricated VAC tier only if VAC is named nearby AND no competitor is.
      if (vacClose && !competitorClose) return true;
      idx = textLower.indexOf(nameLower, idx + 1);
    }
    return false;
  });
  if (fabFound.length) {
    errors.push(`Fabricated VoiceAI Connect tier name(s): ${fabFound.join(', ')} -- real plans are Free, Pro, Scale`);
  }

  // Competitor domain links
  const hrefs = (html.match(/href="([^"]*)"/gi) || []).map(h => h.replace(/href="/i, '').replace(/"$/, ''));
  for (const url of hrefs) {
    for (const comp of VAC.competitorDomains) {
      if (url.includes(comp)) errors.push(`Link to competitor domain: ${url}`);
    }
  }

  }

  // AI slop (warning)
  for (const phrase of BANNED_PHRASES) {
    if (textLower.includes(phrase)) warnings.push(`AI slop phrase: "${phrase}"`);
  }

  // Meta description sanity
  const desc = metadata.meta_description || '';
  if (desc && desc.length > 160) warnings.push(`Meta description is ${desc.length} chars (recommended <155)`);

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    stats: { wordCount, h2Count: h2s.length, statistics: stats, citations, leadWords: lead, keywordDensity: Number(density.toFixed(3)) },
  };
}

// ── helpers ──

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
    .replace(/\s+/g, ' ').trim();
}

function countStats(text) {
  const pats = [
    /\b\d{1,3}(?:\.\d+)?\s?%/g,
    /\$\s?\d[\d,]*(?:\.\d+)?/g,
    /\b\d[\d,]{2,}(?:\.\d+)?\b/g,
    /\b\d+(?:\.\d+)?\s?(?:x|times|percent|million|billion|thousand|hours?|minutes?|seconds?|days?)\b/gi,
  ];
  const hits = new Set();
  for (const re of pats) { const m = text.match(re); if (m) m.forEach(h => hits.add(h.trim().toLowerCase())); }
  return hits.size;
}

function countQuotes(html) {
  const text = stripHtml(html);
  let n = (html.match(/<blockquote/gi) || []).length;
  const q = text.match(/["\u201C][^"\u201C\u201D]{15,}["\u201D]/g);
  if (q) n += q.length;
  return n;
}

function countExternalCitations(html, ownDomain = VAC.domain) {
  const links = [...String(html || '').matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map(m => m[1]);
  const ext = links.filter(h => {
    if (!/^https?:\/\//i.test(h)) return false;
    try { return !new URL(h).host.includes(ownDomain); } catch { return false; }
  });
  return new Set(ext).size;
}

function leadAnswerWords(html) {
  const m = String(html || '').match(/<p[^>]*>([\s\S]*?)<\/p>/i);
  const first = m ? stripHtml(m[1]) : stripHtml(html).split(/(?<=[.!?])\s/)[0] || '';
  return first.split(/\s+/).filter(Boolean).length;
}

function keywordDensity(text, keyword) {
  if (!keyword) return 0;
  const total = text.split(/\s+/).filter(Boolean).length;
  if (!total) return 0;
  const kw = keyword.toLowerCase().trim();
  const body = text.toLowerCase();
  let count = 0, i = 0;
  while ((i = body.indexOf(kw, i)) !== -1) { count++; i += kw.length; }
  return (count * kw.split(/\s+/).length) / total;
}