/**
 * Product knowledge ("the brain") for a business.
 *
 * A business can point at a live knowledge source with blog_businesses.knowledge_url.
 * For VoiceAI Connect that is the same Support Brain the support assistants read
 * (https://api.myvoiceaiconnect.com/api/public/support-knowledge), so every post is
 * written and fact-checked against what the product actually does today: plans,
 * prices, features, limits and the exact names of things in the dashboard.
 *
 * The source can return JSON ({ knowledge: "..." }) or plain text.
 * Cached in memory for 10 minutes per URL so one pipeline run does not refetch it.
 */

import { localKnowledge, activeNotes, notesText } from './site-knowledge.js';

const TTL_MS = 10 * 60 * 1000;
const MAX_CHARS = 120000; // hard cap so a runaway source can't blow the prompt
const cache = new Map();

export function isLocal(biz) {
  return biz?.kind === 'local_service';
}

/**
 * Local service businesses (JB Lawn, Green Line): the knowledge is their own
 * website plus Google posts, offers and owner notes (see site-knowledge.js).
 * Returns { text, links, ... } or null.
 */
export async function getKnowledgeData(biz, opts = {}) {
  if (isLocal(biz)) return localKnowledge(biz, opts);
  const text = await getKnowledge(biz);
  return text ? { text, links: [] } : null;
}

export async function getKnowledge(biz) {
  if (isLocal(biz)) return (await localKnowledge(biz))?.text || null;
  const url = (biz?.knowledge_url || '').trim();
  if (!url) return null;

  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.text;

  try {
    const res = await fetch(url, { headers: { Accept: 'application/json, text/plain' }, cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = await res.text();
    let text = raw;
    try {
      const json = JSON.parse(raw);
      text = typeof json === 'string' ? json : (json.knowledge || json.text || json.content || raw);
    } catch { /* plain text */ }
    text = String(text || '').trim().slice(0, MAX_CHARS);
    if (text.length < 200) throw new Error('Knowledge source returned almost nothing');
    const notes = notesText(await activeNotes(biz.id).catch(() => []));
    if (notes) text = `${notes}\n\n${text}`;
    cache.set(url, { text, at: Date.now() });
    return text;
  } catch (err) {
    console.error(`[knowledge] ${biz?.slug}: ${err.message}`);
    // A stale copy is better than none.
    if (hit) return hit.text;
    return null;
  }
}

// For writing and fact-checking: a business with a knowledge source must have
// it. Writing VoiceAI Connect facts from the older brand kit when the Support
// Brain is unreachable is how wrong prices got published before, so the step
// fails instead and the pipeline retries it on the next run.
export async function requireKnowledge(biz) {
  const text = await getKnowledge(biz);
  if (isLocal(biz) && !text) {
    throw new Error(`The website for ${biz.name} (https://www.${String(biz.domain).replace(/^www\./, '')}) could not be read, so nothing was written. It will retry on the next run.`);
  }
  if ((biz?.knowledge_url || '').trim() && !text) {
    throw new Error(`The product knowledge (${biz.knowledge_url}) could not be loaded, so nothing was written. It will retry on the next run.`);
  }
  return text;
}

// Quick health check for the Businesses screen.
export async function checkKnowledge(biz) {
  const data = await getKnowledgeData(biz);
  return { connected: !!data?.text, chars: data?.text ? data.text.length : 0, pages: data?.pages || null, crawledAt: data?.crawledAt || null };
}

// The block every prompt gets when a business has a knowledge source.
export function knowledgeBlock(text, companyName, biz = null) {
  if (!text) return '';
  if (isLocal(biz)) return `<business_knowledge>
This is ${companyName}'s own website (every page except the blog) plus its Google Business Profile posts, current offers and the owner's notes. It is the single source of truth about the business.

Rules:
- Services, what a visit includes, prices, service area, phone number, hours and guarantees must match this. If it is not here, do not claim it.
- Prices: only use a price that appears here, worded the way it appears here. Never invent a price, a range, a discount or a fee for ${companyName}.
- Phone number and links: use the ones here. The website pages listed are the only service and city pages that exist.
- Reviews: you may quote a real review that appears here word for word with the reviewer's first name. Never invent or paraphrase one as a quote.
- When this conflicts with anything else in this prompt (brand kit, research, older posts), this wins.

${text}
</business_knowledge>`;
  return `<product_knowledge>
This is the official, current knowledge base for ${companyName}. It is the single source of truth for what ${companyName} is, what it does, its plans, prices, limits, features and the names of things in the product.

Rules:
- Any fact about ${companyName} must match this knowledge base. If the knowledge base does not say it, do not claim it.
- When this conflicts with anything else in this prompt (brand kit, research, older posts), this wins.
- Use the exact names the knowledge base uses for plans, pages, tabs and buttons.
- Do not describe how the product is built behind the scenes (vendors, models, infrastructure). Describe what it does for the reader.

${text}
</product_knowledge>`;
}
