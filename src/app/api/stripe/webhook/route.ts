import { NextRequest, NextResponse } from 'next/server';
import type Stripe from 'stripe';
import { createAdminClient } from '@/lib/supabase/admin';
import { getStripe, getStripeWebhookSecret } from '@/lib/stripe';
import { activity, errorField, hostField, type Activity } from '@/lib/activity';

type BillingUser = { name: string | null; email: string; plan: string };

/** The account as it was before this event changed it, for spotting real transitions. */
async function getBillingUser(userId: string): Promise<BillingUser | null> {
  const admin = createAdminClient();
  const { data } = await admin
    .from('users')
    .select('name, email, plan')
    .eq('id', userId)
    .maybeSingle();
  return data ?? null;
}

function money(amount: number | null | undefined, currency: string | null | undefined) {
  if (amount == null || !currency) return undefined;
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: currency.toUpperCase(),
    }).format(amount / 100);
  } catch {
    return `${amount / 100} ${currency.toUpperCase()}`;
  }
}

function billingInterval(subscription: Stripe.Subscription) {
  const interval = subscription.items?.data?.[0]?.price?.recurring?.interval;
  return interval === 'year' ? 'annual' : interval === 'month' ? 'monthly' : interval;
}

function isCanceling(s: Pick<Stripe.Subscription, 'cancel_at_period_end' | 'cancel_at'>) {
  return Boolean(s.cancel_at_period_end || s.cancel_at);
}

/** Billing events in the activity feed. Test-mode events from production are tagged "sandbox". */
function billingActivity(
  event: Stripe.Event,
  user: BillingUser | null,
  a: Omit<Activity, 'env'>
) {
  activity({
    ...a,
    fields: [hostField(user), ...(a.fields ?? [])],
    env:
      !event.livemode && process.env.VERCEL_ENV === 'production'
        ? 'sandbox'
        : undefined,
  });
}

async function setUserPro(
  userId: string,
  subscriptionId: string | null,
  customerId?: string | null
) {
  const admin = createAdminClient();
  const update: {
    plan: 'pro' | 'free';
    stripe_subscription_id: string | null;
    stripe_customer_id?: string;
  } = {
    plan: 'pro',
    stripe_subscription_id: subscriptionId,
  };

  if (customerId) {
    update.stripe_customer_id = customerId;
  }

  await admin.from('users').update(update).eq('id', userId);
}

async function setUserFree(userId: string) {
  const admin = createAdminClient();
  await admin
    .from('users')
    .update({ plan: 'free', stripe_subscription_id: null })
    .eq('id', userId);
}

async function resolveUserId(
  metadata: Stripe.Metadata | null | undefined,
  customerId?: string | null
): Promise<string | null> {
  if (metadata?.userId) {
    return metadata.userId;
  }

  if (!customerId) {
    return null;
  }

  const admin = createAdminClient();
  const { data } = await admin
    .from('users')
    .select('id')
    .eq('stripe_customer_id', customerId)
    .maybeSingle();

  return data?.id ?? null;
}

