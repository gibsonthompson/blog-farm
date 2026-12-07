import { NextResponse } from 'next/server';
import supabase from '@/lib/supabase.js';
import { getSiteKnowledge, activeNotes } from '@/lib/site-knowledge.js';

export const maxDuration = 120;

/**
 * Business knowledge for local service businesses.
 *
 * GET  /api/knowledge?business=jb-lawn
 *      -> { site: { pages, chars, crawled_at, changed_at, error }, notes: [...] }
 *
 * POST { business, action: 'refresh' }                    re-read the website now
 * POST { business, action: 'add', source, title, body, starts_on, ends_on }
 *      source: 'gbp_post' (Google Business Profile post) | 'offer' | 'owner' | 'website'
 * POST { business, action: 'remove', id }
 *
 * Works from the dashboard (login cookie) and from scripts or other apps with
 * the CRON_SECRET bearer, so a Google posting tool can send every post here.
 */

async function bizFor(slug) {
  if (!slug) return null;
  return (await supabase.from('blog_businesses').select('*').eq('slug', slug).maybeSingle()).data;
}

async function snapshot(biz) {
  const { data: site } = await supabase.from('blog_site_knowledge')
    .select('pages, crawled_at, changed_at, error, text').eq('business_id', biz.id).maybeSingle();
  const notes = await activeNotes(biz.id);
  return {
    site: site ? { pages: site.pages, chars: (site.text || '').length, crawled_at: site.crawled_at, changed_at: site.changed_at, error: site.error } : null,
    notes,
  };
}

export async function GET(request) {
  const biz = await bizFor(new URL(request.url).searchParams.get('business'));
  if (!biz) return NextResponse.json({ error: 'Business not found' }, { status: 404 });
  return NextResponse.json(await snapshot(biz));
}

export async function POST(request) {
  const body = await request.json().catch(() => ({}));
  const biz = await bizFor(body.business);
  if (!biz) return NextResponse.json({ error: 'Business not found' }, { status: 404 });

  if (body.action === 'refresh') {
    if (biz.kind !== 'local_service') return NextResponse.json({ error: 'This business reads its knowledge from its knowledge link, not its website' }, { status: 400 });
    const row = await getSiteKnowledge(biz, { force: true });
    if (!row) return NextResponse.json({ error: `Could not read https://www.${String(biz.domain).replace(/^www\./, '')}` }, { status: 502 });
    return NextResponse.json(await snapshot(biz));
  }

  if (body.action === 'add') {
    const source = ['gbp_post', 'offer', 'owner', 'website'].includes(body.source) ? body.source : 'owner';
    const text = String(body.body || '').trim();
    if (text.length < 5) return NextResponse.json({ error: 'Write the note first' }, { status: 400 });
    const date = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null);
    const { error } = await supabase.from('blog_knowledge_notes').insert({
      business_id: biz.id,
      source,
      title: String(body.title || '').trim().slice(0, 160) || null,
      body: text.slice(0, 4000),
      starts_on: date(body.starts_on),
      ends_on: date(body.ends_on),
    });
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json(await snapshot(biz));
  }

  if (body.action === 'remove') {
    if (!body.id) return NextResponse.json({ error: 'id is required' }, { status: 400 });
    const { error } = await supabase.from('blog_knowledge_notes').update({ active: false }).eq('id', body.id).eq('business_id', biz.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json(await snapshot(biz));
  }

  return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
}
