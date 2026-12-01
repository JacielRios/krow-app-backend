import type { PushNotification } from '../ride-runtime/domain/push-notification.js';
import type { PilotDatabase } from './pilot.database.js';
import { reminderIsCurrent } from './pilot.reminders.js';

export interface PilotPushIntent {
  intent_id: string;
  ride_id: string;
  booking_id: string | null;
  recipient_id: string;
  kind: string;
  expires_at: Date;
  event_key: string;
}

export async function pilotPushEvent(
  db: PilotDatabase,
  intent: PilotPushIntent,
) {
  const {
    ride_id: rideId,
    booking_id: bookingId,
    recipient_id: actor,
    event_key: key,
  } = intent;
  const [record] = await db.query<{
    driver: boolean;
    ride_status: string;
    booking_status: string | null;
    upcoming: boolean;
    pickup_stop_id: string | null;
    dropoff_stop_id: string | null;
    priced: boolean;
    incoming_message: boolean;
  }>(
    `select d.user_id=$3 as driver,r.status as ride_status,
      b.status as booking_status,r.departure_time>now() as upcoming,b.pickup_stop_id,b.dropoff_stop_id,
      exists(select 1 from krow_pilot.booking_prices p where p.booking_id=b.booking_id) as priced,
      exists(select 1 from krow_pilot.messages m where m.booking_id=b.booking_id and m.message_id::text=$4
        and m.sender_id=case when d.user_id=$3 then b.user_id else d.user_id end and m.sender_id<>$3) as incoming_message
     from public.rides r join public.driver_profiles d using(driver_id)
     join public.users u on u.uuid=$3 and u.is_active is distinct from false and u.deleted_at is null
     left join public.bookings b on b.booking_id=$2 and b.ride_id=r.ride_id
     where r.ride_id=$1 and (d.user_id=$3 or b.user_id=$3)`,
    [rideId, bookingId, actor, key],
  );
  if (!record) return null;
  const content = (
    title: string,
    body: string,
    target: PushNotification['target'],
    collapseId?: string,
  ): PushNotification => ({
    intentId: intent.intent_id,
    recipientId: actor,
    source: 'pilot',
    kind: intent.kind,
    eventKey: key,
    expiresAt: intent.expires_at,
    title,
    body,
    collapseId,
    target,
  });
  const { driver, ride_status: rideStatus, booking_status: status } = record;
  if (intent.kind === 'reminder') {
    if (!(await reminderIsCurrent(db, intent))) return null;
    return content(
      'Tu viaje sale pronto',
      driver
        ? 'Revisa la hora de salida y las paradas de recogida de tu viaje.'
        : 'Revisa la hora de salida y llega a tu punto de recogida.',
      { screen: 'scheduled', rideId },
    );
  }
  if (!bookingId || !status) return null;
  if (intent.kind === 'chat' && record.incoming_message)
    return content(
      driver ? 'Nuevo mensaje del pasajero' : 'Nuevo mensaje del conductor',
      'Abre la conversación de esta reserva para leer el mensaje.',
      { screen: 'chat', rideId, bookingId },
    );
  if (
    intent.kind === 'proximity' &&
    rideStatus === 'in_progress' &&
    key === `proximity:${bookingId}:${status}`
  ) {
    const pickup = status === 'confirmed';
    const stopId = pickup ? record.pickup_stop_id : record.dropoff_stop_id;
    if (!stopId || (!pickup && status !== 'in_progress')) return null;
    return content(
      pickup ? 'Recogida cercana' : 'Descenso cercano',
      driver
        ? pickup
          ? 'Te acercas a una parada de recogida. Consulta la parada en el seguimiento.'
          : 'Te acercas a una parada de descenso. Consulta la parada en el seguimiento.'
        : pickup
          ? 'El conductor se acerca a tu parada. Prepárate para abordar.'
          : 'El vehículo se acerca a tu parada. Prepárate para bajar.',
      {
        screen: 'tracking',
        rideId,
        stopId,
        role: driver ? 'driver' : 'passenger',
      },
      driver ? undefined : `stop:${stopId}:${pickup ? 'pickup' : 'dropoff'}`,
    );
  }
  if (
    intent.kind !== 'booking' ||
    !record.priced ||
    key !== `${bookingId}:${status}`
  )
    return null;
  const target = { screen: 'booking', rideId, bookingId } as const;
  const scheduled = ['scheduled', 'full'].includes(rideStatus);
  switch (status) {
    case 'pending':
      return driver && scheduled && record.upcoming
        ? content(
            'Nueva solicitud de viaje',
            'Un pasajero pidió un asiento. Abre la solicitud para aceptarla o rechazarla.',
            target,
          )
        : null;
    case 'confirmed':
      return !driver && (scheduled || rideStatus === 'in_progress')
        ? content(
            'Reserva confirmada',
            'El conductor aceptó tu solicitud. Revisa el horario y tu punto de recogida.',
            target,
          )
        : null;
    case 'rejected':
      return !driver
        ? content(
            'Solicitud rechazada',
            'El conductor rechazó tu solicitud. Consulta el detalle de la reserva.',
            target,
          )
        : null;
    case 'cancelled':
      if (rideStatus === 'cancelled')
        return !driver
          ? content(
              'Viaje cancelado',
              'Se canceló el viaje de esta reserva. Revisa el estado de tu reserva.',
              target,
              `ride:${rideId}:cancelled`,
            )
          : null;
      return driver
        ? content(
            'Reserva cancelada',
            'Un pasajero canceló su reserva. Consulta qué solicitud se canceló.',
            target,
          )
        : null;
    case 'in_progress':
      return !driver
        ? content(
            'Abordaje registrado',
            'El conductor registró tu abordaje. Consulta el estado de tu reserva.',
            target,
          )
        : null;
    case 'completed':
      return !driver
        ? content(
            'Descenso registrado',
            'El conductor registró tu descenso. Consulta el estado de tu reserva.',
            target,
          )
        : null;
    case 'no_show':
      return !driver
        ? content(
            'Ausencia registrada',
            'El conductor marcó que no abordaste en la parada acordada. Revisa tu reserva.',
            target,
          )
        : null;
    case 'interrupted':
      return !driver
        ? content(
            'Viaje interrumpido',
            'El viaje terminó antes de lo previsto. Consulta el estado de tu reserva.',
            target,
            `ride:${rideId}:interrupted`,
          )
        : null;
    default:
      return null;
  }
}
