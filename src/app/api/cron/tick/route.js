import { NextResponse } from 'next/server';
import supabase from '@/lib/supabase.js';
import { hasCronBearer } from '@/lib/auth.js';
import { isDue } from '@/lib/schedule.js';

export const maxDuration = 300;

/**
 * GET /api/cron/tick  (Vercel cron, every hour at :05)
 *
 * Starts the autopilot for every business whose own schedule (set on the
 * Businesses screen) includes this hour in its time zone. Each business runs as
 * its own request, so one slow business never holds up another.
 */
export async function GET(request) {
  if (!hasCronBearer(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { data: all } = await supabase.from('blog_businesses').select('slug, active, run_hours, run_days, timezone');
  const due = (all || []).filter(b => b.active !== false && isDue(b));
  if (!due.length) return NextResponse.json({ success: true, started: [] });

  const origin = new URL(request.url).origin;
  const results = await Promise.allSettled(due.map(b =>
    fetch(`${origin}/api/cron/autopilot?business=${encodeURIComponent(b.slug)}&run=scheduled`, {
      headers: { Authorization: `Bearer ${process.env.CRON_SECRET}`, 'User-Agent': 'vercel-cron (blog-farm tick)' },
      signal: AbortSignal.timeout(290 * 1000),
    }).then(r => r.status)));

  return NextResponse.json({
    success: true,
    started: due.map((b, i) => ({ business: b.slug, status: results[i].status === 'fulfilled' ? results[i].value : 'still running' })),
  });
}
