import { NextResponse } from 'next/server';
import { importFinishedPost } from '@/lib/pipeline.js';

export const maxDuration = 60;

/**
 * POST /api/posts/import  { business, source }
 * Adds a post written by hand (two-block format) to Review. Site checks only, no AI.
 */
export async function POST(request) {
  try {
    const { business, source } = await request.json();
    if (!business) return NextResponse.json({ error: 'Pick a business' }, { status: 400 });
    const result = await importFinishedPost(business, source);
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
