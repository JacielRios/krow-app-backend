import type { PushNotification } from '../domain/push-notification.js';
import type { RuntimeDatabase } from '../infrastructure/runtime-database.js';

export interface RuntimePushIntent {
  intent_id: string;
  ride_id: string;
  recipient_id: string;
  kind: string;
  event_key: string;
  expires_at: Date;
}

export async function runtimePushEvent(
  db: RuntimeDatabase,
  intent: RuntimePushIntent,
) {
  const rideId = intent.ride_id;
  const [record] = await db.query<{
    state: string;
    event_type: string | null;
    latest_route: boolean;
    participant: boolean;
    stop_id: string | null;
    incident_id: string | null;
    incident_state: string | null;
  }>(
    `select r.state, e.type as event_type, v.stop_id, i.incident_id,i.state as incident_state,
      e.version=(select max(newer.version) from krow_runtime.outbox_events newer
        where newer.ride_id=r.ride_id and newer.type='route.changed') as latest_route,
      exists(select 1 from public.bookings b where b.ride_id=r.ride_id and b.user_id=$2
        and case when $4='proximity' then
          (split_part($3,':',3)='pickup' and b.status='confirmed' and b.pickup_stop_id=v.stop_id)
          or (split_part($3,':',3)='dropoff' and b.status='in_progress' and b.dropoff_stop_id=v.stop_id)
        when $4='cancelled' then b.status=r.state
        else b.status in ('confirmed','in_progress') end) as participant
    from krow_runtime.rides r
    join public.users u on u.uuid=$2 and u.is_active is distinct from false and u.deleted_at is null
    left join krow_runtime.outbox_events e on e.ride_id=r.ride_id and e.event_id::text=$3 and $2=any(e.recipient_ids)
    left join krow_runtime.stop_visits v on v.ride_id=r.ride_id and v.stop_id::text=split_part($3,':',2)
      and v.state in ('pending','approaching')
    left join krow_runtime.safety_incidents i on i.ride_id=r.ride_id and i.incident_id::text=$3 and i.reporter_id=$2
    where r.ride_id=$1`,
    [rideId, intent.recipient_id, intent.event_key, intent.kind],
  );
  if (!record) return null;
  const content = (
    title: string,
    body: string,
    target: PushNotification['target'],
    collapseId?: string,
  ): PushNotification => ({
    intentId: intent.intent_id,
    recipientId: intent.recipient_id,
    source: 'runtime',
    kind: intent.kind,
    eventKey: intent.event_key,
    expiresAt: intent.expires_at,
    title,
    body,
    collapseId,
    target,
  });
  const target = { screen: 'runtime', rideId } as const;
  switch (intent.kind) {
    case 'proximity': {
      if (
        record.state !== 'in_progress' ||
        !record.participant ||
        !record.stop_id
      )
        return null;
      const pickup = intent.event_key.endsWith(':pickup');
      return content(
        pickup ? 'Recogida cercana' : 'Descenso cercano',
        pickup
          ? 'El conductor se acerca a tu parada. Prepárate para abordar.'
          : 'El vehículo se acerca a tu parada. Prepárate para bajar.',
        { ...target, stopId: record.stop_id },
        `stop:${record.stop_id}:${pickup ? 'pickup' : 'dropoff'}`,
      );
    }
    case 'route_changed':
      return record.event_type === 'route.changed' &&
        record.latest_route &&
        record.participant &&
        ['scheduled', 'in_progress'].includes(record.state)
        ? content(
            'Cambió la ruta de tu viaje',
            'Consulta el recorrido actualizado y la ubicación de tu parada.',
            target,
          )
        : null;
    case 'cancelled':
      if (!record.participant) return null;
      if (record.event_type === 'ride.cancel' && record.state === 'cancelled')
        return content(
          'Viaje cancelado',
          'Se canceló tu viaje. Abre el resumen para consultar su estado.',
          target,
          `ride:${rideId}:cancelled`,
        );
      if (
        record.event_type === 'ride.interrupt' &&
        record.state === 'interrupted'
      )
        return content(
          'Viaje interrumpido',
          'Tu viaje terminó antes de lo previsto. Consulta el resumen del viaje.',
          target,
          `ride:${rideId}:interrupted`,
        );
      return null;
    case 'safety':
      return record.incident_id && record.incident_state !== 'resolved'
        ? content(
            'Reporte de seguridad recibido',
            'KROW recibió el reporte que enviaste. Consulta el estado de atención.',
            {
              screen: 'incident',
              rideId,
              incidentId: record.incident_id,
            },
          )
        : null;
    default:
      return null;
  }
}
