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

const TTL_MS = 10 * 60 * 1000;
const MAX_CHARS = 120000; // hard cap so a runaway source can't blow the prompt
const cache = new Map();

export async function getKnowledge(biz) {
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
    cache.set(url, { text, at: Date.now() });
    return text;
  } catch (err) {
    console.error(`[knowledge] ${biz?.slug}: ${err.message}`);
    // A stale copy is better than none.
    if (hit) return hit.text;
    return null;
  }
}

// Quick health check for the Businesses screen.
export async function checkKnowledge(biz) {
  const text = await getKnowledge(biz);
  return { connected: !!text, chars: text ? text.length : 0 };
}

// The block every prompt gets when a business has a knowledge source.
export function knowledgeBlock(text, companyName) {
  if (!text) return '';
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
