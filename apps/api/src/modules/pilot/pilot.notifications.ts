import {
  Injectable,
  ServiceUnavailableException,
  ForbiddenException,
  NotFoundException,
  Logger,
  type OnModuleInit,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from 'node:crypto';
import { PilotDatabase } from './pilot.database.js';
import { enqueueRideReminders } from './pilot.reminders.js';
import { pilotPushEvent, type PilotPushIntent } from './pilot.push-events.js';
import type { PushResolution } from '../ride-runtime/domain/push-notification.js';
import {
  NotificationProviders,
  DeliveryError,
} from '../ride-runtime/infrastructure/notification-providers.js';
interface Intent extends PilotPushIntent {
  attempts: number;
  delivered_device_ids: string[];
}
@Injectable()
export class PilotNotifications implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private lastMaintenance = 0;
  private readonly logger = new Logger(PilotNotifications.name);
  constructor(
    private readonly db: PilotDatabase,
    private readonly config: ConfigService,
    private readonly provider: NotificationProviders,
  ) {}
  get enabled() {
    return (
      this.db.enabled &&
      this.config.get<string>('PILOT_PUSH_ENABLED') === 'true'
    );
  }
  private key() {
    return Buffer.from(
      this.config.getOrThrow<string>('PILOT_PUSH_ENCRYPTION_KEY'),
      'base64',
    );
  }
  // Tokens never appear in database plaintext, errors, or logs.
  private seal(token: string) {
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    const value = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), value]
      .map((x) => x.toString('base64'))
      .join('.');
  }
  private open(value: string) {
    const [iv, tag, data] = value
      .split('.')
      .map((x) => Buffer.from(x, 'base64'));
    const cipher = createDecipheriv('aes-256-gcm', this.key(), iv);
    cipher.setAuthTag(tag);
    return Buffer.concat([cipher.update(data), cipher.final()]).toString(
      'utf8',
    );
  }
  async register(
    actorId: string,
    deviceId: string,
    token: string,
    platform: 'android' | 'ios' = 'android',
  ) {
    if (!this.enabled)
      throw new ServiceUnavailableException('Notificaciones no habilitadas');
    if (platform === 'ios' && !this.provider.apnsEnabled)
      throw new ServiceUnavailableException(
        'Los avisos para iOS no están configurados',
      );
    const fingerprint = createHmac('sha256', this.key())
      .update(token)
      .digest('hex');
    await this.db.transaction(async (client) => {
      // Closure locks this same user before removing devices. A late opt-in
      // cannot recreate a registration after the account has been closed.
      const profile = await client.query<{
        is_active: boolean | null;
        deleted_at: Date | null;
      }>(
        'select is_active,deleted_at from public.users where uuid=$1 for share',
        [actorId],
      );
      if (
        !profile.rows[0] ||
        profile.rows[0].is_active === false ||
        profile.rows[0].deleted_at
      )
        throw new ForbiddenException('Esta cuenta está desactivada');
      // A platform token belongs to one installation, even after an account change.
      await client.query(
        'select pg_advisory_xact_lock(hashtextextended($1,0))',
        [fingerprint],
      );
      await client.query(
        'delete from krow_pilot.devices where platform=$1 and token_fingerprint=$2 and device_id<>$3',
        [platform, fingerprint, deviceId],
      );
      const result = await client.query<{ device_id: string }>(
        `insert into krow_pilot.devices(device_id,actor_id,token_encrypted,platform,token_fingerprint) values($1,$2,$3,$4,$5)
        on conflict(device_id) do update set token_encrypted=$3,platform=$4,token_fingerprint=$5,updated_at=now()
        where devices.actor_id=excluded.actor_id returning device_id`,
        [deviceId, actorId, this.seal(token), platform, fingerprint],
      );
      if (!result.rows.length)
        throw new ForbiddenException(
          'El dispositivo no pertenece a esta cuenta',
        );
    });
    return { success: true };
  }
  async unregister(actorId: string, deviceId: string) {
    await this.db.query(
      'delete from krow_pilot.devices where device_id=$1 and actor_id=$2',
      [deviceId, actorId],
    );
    return { success: true };
  }
  async resolve(actorId: string, intentId: string): Promise<PushResolution> {
    const [intent] = await this.db.query<PilotPushIntent>(
      'select * from krow_pilot.outbox where intent_id=$1 and recipient_id=$2',
      [intentId, actorId],
    );
    if (!intent) throw new NotFoundException('Aviso no disponible');
    if (intent.expires_at.getTime() > Date.now()) {
      const event = await pilotPushEvent(this.db, intent);
      if (event) return { target: event.target };
    }
    const messages: Record<string, string> = {
      booking:
        'La solicitud ya cambió de estado, fue atendida o dejó de estar disponible.',
      chat: 'El mensaje o la conversación ya no están disponibles desde este aviso.',
      reminder: 'El recordatorio venció o el viaje cambió de horario.',
      proximity:
        'La parada ya fue atendida o el seguimiento dejó de estar disponible.',
    };
    return {
      message: messages[intent.kind] ?? 'Este aviso ya no está disponible.',
      fallback: intent.kind === 'booking' ? 'bookings' : 'home',
    };
  }
  onModuleInit() {
    if (this.db.enabled) this.schedule();
  }
  private schedule() {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.dispatch()
        .catch(() => this.logger.error('pilot_push_dispatch_failed'))
        .finally(() => this.schedule());
    }, 1000);
  }
  async dispatch() {
    if (Date.now() - this.lastMaintenance >= 60000) {
      await this.db.query(
        "update krow_pilot.outbox set status='expired',lease_until=null where status='pending' and expires_at<=now() and (lease_until is null or lease_until<now())",
      );
      if (this.enabled) await enqueueRideReminders(this.db);
      this.lastMaintenance = Date.now();
    }
    if (!this.enabled) return;
    const intents = await this.db
      .query<Intent>(`with due as(select intent_id from krow_pilot.outbox where status='pending' and next_at<=now() and (lease_until is null or lease_until<now()) order by next_at for update skip locked limit 20)
      update krow_pilot.outbox o set lease_until=now()+interval '2 minutes',attempts=attempts+1 from due where o.intent_id=due.intent_id returning o.*`);
    await Promise.all(intents.map((intent) => this.deliver(intent)));
  }
  private async deliver(intent: Intent) {
    if (intent.expires_at.getTime() <= Date.now()) {
      await this.done(intent, 'expired');
      return;
    }
    try {
      const event = await pilotPushEvent(this.db, intent);
      if (!event) {
        await this.done(intent, 'expired');
        return;
      }
      const devices = await this.db.query<{
        device_id: string;
        token_encrypted: string;
        platform: 'android' | 'ios';
      }>(
        `select d.device_id,d.token_encrypted,d.platform from krow_pilot.devices d join public.users u on u.uuid=d.actor_id
          where d.actor_id=$1 and u.is_active is distinct from false and u.deleted_at is null
          and not (d.device_id=any($2::uuid[]))`,
        [intent.recipient_id, intent.delivered_device_ids],
      );
      let accepted = intent.delivered_device_ids.length > 0;
      let retry = !devices.length && !accepted;
      for (const device of devices) {
        try {
          await this.provider.push(
            device.platform,
            this.open(device.token_encrypted),
            event,
          );
          await this.db.query(
            'update krow_pilot.outbox set delivered_device_ids=array_append(delivered_device_ids,$2) where intent_id=$1 and attempts=$3',
            [intent.intent_id, device.device_id, intent.attempts],
          );
          accepted = true;
        } catch (error) {
          if (error instanceof DeliveryError && error.permanent) {
            const deleted = await this.db.query(
              'delete from krow_pilot.devices where device_id=$1 and actor_id=$2 and token_encrypted=$3 returning device_id',
              [device.device_id, intent.recipient_id, device.token_encrypted],
            );
            // A renewed registration can still accept this intent.
            if (!deleted.length) retry = true;
          } else retry = true;
        }
      }
      if (retry) throw new Error('device_unavailable');
      await this.done(intent, accepted ? 'accepted' : 'failed');
    } catch {
      if (intent.attempts >= 8) await this.done(intent, 'failed');
      else
        await this.db.query(
          "update krow_pilot.outbox set lease_until=null,next_at=now()+($2::integer*interval '1 second') where intent_id=$1 and attempts=$3",
          [
            intent.intent_id,
            Math.min(120, 2 ** intent.attempts),
            intent.attempts,
          ],
        );
    }
  }
  private async done(intent: Intent, status: string) {
    await this.db.query(
      'update krow_pilot.outbox set status=$2,lease_until=null where intent_id=$1 and attempts=$3',
      [intent.intent_id, status, intent.attempts],
    );
  }
  onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
