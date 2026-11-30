import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { visitRequestSchema } from '@/lib/validations';
import {
  getInvitationByToken,
  guestMatchesInvitation,
  isInvitationActive,
} from '@/lib/invitations';
import {
  checkRoomConflicts,
  validateVisitAgainstInvitation,
} from '@/lib/visits';
import { invitationRequiresApproval } from '@/lib/invitation-visit';
import {
  notifyVisitApproved,
  notifyRequestReceived,
  notifyVisitConfirmed,
  notifyVisitRequested,
} from '@/lib/email/notifications';
import { upsertUserProfile } from '@/lib/auth';
import {
  activity,
  errorField,
  guestField,
  homeField,
  nightsField,
} from '@/lib/activity';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const parsed = visitRequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const data = parsed.data;
    const invitation = await getInvitationByToken(data.invitation_token);
    if (!invitation || !isInvitationActive(invitation)) {
      return NextResponse.json({ error: 'Invalid or expired invitation' }, { status: 400 });
    }

    const validation = validateVisitAgainstInvitation(
      invitation,
      data.check_in,
      data.check_out,
      data.room_ids,
      data.party_size
    );
    if (!validation.valid) {
      return NextResponse.json({ error: validation.error }, { status: 400 });
    }

    const conflicts = await checkRoomConflicts(
      data.room_ids,
      data.check_in,
      data.check_out
    );
    if (conflicts.hasConflict) {
      return NextResponse.json(
        { error: 'Selected dates conflict with an existing visit or block' },
        { status: 400 }
      );
    }

    const supabase = await createClient();
    const {
      data: { user: authUser },
    } = await supabase.auth.getUser();

    if (!authUser) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    if (!guestMatchesInvitation(authUser, invitation)) {
      return NextResponse.json(
        { error: 'This invitation was sent to a different email address' },
        { status: 403 }
      );
    }

    // Ensure the guest's profile row exists. This no longer touches any role —
    // creating a visit must never affect the user's host capability.
    await upsertUserProfile(authUser.id, authUser.email!, {
      firstName: data.guest_first_name,
      lastName: data.guest_last_name,
    });

    if (data.guest_first_name) {
      await createAdminClient()
        .from('users')
        .update({
          first_name: data.guest_first_name,
          last_name: data.guest_last_name ?? null,
        })
        .eq('id', authUser.id);
    }

    const admin = createAdminClient();
    const needsApproval = invitationRequiresApproval(invitation);
    const initialStatus = needsApproval ? 'requested' : 'approved';

    const { data: visit, error: visitError } = await admin
      .from('visits')
      .insert({
        invitation_id: invitation.id,
        property_id: invitation.property_id,
        guest_user_id: authUser.id,
        status: initialStatus,
        party_size: data.party_size,
        notes: data.notes ?? null,
        notify_guest: true,
      })
      .select()
      .single();

    if (visitError || !visit) {
      return NextResponse.json({ error: visitError?.message }, { status: 500 });
    }

    await admin.from('visit_dates').insert({
      visit_id: visit.id,
      check_in: data.check_in,
      check_out: data.check_out,
    });

    await admin.from('visit_rooms').insert(
      data.room_ids.map((room_id) => ({
        visit_id: visit.id,
        room_id,
      }))
    );

    await admin
      .from('invitations')
      .update({ status: 'accepted' })
      .eq('id', invitation.id)
      .eq('status', 'pending');

    if (needsApproval) {
      notifyVisitRequested(visit.id).catch(console.error);
      notifyRequestReceived(visit.id).catch(console.error);
    } else {
      notifyVisitApproved(visit.id).catch(console.error);
      notifyVisitConfirmed(visit.id).catch(console.error);
    }

    activity({
      event: needsApproval ? 'visit.requested' : 'visit.booked',
      title: needsApproval
        ? 'Guest requested a stay'
        : 'Guest booked a stay (no approval needed)',
      emoji: needsApproval ? ':raising_hand:' : ':house_with_garden:',
      level: 'success',
      fields: [
        homeField(invitation.property?.name),
        guestField(
          data.guest_first_name ??
            invitation.guest_first_name ??
            (authUser.user_metadata?.first_name as string | undefined)
        ),
        nightsField(data.check_in, data.check_out),
        { label: 'Party', value: data.party_size },
      ],
    });

    return NextResponse.json({ visit, status: initialStatus });
  } catch (err) {
    console.error(err);
    activity({
      event: 'visit.request_failed',
      title: 'A guest\'s stay request failed',
      level: 'error',
      fields: [errorField(err)],
    });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
