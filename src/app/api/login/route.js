import { NextResponse } from 'next/server';
import { COOKIE_NAME, SESSION_DAYS, createSessionToken, passwordConfigured, passwordMatches } from '@/lib/auth.js';

// POST { password } logs in. DELETE logs out.
export async function POST(request) {
  if (!passwordConfigured()) {
    return NextResponse.json({ error: 'DASHBOARD_PASSWORD is not set in Vercel yet.' }, { status: 503 });
  }
  const { password } = await request.json().catch(() => ({}));
  if (!passwordMatches(password)) {
    // Small delay so the password can't be guessed quickly.
    await new Promise(r => setTimeout(r, 600));
    return NextResponse.json({ error: 'Wrong password' }, { status: 401 });
  }
  const res = NextResponse.json({ ok: true });
  res.cookies.set(COOKIE_NAME, await createSessionToken(), {
    httpOnly: true, secure: true, sameSite: 'lax', path: '/',
    maxAge: SESSION_DAYS * 24 * 60 * 60,
  });
  return res;
}

export async function DELETE() {
  const res = NextResponse.json({ ok: true });
  res.cookies.set(COOKIE_NAME, '', { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: 0 });
  return res;
}
