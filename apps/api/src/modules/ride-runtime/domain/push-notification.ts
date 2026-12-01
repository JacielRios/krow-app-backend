export type PushTarget =
  | { screen: 'booking' | 'chat'; bookingId: string; rideId: string }
  | { screen: 'scheduled' | 'runtime'; rideId: string; stopId?: string }
  | {
      screen: 'tracking';
      rideId: string;
      stopId: string;
      role: 'driver' | 'passenger';
    }
  | { screen: 'incident'; rideId: string; incidentId: string };

export interface PushNotification {
  intentId: string;
  recipientId: string;
  source: 'pilot' | 'runtime';
  kind: string;
  eventKey: string;
  expiresAt: Date;
  title: string;
  body: string;
  collapseId?: string;
  target: PushTarget;
}

export type PushResolution =
  | { target: PushTarget }
  | { message: string; fallback: 'bookings' | 'home' };
