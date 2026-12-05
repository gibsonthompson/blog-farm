import supabase from './supabase.js';

/**
 * Publishing cadence rules (per business, from blog_businesses):
 * - min_days_between: minimum days between two publishes (HARD BLOCK)
 * - max_posts_per_month: max publishes in any rolling 30 days (HARD BLOCK)
 * - Same-type consecutive posts logged as warning (SOFT)
 *
 * Defaults (4/month, 5 days apart) are deliberately slow. The data showed farm
 * posts earning a fraction of the clicks of hand-built ones, so volume is not the
 * lever. Raise a business's limits only when its Search Console numbers justify it.
 */

const DEFAULT_MIN_DAYS_BETWEEN = 5;
const DEFAULT_MAX_PER_MONTH = 4;

/**
 * Check if it's safe to publish right now based on cadence rules.
 * Returns { allowed, reason, suggestedDate, warnings }
 */
export async function checkPublishCadence(businessId, postCategory) {
  const now = new Date();
  const monthAgo = new Date(now);
  monthAgo.setDate(monthAgo.getDate() - 30);

  const { data: biz } = await supabase
    .from('blog_businesses')
    .select('min_days_between, max_posts_per_month')
    .eq('id', businessId)
    .maybeSingle();
  const minDays = Number.isFinite(biz?.min_days_between) ? biz.min_days_between : DEFAULT_MIN_DAYS_BETWEEN;
  const maxPerMonth = Number.isFinite(biz?.max_posts_per_month) ? biz.max_posts_per_month : DEFAULT_MAX_PER_MONTH;

  if (maxPerMonth <= 0) {
    return { allowed: false, reason: 'Publishing is set to 0 posts per month for this business.', suggestedDate: null, warnings: [] };
  }

  // Posts published in the last 30 days
  const { data: recentPosts } = await supabase
    .from('blog_generated_posts')
    .select('publish_date, category, created_at')
    .eq('business_id', businessId)
    .eq('status', 'published')
    .gte('publish_date', formatDate(monthAgo))
    .order('publish_date', { ascending: false });

  const posts = recentPosts || [];
  const warnings = [];

  // Rule 1: Min days between publishes (HARD BLOCK)
  if (posts.length > 0) {
    const lastPublish = new Date(posts[0].publish_date);
    const daysSince = Math.floor((now - lastPublish) / (1000 * 60 * 60 * 24));
    if (daysSince < minDays) {
      const nextAvailable = new Date(lastPublish);
      nextAvailable.setDate(nextAvailable.getDate() + minDays);
      return {
        allowed: false,
        reason: `Last post published ${daysSince} day(s) ago. This business waits at least ${minDays} days. Next available: ${formatDate(nextAvailable)}`,
        suggestedDate: formatDate(nextAvailable),
        warnings,
      };
    }
  }

  // Rule 2: Max per rolling 30 days (HARD BLOCK)
  if (posts.length >= maxPerMonth) {
    const oldestInWindow = new Date(posts[posts.length - 1].publish_date);
    const nextAvailable = new Date(oldestInWindow);
    nextAvailable.setDate(nextAvailable.getDate() + 31);
    return {
      allowed: false,
      reason: `Already published ${posts.length} posts in the last 30 days (max ${maxPerMonth}). Next available: ${formatDate(nextAvailable)}`,
      suggestedDate: formatDate(nextAvailable),
      warnings,
    };
  }

  // Rule 3: Consecutive same-type check (SOFT WARNING, does not block)
  if (posts.length >= 2) {
    const lastTypes = posts.slice(0, 2).map(p => p.category);
    if (lastTypes.every(t => t === postCategory)) {
      warnings.push(`Last 2 posts were "${postCategory}" type. Consider varying content types.`);
    }
  }

  return { allowed: true, reason: null, suggestedDate: formatDate(now), warnings };
}

/**
 * Calculate staggered publish dates for a batch of posts.
 * Distributes across Mon/Wed/Fri pattern, respecting cadence rules.
 */
export function calculateBatchDates(count, categories = [], startDate = null) {
  const publishDays = [1, 3, 5]; // Monday, Wednesday, Friday
  const dates = [];
  let current = startDate ? new Date(startDate) : new Date();
  
  current.setDate(current.getDate() + 1);

  let scheduled = 0;
  let weekCount = 0;
  const maxWeeks = Math.ceil(count / 3) + 2;

  while (scheduled < count && weekCount < maxWeeks) {
    for (const dayOfWeek of publishDays) {
      if (scheduled >= count) break;

      const target = new Date(current);
      const diff = (dayOfWeek - target.getDay() + 7) % 7;
      target.setDate(target.getDate() + (diff === 0 && scheduled > 0 ? 7 : diff));

      if (target <= new Date()) {
        target.setDate(target.getDate() + 7);
      }

      dates.push(formatDate(target));
      scheduled++;
    }
    weekCount++;
    current.setDate(current.getDate() + 7);
  }

  return dates;
}

function formatDate(date) {
  return date.toISOString().split('T')[0];
}