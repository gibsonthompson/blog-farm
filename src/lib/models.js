/**
 * Claude model IDs used across the farm. Change models here, nowhere else.
 *
 *  WRITER    long-form drafting and revisions (quality matters most)
 *  RESEARCH  web-search research pass before writing
 *  QC        the editor review / fact check
 *  STRATEGY  topic planning
 *  FAST      short structured jobs (dedup judgment, metadata extraction, templates)
 */
export const MODELS = {
  WRITER: 'claude-sonnet-5-5',
  RESEARCH: 'claude-sonnet-5-5',
  QC: 'claude-sonnet-5-5',
  STRATEGY: 'claude-sonnet-5-5',
  FAST: 'claude-haiku-5-5',
};

// Basic web search (no code-execution filtering, keeps research cheap).
export const WEB_SEARCH_TOOL = { type: 'web_search_20250305', name: 'web_search', max_uses: 6 };

// Current models only accept adaptive thinking. The old
// { type: 'enabled', budget_tokens } shape is rejected with a 400.
// effort: 'low' | 'medium' | 'high'
export function thinking(effort = 'high') {
  return { thinking: { type: 'adaptive' }, output_config: { effort } };
}

// All text from a Messages API response, ignoring thinking / tool blocks.
// Never assume content[0] is text.
export function responseText(response) {
  return (response?.content || [])
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('\n')
    .trim();
}

// Pull the first JSON object out of a model reply (handles fences and any
// commentary around it). Returns null when nothing parses.
export function parseJsonReply(text) {
  if (!text) return null;
  const clean = String(text).replace(/```json\n?|```/g, '').trim();
  try { return JSON.parse(clean); } catch { /* fall through */ }
  const start = clean.indexOf('{');
  const end = clean.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try { return JSON.parse(clean.slice(start, end + 1)); } catch { return null; }
}
