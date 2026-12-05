import { NextResponse } from 'next/server';
import { sendSms } from '@/lib/sms.js';
import { appUrl } from '@/lib/notify.js';

// Sends a test text so Gibson can confirm review texts reach his phone.
export async function POST() {
  const result = await sendSms(`Blog Farm test text. Review links will look like ${appUrl()}/review/...`);
  if (!result.sent) {
    const why = result.reason === 'missing_config'
      ? 'TELNYX_API_KEY or OWNER_PHONE_NUMBER is not set in Vercel.'
      : `Telnyx refused it: ${String(result.error || '').slice(0, 200)}`;
    return NextResponse.json({ sent: false, error: why }, { status: 502 });
  }
  return NextResponse.json({ sent: true });
}
