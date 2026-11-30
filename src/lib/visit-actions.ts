import { createAdminClient } from '@/lib/supabase/admin';
import { canManageProperty } from '@/lib/auth';
import { getVisitWithDetails } from '@/lib/visits';
import {
  notifyVisitApproved,
  notifyVisitDeclined,
  notifyVisitCancelled,
} from '@/lib/email/notifications';
import { activity, guestField, homeField, nightsField } from '@/lib/activity';
import type { VisitWithDetails } from '@/types/database';

/** What the activity feed shows about a visit: home, guest first name, length. */
function visitFields(visit: VisitWithDetails) {
  return [
    homeField(visit.property?.name),
    guestField(visit.guest_first_name ?? visit.guest?.name),
    nightsField(visit.dates?.check_in, visit.dates?.check_out),
  ];
}

/**
 * Single source of truth for the approve / decline / cancel transitions on a
 * visit. Both callers — the `PATCH /api/visits/[id]` API route and the
 * one-click email links handled in the requests page — go through here so the
 * authorization, idempotency, and notification behavior can't drift apart
 * between the two entry points.
 *
 * Every transition is guarded by a conditional status update (e.g. only move a
 * visit out of `requested` if it is *still* `requested`). That guard is what
 * makes a double approve — two browser tabs, an email link plus a dashboard
 * click, a refresh of an already-handled request — a no-op instead of a
 * duplicate guest email.
 */

export type VisitActionFailureReason =
  | 'not_found'
  | 'forbidden'
  | 'not_pending';

export type VisitActionResult =
  | { ok: true; status: 'approved' | 'declined' | 'cancelled' }
  | { ok: false; reason: VisitActionFailureReason };

interface ActionOptions {
  /**
   * When set, the action only applies if the visit belongs to this property.
   * Used by the requests page so a tampered visit id from an email link can't
   * touch a visit on a property the host doesn't manage.
   */
  propertyId?: string;
}

export async function approveVisit(
  visitId: string,
  actorUserId: string,
  options: ActionOptions = {}
): Promise<VisitActionResult> {
  const visit = await getVisitWithDetails(visitId);
  if (!visit || (options.propertyId && visit.property_id !== options.propertyId)) {
    return { ok: false, reason: 'not_found' };
  }
  if (!(await canManageProperty(visit.property_id, actorUserId))) {
    return { ok: false, reason: 'forbidden' };
  }
  if (visit.status !== 'requested') {
    return { ok: false, reason: 'not_pending' };
  }

  const admin = createAdminClient();
  const { data: updated } = await admin
    .from('visits')
    .update({ status: 'approved' })
    .eq('id', visitId)
    .eq('status', 'requested')
    .select('id')
    .maybeSingle();

  // Lost the race: another approve/decline already moved this visit. Don't
  // re-send the confirmation.
  if (!updated) return { ok: false, reason: 'not_pending' };

  notifyVisitApproved(visitId).catch(console.error);
  activity({
    event: 'visit.approved',
    title: 'Host approved a stay request',
    emoji: ':white_check_mark:',
    level: 'success',
    fields: visitFields(visit),
  });
  return { ok: true, status: 'approved' };
}

export async function declineVisit(
  visitId: string,
  actorUserId: string,
  options: ActionOptions & { declineMessage?: string } = {}
): Promise<VisitActionResult> {
  const visit = await getVisitWithDetails(visitId);
  if (!visit || (options.propertyId && visit.property_id !== options.propertyId)) {
    return { ok: false, reason: 'not_found' };
  }
  if (!(await canManageProperty(visit.property_id, actorUserId))) {
    return { ok: false, reason: 'forbidden' };
  }
  if (visit.status !== 'requested') {
    return { ok: false, reason: 'not_pending' };
  }

  const admin = createAdminClient();
  const { data: updated } = await admin
    .from('visits')
    .update({
      status: 'declined',
      decline_message: options.declineMessage ?? null,
    })
    .eq('id', visitId)
    .eq('status', 'requested')
    .select('id')
    .maybeSingle();

  if (!updated) return { ok: false, reason: 'not_pending' };

  notifyVisitDeclined(visitId, options.declineMessage).catch(console.error);
  activity({
    event: 'visit.declined',
    title: 'Host declined a stay request',
    emoji: ':no_entry_sign:',
    fields: visitFields(visit),
  });
  return { ok: true, status: 'declined' };
}

export async function cancelVisit(
  visitId: string,
  actorUserId: string,
  options: ActionOptions = {}
): Promise<VisitActionResult> {
  const visit = await getVisitWithDetails(visitId);
  if (!visit || (options.propertyId && visit.property_id !== options.propertyId)) {
    return { ok: false, reason: 'not_found' };
  }

  const isOwner = await canManageProperty(visit.property_id, actorUserId);
  const isGuest = visit.guest_user_id === actorUserId;
  if (!isOwner && !isGuest) {
    return { ok: false, reason: 'forbidden' };
  }

  // Only an active visit can be cancelled; re-cancelling a settled visit is a
  // no-op so the other party isn't emailed twice.
  if (visit.status !== 'requested' && visit.status !== 'approved') {
    return { ok: false, reason: 'not_pending' };
  }

  const admin = createAdminClient();
  const { data: updated } = await admin
    .from('visits')
    .update({ status: 'cancelled' })
    .eq('id', visitId)
    .in('status', ['requested', 'approved'])
    .select('id')
    .maybeSingle();

  if (!updated) return { ok: false, reason: 'not_pending' };

  notifyVisitCancelled(visitId, isGuest ? 'guest' : 'owner').catch(
    console.error
  );
  activity({
    event: 'visit.cancelled',
    title: isGuest ? 'Guest cancelled a stay' : 'Host cancelled a stay',
    emoji: ':wastebasket:',
    level: 'warning',
    fields: [
      ...visitFields(visit),
      { label: 'Was', value: visit.status === 'requested' ? 'a request' : 'approved' },
    ],
  });
  return { ok: true, status: 'cancelled' };
}
