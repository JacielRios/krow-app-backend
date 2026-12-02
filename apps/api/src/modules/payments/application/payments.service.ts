import {
  BadGatewayException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { PoolClient } from 'pg';
import type { AuthenticatedUser } from '../../auth/domain/authenticated-user.js';
import { PilotDatabase } from '../../pilot/pilot.database.js';
import {
  centsToAmount,
  shouldApplyOrderUpdate,
} from '../domain/order-status.js';
import { verifyWebhookSignature } from '../domain/webhook-signature.js';
import {
  MercadoPagoGateway,
  MercadoPagoRequestError,
  type OrderSnapshot,
} from '../infrastructure/mercadopago.gateway.js';

export interface CardPaymentInput {
  idempotencyKey: string;
  token: string;
  paymentMethodId: string;
  paymentTypeId: 'credit_card' | 'debit_card' | 'prepaid_card';
  issuerId?: string;
  installments: number;
  payerEmail: string;
}

export interface WebhookInput {
  signature?: string;
  requestId?: string;
  queryDataId?: string;
  queryType?: string;
  body: {
    id?: string | number;
    type?: string;
    action?: string;
    data?: { id?: string };
  };
}

type PaymentRow = {
  payment_id: string;
  booking_id: string;
  payer_id: string;
  amount_cents: number;
  mp_order_id: string | null;
  mp_transaction_id: string | null;
  payment_method_id: string | null;
  status: string;
  status_detail: string | null;
  order_version: number | null;
  last_source: string;
  created_at: string;
  updated_at: string;
};

const PAYABLE_BOOKING_STATUSES = ['pending', 'confirmed'];
const EXTERNAL_PREFIX = 'krow_';

export function publicPayment(row: PaymentRow) {
  return {
    paymentId: row.payment_id,
    bookingId: row.booking_id,
    amount: centsToAmount(row.amount_cents),
    currency: 'MXN',
    orderId: row.mp_order_id,
    transactionId: row.mp_transaction_id,
    paymentMethodId: row.payment_method_id,
    status: row.status,
    statusDetail: row.status_detail,
    source: row.last_source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger('MercadoPago');
  constructor(
    private readonly db: PilotDatabase,
    private readonly gateway: MercadoPagoGateway,
    private readonly config: ConfigService,
  ) {}

  get enabled() {
    return (
      this.db.enabled && this.config.get<string>('PAYMENTS_ENABLED') === 'true'
    );
  }

  private assertEnabled() {
    if (!this.enabled)
      throw new ServiceUnavailableException(
        'Los pagos con tarjeta no están habilitados',
      );
  }

  /** Datos que la página de pago necesita: monto autoritativo y pagos previos. */
  async checkout(user: AuthenticatedUser, bookingId: string) {
    this.assertEnabled();
    const booking = await this.ownBooking(user, bookingId);
    const payments = await this.db.query<PaymentRow>(
      `select * from krow_pilot.card_payments where booking_id=$1 and payer_id=$2 order by created_at desc limit 10`,
      [bookingId, user.id],
    );
    return {
      bookingId,
      bookingStatus: booking.status,
      payable: PAYABLE_BOOKING_STATUSES.includes(booking.status),
      amount: centsToAmount(booking.amount_cents),
      currency: 'MXN',
      origin: booking.origin_address,
      destination: booking.destination_address,
      departureTime: booking.departure_time,
      payerEmail: user.email,
      publicKey: this.config.get<string>('MERCADOPAGO_PUBLIC_KEY') ?? null,
      payments: payments.map(publicPayment),
    };
  }

  /** Cobra la reserva con el token de tarjeta generado por el Card Payment Brick. */
  async pay(
    user: AuthenticatedUser,
    bookingId: string,
    input: CardPaymentInput,
  ) {
    this.assertEnabled();
    const booking = await this.ownBooking(user, bookingId);
    if (!PAYABLE_BOOKING_STATUSES.includes(booking.status))
      throw new ConflictException('La reserva ya no admite pago');

    const [inserted] = await this.db.query<PaymentRow>(
      `insert into krow_pilot.card_payments(booking_id,payer_id,idempotency_key,amount_cents)
       select $1,$2,$3,$4
       where not exists (select 1 from krow_pilot.card_payments where booking_id=$1 and status='processed')
       on conflict (idempotency_key) do nothing returning *`,
      [bookingId, user.id, input.idempotencyKey, booking.amount_cents],
    );
    if (!inserted) {
      const [existing] = await this.db.query<PaymentRow>(
        `select * from krow_pilot.card_payments where idempotency_key=$1 and payer_id=$2 and booking_id=$3`,
        [input.idempotencyKey, user.id, bookingId],
      );
      if (existing && existing.status !== 'pending')
        return publicPayment(existing);
      if (existing)
        throw new ConflictException('El pago ya se está procesando');
      throw new ConflictException('La reserva ya está pagada');
    }

    const amount = centsToAmount(inserted.amount_cents);
    this.logger.log(
      `Creando order: POST /v1/orders monto=${amount} MXN reserva=${bookingId} idempotencia=${input.idempotencyKey}`,
    );
    let snapshot: OrderSnapshot;
    try {
      snapshot = await this.gateway.createCardOrder({
        idempotencyKey: input.idempotencyKey,
        externalReference: EXTERNAL_PREFIX + inserted.payment_id,
        amount,
        payerEmail: input.payerEmail,
        token: input.token,
        paymentMethodId: input.paymentMethodId,
        paymentTypeId: input.paymentTypeId,
        issuerId: input.issuerId,
        installments: input.installments,
      });
    } catch (error: unknown) {
      if (!(error instanceof MercadoPagoRequestError)) throw error;
      this.logger.warn(
        `Mercado Pago respondió HTTP ${error.httpStatus} order=${error.orderId ?? 'sin order'}: ${error.message.slice(0, 300)}`,
      );
      if (error.orderId) {
        // Pago rechazado (HTTP 402): se consulta la order para guardar su estado real.
        snapshot = await this.gateway.getOrder(error.orderId);
      } else {
        const [failed] = await this.db.query<PaymentRow>(
          `update krow_pilot.card_payments set status='failed', status_detail=$2, updated_at=now()
           where payment_id=$1 and status='pending' returning *`,
          [inserted.payment_id, `http_${error.httpStatus}`],
        );
        if (error.httpStatus >= 500 || error.httpStatus === 0)
          throw new BadGatewayException(
            'Mercado Pago no respondió; intenta de nuevo',
          );
        return publicPayment(failed ?? inserted);
      }
    }

    const row = await this.db.transaction((client) =>
      this.applySnapshot(client, snapshot, 'api', inserted.payment_id),
    );
    this.logger.log(
      `Order ${snapshot.orderId}: status=${snapshot.status} detalle=${snapshot.statusDetail ?? '-'} pago=${snapshot.paymentStatusDetail ?? '-'}`,
    );
    return publicPayment(row.payment ?? inserted);
  }

  /**
   * Webhook de Mercado Pago. Valida la firma antes de confiar en el contenido,
   * registra el evento con deduplicación y procesa después de responder 200.
   */
  async receiveWebhook(input: WebhookInput) {
    const secret = this.config.get<string>('MERCADOPAGO_WEBHOOK_SECRET') ?? '';
    const dataId = input.queryDataId ?? input.body?.data?.id;
    const topic = input.queryType ?? input.body?.type ?? 'desconocido';
    const check = verifyWebhookSignature({
      signature: input.signature,
      requestId: input.requestId,
      dataId,
      secret,
    });
    if (!check.valid) {
      this.logger.warn(
        `Webhook rechazado: firma inválida (${check.reason}) tipo=${topic} data.id=${dataId ?? '-'} request-id=${input.requestId ?? '-'}`,
      );
      throw new UnauthorizedException('Firma de Mercado Pago inválida');
    }
    this.logger.log(
      `Webhook verificado: firma HMAC-SHA256 válida tipo=${topic} acción=${input.body?.action ?? '-'} data.id=${dataId} request-id=${input.requestId}`,
    );
    if (topic !== 'order' || !dataId || !this.enabled) {
      this.logger.log(
        `Webhook ignorado: tipo ${topic} no corresponde a pagos con tarjeta`,
      );
      return { received: true, processed: false };
    }

    const dedupeKey = [
      topic,
      dataId,
      input.body?.action ?? '',
      input.body?.id ?? input.requestId,
    ].join(':');
    const [event] = await this.db.query<{ event_id: string }>(
      `insert into krow_pilot.payment_events(dedupe_key,request_id,topic,action,mp_order_id)
       values ($1,$2,$3,$4,$5) on conflict (dedupe_key) do nothing returning event_id`,
      [
        dedupeKey,
        input.requestId ?? null,
        topic,
        input.body?.action ?? null,
        dataId,
      ],
    );
    if (!event) {
      this.logger.log(
        `Notificación duplicada ${dedupeKey}: ya registrada, sin cambios`,
      );
      return { received: true, processed: false, duplicate: true };
    }
    setImmediate(() => void this.processEvent(event.event_id, dataId));
    return { received: true, processed: true };
  }

  async processEvent(eventId: string, orderId: string) {
    try {
      this.logger.log(`Consultando order: GET /v1/orders/${orderId}`);
      const snapshot = await this.gateway.getOrder(orderId);
      this.logger.log(
        `Order ${orderId} consultada: status=${snapshot.status} detalle=${snapshot.statusDetail ?? '-'} versión=${snapshot.version ?? '-'}`,
      );
      const result = await this.db.transaction(async (client) => {
        const applied = await this.applySnapshot(client, snapshot, 'webhook');
        await client.query(
          `update krow_pilot.payment_events set processed_at=now(), outcome=$2, order_status=$3, order_status_detail=$4 where event_id=$1`,
          [eventId, applied.outcome, snapshot.status, snapshot.statusDetail],
        );
        return applied;
      });
      if (result.outcome === 'updated')
        this.logger.log(
          `Transacción ${result.payment?.payment_id} actualizada: ${result.previousStatus} → ${snapshot.status}`,
        );
      else if (result.outcome === 'unchanged')
        this.logger.log(
          `Transacción ${result.payment?.payment_id} sin cambios: ya estaba en ${result.previousStatus} (actualización idempotente)`,
        );
      else
        this.logger.warn(`Order ${orderId} no corresponde a un pago de KROW`);
    } catch (error: unknown) {
      this.logger.error(
        `Error procesando el webhook de ${orderId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      await this.db
        .query(
          `update krow_pilot.payment_events set processed_at=now(), outcome='error' where event_id=$1`,
          [eventId],
        )
        .catch(() => undefined);
    }
  }

  /** Aplica una order consultada a la fila local, con bloqueo y reglas monótonas. */
  private async applySnapshot(
    client: PoolClient,
    snapshot: OrderSnapshot,
    source: 'api' | 'webhook',
    paymentId?: string,
  ): Promise<{
    outcome: 'updated' | 'unchanged' | 'unknown_order';
    payment?: PaymentRow;
    previousStatus?: string;
  }> {
    const fromReference = snapshot.externalReference?.startsWith(
      EXTERNAL_PREFIX,
    )
      ? snapshot.externalReference.slice(EXTERNAL_PREFIX.length)
      : null;
    const candidate = paymentId ?? fromReference;
    const id =
      candidate && /^[0-9a-f-]{36}$/i.test(candidate) ? candidate : null;
    const { rows } = await client.query<PaymentRow>(
      `select * from krow_pilot.card_payments
       where mp_order_id=$1 or payment_id=$2::uuid
       order by (mp_order_id=$1) desc nulls last limit 1 for update`,
      [snapshot.orderId, id],
    );
    const current = rows[0];
    if (!current) return { outcome: 'unknown_order' };
    const firstSight = current.mp_order_id === null;
    if (
      !firstSight &&
      !shouldApplyOrderUpdate(
        { status: current.status, orderVersion: current.order_version },
        {
          status: snapshot.status,
          statusDetail: snapshot.statusDetail,
          version: snapshot.version,
        },
      )
    )
      return {
        outcome: 'unchanged',
        payment: current,
        previousStatus: current.status,
      };
    const { rows: updated } = await client.query<PaymentRow>(
      `update krow_pilot.card_payments set mp_order_id=$2, mp_transaction_id=$3, payment_method_id=$4,
         status=$5, status_detail=$6, order_version=$7, last_source=$8, updated_at=now()
       where payment_id=$1 returning *`,
      [
        current.payment_id,
        snapshot.orderId,
        snapshot.transactionId,
        snapshot.paymentMethodId,
        snapshot.status,
        snapshot.paymentStatusDetail ?? snapshot.statusDetail,
        snapshot.version,
        source,
      ],
    );
    return {
      outcome: 'updated',
      payment: updated[0],
      previousStatus: current.status,
    };
  }

  private async ownBooking(user: AuthenticatedUser, bookingId: string) {
    const [booking] = await this.db.query<{
      status: string;
      amount_cents: number;
      origin_address: string | null;
      destination_address: string | null;
      departure_time: string;
    }>(
      `select b.status, p.amount_cents, r.origin_address, r.destination_address, r.departure_time
       from public.bookings b
       join krow_pilot.booking_prices p using (booking_id)
       join public.rides r on r.ride_id=b.ride_id
       where b.booking_id=$1 and b.user_id=$2`,
      [bookingId, user.id],
    );
    if (!booking) throw new NotFoundException('Reserva no encontrada');
    return booking;
  }
}
