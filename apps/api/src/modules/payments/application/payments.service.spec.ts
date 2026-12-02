import { jest } from '@jest/globals';
import { createHmac } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PilotDatabase } from '../../pilot/pilot.database.js';
import type {
  MercadoPagoGateway,
  OrderSnapshot,
} from '../infrastructure/mercadopago.gateway.js';
import { signatureManifest } from '../domain/webhook-signature.js';
import { PaymentsService } from './payments.service.js';

const secret = 'secreto-webhook';
const orderId = 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3';
const paymentId = '11111111-1111-4111-8111-111111111111';

function signed(requestId: string, ts = '1764660000') {
  const v1 = createHmac('sha256', secret)
    .update(signatureManifest(orderId.toLowerCase(), requestId, ts))
    .digest('hex');
  return `ts=${ts},v1=${v1}`;
}

function setup(stored: { status: string; order_version: number | null }) {
  const row = {
    payment_id: paymentId,
    booking_id: '22222222-2222-4222-8222-222222222222',
    payer_id: '33333333-3333-4333-8333-333333333333',
    amount_cents: 3400,
    mp_order_id: orderId,
    mp_transaction_id: null,
    payment_method_id: 'visa',
    status: stored.status,
    status_detail: null,
    order_version: stored.order_version,
    last_source: 'api',
    created_at: '',
    updated_at: '',
  };
  const events = new Set<string>();
  const updates: unknown[][] = [];
  const client = {
    query: jest.fn((sql: string, values: unknown[]) => {
      if (sql.includes('for update')) return { rows: [{ ...row }] };
      if (sql.includes('update krow_pilot.card_payments')) {
        updates.push(values);
        Object.assign(row, { status: values[4], order_version: values[6] });
        return { rows: [{ ...row }] };
      }
      return { rows: [] };
    }),
  };
  const db = {
    enabled: true,
    query: jest.fn((sql: string, values: unknown[]) => {
      if (sql.includes('insert into krow_pilot.payment_events')) {
        const key = values[0] as string;
        if (events.has(key)) return [];
        events.add(key);
        return [{ event_id: `evt-${events.size}` }];
      }
      return [];
    }),
    transaction: jest.fn((work: (c: typeof client) => unknown) => work(client)),
  } as unknown as PilotDatabase;
  const snapshot: OrderSnapshot = {
    orderId,
    externalReference: `krow_${paymentId}`,
    status: 'processed',
    statusDetail: 'accredited',
    version: 2,
    transactionId: 'PAY01',
    paymentMethodId: 'visa',
    paymentStatusDetail: 'accredited',
  };
  const getOrder = jest.fn(() => Promise.resolve(snapshot));
  const gateway = { getOrder } as unknown as MercadoPagoGateway;
  const config = {
    get: (key: string) =>
      ({ PAYMENTS_ENABLED: 'true', MERCADOPAGO_WEBHOOK_SECRET: secret })[key],
  } as unknown as ConfigService;
  return {
    service: new PaymentsService(db, gateway, config),
    getOrder,
    updates,
  };
}

const notification = (requestId: string) => ({
  signature: signed(requestId),
  requestId,
  queryDataId: orderId,
  queryType: 'order',
  body: {
    id: '123',
    type: 'order',
    action: 'order.processed',
    data: { id: orderId },
  },
});

describe('PaymentsService webhook', () => {
  it('rechaza una notificación con firma inválida sin consultar la order', async () => {
    const { service, getOrder } = setup({
      status: 'processing',
      order_version: 1,
    });
    await expect(
      service.receiveWebhook({
        ...notification('req-1'),
        signature: 'ts=1,v1=' + '0'.repeat(64),
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(getOrder).not.toHaveBeenCalled();
  });

  it('verifica, consulta la order y actualiza una sola vez aunque la notificación se repita', async () => {
    const { service, getOrder, updates } = setup({
      status: 'processing',
      order_version: 1,
    });
    const first = await service.receiveWebhook(notification('req-1'));
    expect(first).toEqual({ received: true, processed: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const repeated = await service.receiveWebhook(notification('req-2'));
    expect(repeated).toEqual({
      received: true,
      processed: false,
      duplicate: true,
    });
    expect(getOrder).toHaveBeenCalledTimes(1);
    expect(updates).toHaveLength(1);
    expect(updates[0][4]).toBe('processed');
  });

  it('una notificación distinta con el mismo estado no reescribe la transacción', async () => {
    const { service, updates } = setup({
      status: 'processed',
      order_version: 2,
    });
    await service.processEvent('evt-9', orderId);
    expect(updates).toHaveLength(0);
  });
});
