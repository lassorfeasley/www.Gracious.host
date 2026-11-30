import { after } from 'next/server';
import { differenceInCalendarDays, parseISO } from 'date-fns';

/**
 * Posts user activity to EmDy (the owner's activity hub), which forwards it to
 * the #emdy-gracious Slack channel. Server-only.
 * Env: EMDY_URL, EMDY_API_KEY. Without them nothing is sent.
 *
 * Privacy (see the "Who we share information with" section of /privacy): hosts
 * are account holders and may be named (name and email). Guests are third
 * parties: never send a guest's email, phone number, last name, or any message
 * or note contents. At most a guest's first name, or a count.
 */

type FieldValue = string | number | boolean | undefined | null;
export type ActivityField = {
  label: string;
  value: FieldValue;
  style?: 'text' | 'bold' | 'code';
};

export interface Activity {
  /** Machine name, e.g. "visit.requested". */
  event: string;
  /** Headline, e.g. "Guest requested a stay". */
  title: string;
  /** Slack shortcode like ":house:". */
  emoji?: string;
  level?: 'info' | 'success' | 'warning' | 'error';
  /** Falsy entries and empty values are dropped, so fields can be conditional. */
  fields?: (ActivityField | false | null | undefined)[];
  /** Overrides the deployment's environment, e.g. "sandbox" for Stripe test events. */
  env?: string;
}

function deploymentEnv(): string {
  return process.env.VERCEL_ENV === 'production' ? 'production' : 'development';
}

/** Builds the EmDy request body: defaults filled, empty fields dropped, values stringified. */
export function toPayload(a: Activity) {
  const fields = (a.fields ?? [])
    .filter(
      (f): f is ActivityField =>
        !!f && f.value !== undefined && f.value !== null && f.value !== ''
    )
    .slice(0, 10)
    .map((f) => ({ ...f, value: String(f.value) }));
  return {
    event: a.event,
    title: a.title,
    emoji: a.emoji,
    level: a.level ?? 'info',
    env: a.env ?? deploymentEnv(),
    fields,
  };
}

/** Sends one event now. Never throws and gives up after 3 seconds. */
export async function postActivity(a: Activity): Promise<void> {
  const url = process.env.EMDY_URL;
  const key = process.env.EMDY_API_KEY;
  if (!url || !key) return;
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/api/v1/events`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(toPayload(a)),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      console.error(
        `[activity] EmDy responded ${res.status}: ${(await res.text()).slice(0, 200)}`
      );
    }
  } catch (err) {
    console.error('[activity] EmDy unreachable', err);
  }
}

/**
 * Records an activity event without delaying the response: the post runs in
 * `after()` once the response is sent. Outside a request scope (scripts) it is
 * sent immediately in the background. Never throws.
 */
export function activity(a: Activity): void {
  if (!process.env.EMDY_URL || !process.env.EMDY_API_KEY) return;
  try {
    after(() => postActivity(a));
  } catch {
    void postActivity(a);
  }
}

/** "Jane Doe (jane@example.com)": hosts are account holders. */
export function hostField(
  user: { name?: string | null; email?: string | null } | null | undefined,
  label = 'Host'
): ActivityField {
  const name = user?.name?.trim();
  const email = user?.email?.trim();
  return {
    label,
    value: name && email ? `${name} (${email})` : name || email || undefined,
  };
}

/** A guest's first name only, never their full name or contact details. */
export function guestField(firstName: string | null | undefined): ActivityField {
  const first = firstName?.trim().split(/\s+/)[0];
  return { label: 'Guest', value: first || 'a guest' };
}

export function homeField(name: string | null | undefined): ActivityField {
  return { label: 'Home', value: name?.trim() || undefined, style: 'bold' };
}

/** "3 nights": the length of a stay without its dates. */
export function nightsField(checkIn?: string | null, checkOut?: string | null): ActivityField {
  if (!checkIn || !checkOut) return { label: 'Stay', value: undefined };
  const n = differenceInCalendarDays(parseISO(checkOut), parseISO(checkIn));
  return { label: 'Stay', value: n > 0 ? `${n} night${n === 1 ? '' : 's'}` : undefined };
}

/** Error text with any email addresses masked, trimmed for Slack. */
export function errorField(err: unknown): ActivityField {
  const text = err instanceof Error ? err.message : String(err);
  return {
    label: 'Error',
    value: text.replace(/[^\s@<>"']+@[^\s@<>"']+/g, '[address]').slice(0, 300),
    style: 'code',
  };
}
