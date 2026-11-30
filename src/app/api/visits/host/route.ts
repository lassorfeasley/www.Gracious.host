import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { getCurrentUser, canManageProperty } from '@/lib/auth';
import { hostVisitSchema } from '@/lib/validations';
import { checkRoomConflicts } from '@/lib/visits';
import { notifyVisitApproved } from '@/lib/email/notifications';
import type { Room } from '@/types/database';
import {
  activity,
  errorField,
  guestField,
  homeField,
  hostField,
  nightsField,
} from '@/lib/activity';

export async function POST(request: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const parsed = hostVisitSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const data = parsed.data;
    const canManage = await canManageProperty(data.property_id, user.id);
    if (!canManage) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (new Date(data.check_out) <= new Date(data.check_in)) {
      return NextResponse.json(
        { error: 'Check-out must be after check-in' },
        { status: 400 }
      );
    }

    const admin = createAdminClient();

    const { data: rooms, error: roomsError } = await admin
      .from('rooms')
      .select('*')
      .eq('property_id', data.property_id)
      .in('id', data.room_ids);

    if (roomsError) {
      return NextResponse.json({ error: roomsError.message }, { status: 500 });
    }

    if (!rooms || rooms.length !== data.room_ids.length) {
      return NextResponse.json(
        { error: 'One or more selected rooms are invalid for this property' },
        { status: 400 }
      );
    }

    const maxOcc = (rooms as Room[]).reduce((sum, r) => sum + r.max_occupancy, 0);
    if (data.party_size > maxOcc) {
      return NextResponse.json(
        {
          error: `Party size exceeds maximum occupancy (${maxOcc}) for selected rooms`,
        },
        { status: 400 }
      );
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

    const guestEmail = data.guest_email?.trim().toLowerCase() || null;
    let guestUserId: string | null = null;

    if (guestEmail) {
      const { data: existingUser } = await admin
        .from('users')
        .select('id')
        .eq('email', guestEmail)
        .maybeSingle();
      guestUserId = existingUser?.id ?? null;
    }

    const { data: visit, error: visitError } = await admin
      .from('visits')
      .insert({
        property_id: data.property_id,
        invitation_id: null,
        guest_user_id: guestUserId,
        guest_first_name: data.guest_first_name,
        guest_last_name: data.guest_last_name ?? null,
        guest_email: guestEmail,
        guest_phone: data.guest_phone?.trim() || null,
        notify_guest: data.notify_guest,
        created_by: user.id,
        status: 'approved',
        party_size: data.party_size,
        notes: data.notes ?? null,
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

    if (data.notify_guest && guestEmail) {
      notifyVisitApproved(visit.id).catch(console.error);
    }

    const { data: home } = await admin
      .from('properties')
      .select('name')
      .eq('id', data.property_id)
      .maybeSingle();
    activity({
      event: 'visit.added_by_host',
      title: 'Host added a stay',
      emoji: ':house_with_garden:',
      level: 'success',
      fields: [
        hostField(user),
        homeField(home?.name),
        guestField(data.guest_first_name),
        nightsField(data.check_in, data.check_out),
        { label: 'Party', value: data.party_size },
        { label: 'Guest emailed', value: data.notify_guest && guestEmail ? 'yes' : 'no' },
      ],
    });

    return NextResponse.json({ visit });
  } catch (err) {
    console.error(err);
    activity({
      event: 'visit.add_failed',
      title: 'Adding a stay failed',
      level: 'error',
      fields: [errorField(err)],
    });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
