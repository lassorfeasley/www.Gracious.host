import { NextRequest, NextResponse } from 'next/server';
import { Webhook } from 'standardwebhooks';
import { sendEmail, appUrl } from '@/lib/email/send';
import { activity, errorField, hostField } from '@/lib/activity';
import AuthConfirmSignupEmail from '../../../../../emails/auth-confirm-signup';
import AuthMagicLinkEmail from '../../../../../emails/auth-magic-link';
import AuthRecoveryEmail from '../../../../../emails/auth-recovery';

// Node runtime: signature verification + email rendering need full Node APIs.
export const runtime = 'nodejs';

interface SupabaseEmailHookPayload {
  user: {
    email: string;
    user_metadata?: { first_name?: string | null; last_name?: string | null };
  };
  email_data: {
    token: string;
    token_hash: string;
    redirect_to: string;
    email_action_type: string;
    site_url: string;
  };
}

/**
 * Supabase sends redirect_to as a full URL (whatever the client passed to
 * redirectTo), but /auth/confirm expects a same-origin path. Reduce it to
 * path + query so links like the password-reset redirect survive the trip.
 */
function toNextPath(redirectTo: string): string {
  if (!redirectTo) return '/dashboard';
  if (redirectTo.startsWith('/')) return redirectTo;
  try {
    const url = new URL(redirectTo);
    return `${url.pathname}${url.search}` || '/dashboard';
  } catch {
    return '/dashboard';
  }
}

/**
 * Builds the link that completes the auth action. It points at our own
 * /auth/confirm route (token_hash flow) so the styling and post-verify
 * redirect stay under our control.
 */
function buildActionUrl(
  emailData: SupabaseEmailHookPayload['email_data']
): string {
  const params = new URLSearchParams({
    token_hash: emailData.token_hash,
    type: emailData.email_action_type,
    next: toNextPath(emailData.redirect_to),
  });
  return `${appUrl()}/auth/confirm?${params.toString()}`;
}

function verifyPayload(body: string, request: NextRequest): SupabaseEmailHookPayload {
  const secret = process.env.SEND_EMAIL_HOOK_SECRET;

  // In local dev without a configured secret, accept the payload as-is so the
  // hook can be exercised against the Supabase CLI. Never skip in production.
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('SEND_EMAIL_HOOK_SECRET is not configured');
    }
    console.warn('[auth-hook] SEND_EMAIL_HOOK_SECRET not set — skipping signature verification (dev only)');
    return JSON.parse(body) as SupabaseEmailHookPayload;
  }

  const wh = new Webhook(secret.replace('v1,whsec_', ''));
  return wh.verify(body, {
    'webhook-id': request.headers.get('webhook-id') ?? '',
    'webhook-timestamp': request.headers.get('webhook-timestamp') ?? '',
    'webhook-signature': request.headers.get('webhook-signature') ?? '',
  }) as SupabaseEmailHookPayload;
}

export async function POST(request: NextRequest) {
  const body = await request.text();

  let payload: SupabaseEmailHookPayload;
  try {
    payload = verifyPayload(body, request);
  } catch (err) {
    console.error('[auth-hook] signature verification failed:', err);
    return NextResponse.json(
      { error: { http_code: 401, message: 'Invalid signature' } },
      { status: 401 }
    );
  }

  try {
    const { user, email_data: emailData } = payload;
    const actionUrl = buildActionUrl(emailData);
    const token = emailData.token || undefined;

    let subject: string;
    let react: React.ReactElement;

    switch (emailData.email_action_type) {
      case 'magiclink':
        subject = 'Your Gracious sign-in link';
        react = AuthMagicLinkEmail({ signInUrl: actionUrl, token });
        break;
      case 'recovery':
        subject = 'Reset your Gracious password';
        react = AuthRecoveryEmail({ resetUrl: actionUrl, token });
        break;
      case 'email_change':
        subject = 'Confirm your new email address';
        react = AuthConfirmSignupEmail({ confirmUrl: actionUrl, token });
        break;
      case 'signup':
      case 'invite':
      case 'email':
      default:
        subject = 'Confirm your email for Gracious';
        react = AuthConfirmSignupEmail({ confirmUrl: actionUrl, token });
        break;
    }

    await sendEmail({ to: user.email, subject, react });

    // Only the host signup page calls signUp(); invited guests get sign-in
    // links minted server-side, which never reach this hook.
    if (emailData.email_action_type === 'signup') {
      const meta = user.user_metadata ?? {};
      const name = [meta.first_name, meta.last_name].filter(Boolean).join(' ');
      activity({
        event: 'account.signed_up',
        title: 'New host signed up',
        emoji: ':wave:',
        level: 'success',
        fields: [hostField({ name, email: user.email })],
      });
    }

    // Supabase's hook client requires a JSON body; a bare 200 is reported
    // back to the auth API as "Invalid Content-Type".
    return NextResponse.json({});
  } catch (err) {
    console.error('[auth-hook] failed to send email:', err);
    activity({
      event: 'auth.email_failed',
      title: 'Sign-in or signup email failed to send',
      level: 'error',
      fields: [
        { label: 'Kind', value: payload.email_data?.email_action_type, style: 'code' },
        errorField(err),
      ],
    });
    return NextResponse.json(
      { error: { http_code: 500, message: 'Failed to send email' } },
      { status: 500 }
    );
  }
}
