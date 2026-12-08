import { NextResponse } from 'next/server';
import { COOKIE_NAME, verifySessionToken, hasCronBearer } from '@/lib/auth.js';

// Everything needs the dashboard login except the login itself, static files,
// and calls that carry the CRON_SECRET bearer (Vercel crons, scripts).
export async function middleware(request) {
  const { pathname } = request.nextUrl;

  if (pathname === '/login' || pathname.startsWith('/api/login')) return NextResponse.next();
  if (hasCronBearer(request)) return NextResponse.next();

  const ok = await verifySessionToken(request.cookies.get(COOKIE_NAME)?.value);
  if (ok) return NextResponse.next();

  if (pathname.startsWith('/api/')) {
    return NextResponse.json({ error: 'Not logged in' }, { status: 401 });
  }
  const url = request.nextUrl.clone();
  url.pathname = '/login';
  url.search = pathname && pathname !== '/' ? `?next=${encodeURIComponent(pathname + request.nextUrl.search)}` : '';
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|icon.png|apple-icon.png|robots.txt).*)'],
};