export async function POST(request: NextRequest) {
  const stripe = getStripe();
  const body = await request.text();
  const signature = request.headers.get('stripe-signature');

  if (!signature) {
    return NextResponse.json({ error: 'Missing signature' }, { status: 400 });
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      body,
      signature,
      getStripeWebhookSecret()
    );
  } catch (err) {
    console.error('Stripe webhook signature verification failed:', err);
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.mode !== 'subscription') break;

        const userId = await resolveUserId(
          session.metadata,
          typeof session.customer === 'string' ? session.customer : session.customer?.id
        );
        if (!userId) break;

        const subscriptionId =
          typeof session.subscription === 'string'
            ? session.subscription
            : session.subscription?.id ?? null;

        const before = await getBillingUser(userId);
        await setUserPro(
          userId,
          subscriptionId,
          typeof session.customer === 'string' ? session.customer : session.customer?.id
        );
        if (before?.plan !== 'pro') {
          billingActivity(event, before, {
            event: 'billing.subscribed',
            title: 'New Pro subscriber',
            emoji: ':moneybag:',
            level: 'success',
            fields: [
              { label: 'Amount', value: money(session.amount_total, session.currency), style: 'bold' },
            ],
          });
        }
        break;
      }

      case 'customer.subscription.updated': {
        const subscription = event.data.object as Stripe.Subscription;
        const userId = await resolveUserId(
          subscription.metadata,
          typeof subscription.customer === 'string'
            ? subscription.customer
            : subscription.customer?.id
        );
        if (!userId) break;

        const before = await getBillingUser(userId);
        const plan = { label: 'Plan', value: billingInterval(subscription) };

        if (
          subscription.status === 'active' ||
          subscription.status === 'trialing'
        ) {
          await setUserPro(
            userId,
            subscription.id,
            typeof subscription.customer === 'string'
              ? subscription.customer
              : subscription.customer?.id
          );
          if (before && before.plan !== 'pro') {
            billingActivity(event, before, {
              event: 'billing.subscribed',
              title: 'New Pro subscriber',
              emoji: ':moneybag:',
              level: 'success',
              fields: [plan],
            });
          }

          // Stripe repeats and reorders events, so compare against the
          // previous values this event carries rather than trusting its type.
          const previous = (event.data.previous_attributes ??
            {}) as Partial<Stripe.Subscription>;
          if ('cancel_at_period_end' in previous || 'cancel_at' in previous) {
            const was = isCanceling({ ...subscription, ...previous });
            const now = isCanceling(subscription);
            if (now && !was) {
              billingActivity(event, before, {
                event: 'billing.canceling',
                title: 'Subscriber canceled (Pro ends at period end)',
                emoji: ':broken_heart:',
                level: 'warning',
                fields: [plan],
              });
            } else if (!now && was) {
              billingActivity(event, before, {
                event: 'billing.resumed',
                title: 'Subscriber undid their cancellation',
                emoji: ':relieved:',
                level: 'success',
                fields: [plan],
              });
            }
          }
        } else if (
          subscription.status === 'canceled' ||
          subscription.status === 'unpaid' ||
          subscription.status === 'incomplete_expired'
        ) {
          await setUserFree(userId);
          if (before?.plan === 'pro') {
            billingActivity(event, before, {
              event: 'billing.ended',
              title: 'Pro subscription ended',
              emoji: ':wave:',
              level: 'warning',
              fields: [plan, { label: 'Status', value: subscription.status }],
            });
          }
        }
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object as Stripe.Subscription;
        const userId = await resolveUserId(
          subscription.metadata,
          typeof subscription.customer === 'string'
            ? subscription.customer
            : subscription.customer?.id
        );
        if (!userId) break;

        const before = await getBillingUser(userId);
        await setUserFree(userId);
        if (before?.plan === 'pro') {
          billingActivity(event, before, {
            event: 'billing.ended',
            title: 'Pro subscription ended',
            emoji: ':wave:',
            level: 'warning',
            fields: [{ label: 'Plan', value: billingInterval(subscription) }],
          });
        }
        break;
      }

      // Notification only: plan changes follow the subscription events above.
      // Enable invoice.paid and invoice.payment_failed on the Stripe webhook.
      case 'invoice.paid': {
        const invoice = event.data.object as Stripe.Invoice;
        if (!invoice.amount_paid) break;
        const userId = await resolveUserId(
          null,
          typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id
        );
        billingActivity(event, userId ? await getBillingUser(userId) : null, {
          event: 'billing.paid',
          title:
            invoice.billing_reason === 'subscription_cycle'
              ? 'Pro renewal paid'
              : 'Payment received',
          emoji: ':dollar:',
          level: 'success',
          fields: [
            { label: 'Amount', value: money(invoice.amount_paid, invoice.currency), style: 'bold' },
          ],
        });
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice;
        const userId = await resolveUserId(
          null,
          typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id
        );
        billingActivity(event, userId ? await getBillingUser(userId) : null, {
          event: 'billing.payment_failed',
          title: invoice.next_payment_attempt
            ? 'Payment failed, Stripe will retry'
            : 'Payment failed',
          emoji: ':credit_card:',
          level: 'warning',
          fields: [
            { label: 'Amount', value: money(invoice.amount_due, invoice.currency), style: 'bold' },
            { label: 'Attempt', value: invoice.attempt_count },
          ],
        });
        break;
      }

      default:
        break;
    }
  } catch (err) {
    console.error('Stripe webhook handler error:', err);
    activity({
      event: 'billing.webhook_failed',
      title: 'Stripe webhook failed (Stripe will retry)',
      level: 'error',
      fields: [{ label: 'Event', value: event.type, style: 'code' }, errorField(err)],
    });
    return NextResponse.json({ error: 'Webhook handler failed' }, { status: 500 });
  }

  return NextResponse.json({ received: true });
}
