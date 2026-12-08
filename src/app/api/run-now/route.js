import { NextResponse } from 'next/server';
import supabase from '@/lib/supabase.js';

export const maxDuration = 30;

/**
 * POST /api/run-now { business }
 * Starts one autopilot run for a business right away (the Run Now button).
 * The run itself takes a few minutes and happens on its own; this returns as
 * soon as it has started.
 */
export async function POST(request) {
  const { business } = await request.json().catch(() => ({}));
  const { data: biz } = await supabase.from('blog_businesses').select('slug, active').eq('slug', business || '').maybeSingle();
  if (!biz) return NextResponse.json({ error: 'Business not found' }, { status: 404 });
  if (biz.active === false) return NextResponse.json({ error: 'Autopilot is off for this business. Turn it on first.' }, { status: 400 });

  const origin = new URL(request.url).origin;
  const run = fetch(`${origin}/api/cron/autopilot?business=${encodeURIComponent(biz.slug)}&run=manual`, {
    headers: { Authorization: `Bearer ${process.env.CRON_SECRET}`, 'User-Agent': 'blog-farm run-now' },
  }).catch(() => null);
  // Give the request time to reach the autopilot; it keeps running after this returns.
  await Promise.race([run, new Promise(r => setTimeout(r, 2500))]);
  return NextResponse.json({ started: true });
}
