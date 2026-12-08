import { NextResponse } from 'next/server';
import { buildWritingBrief } from '@/lib/claude.js';

export const maxDuration = 60;

/**
 * GET /api/writing-brief?business=<slug>
 * The full brief to paste into Claude Code or claude.ai. No AI calls.
 */
export async function GET(request) {
  const slug = new URL(request.url).searchParams.get('business');
  if (!slug) return NextResponse.json({ error: 'Pick a business' }, { status: 400 });
  try {
    const brief = await buildWritingBrief(slug);
    return NextResponse.json({ brief, chars: brief.length });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
