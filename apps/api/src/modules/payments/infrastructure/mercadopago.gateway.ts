import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MercadoPagoConfig, MercadoPagoError, Order } from 'mercadopago';

export interface CardOrderRequest {
  idempotencyKey: string;
  externalReference: string;
  amount: string;
  payerEmail: string;
  token: string;
  paymentMethodId: string;
  paymentTypeId: 'credit_card' | 'debit_card' | 'prepaid_card';
  issuerId?: string;
  installments: number;
}

/** Vista mínima de una order de Mercado Pago que KROW conserva. */
export interface OrderSnapshot {
  orderId: string;
  externalReference: string | null;
  status: string;
  statusDetail: string | null;
  version: number | null;
  transactionId: string | null;
  paymentMethodId: string | null;
  paymentStatusDetail: string | null;
}

export class MercadoPagoRequestError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly orderId: string | null,
  ) {
    super(message);
  }
}

type RawOrder = {
  id?: string;
  external_reference?: string;
  status?: string;
  status_detail?: string;
  version?: number | string;
  transactions?: {
    payments?: Array<{
      id?: string;
      status_detail?: string;
      payment_method?: { id?: string };
    }>;
  };
};

export function toSnapshot(raw: RawOrder): OrderSnapshot {
  if (!raw?.id || !raw.status)
    throw new Error('Respuesta de Mercado Pago sin order');
  const payment = raw.transactions?.payments?.[0];
  const version = Number(raw.version);
  return {
    orderId: raw.id,
    externalReference: raw.external_reference ?? null,
    status: raw.status,
    statusDetail: raw.status_detail ?? null,
    version: Number.isInteger(version) ? version : null,
    transactionId: payment?.id ?? null,
    paymentMethodId: payment?.payment_method?.id ?? null,
    paymentStatusDetail: payment?.status_detail ?? null,
  };
}

/** Busca el identificador de la order en el cuerpo de un error 402 de Orders API. */
export function orderIdFromError(error: MercadoPagoError): string | null {
  try {
    const body = JSON.parse(error.error) as {
      id?: string;
      data?: { id?: string };
    };
    return body.data?.id ?? body.id ?? null;
  } catch {
    const match = /"(ORD[0-9A-Z]+)"/.exec(error.error ?? '');
    return match?.[1] ?? null;
  }
}

@Injectable()
export class MercadoPagoGateway {
  private orders?: Order;
  constructor(private readonly config: ConfigService) {}

  private client() {
    const accessToken = this.config.get<string>('MERCADOPAGO_ACCESS_TOKEN');
    if (!accessToken)
      throw new ServiceUnavailableException('Mercado Pago no está configurado');
    this.orders ??= new Order(
      new MercadoPagoConfig({ accessToken, options: { timeout: 10000 } }),
    );
    return this.orders;
  }

  /** POST /v1/orders en modo automático (Checkout API con Card Payment Brick). */
  async createCardOrder(input: CardOrderRequest): Promise<OrderSnapshot> {
    try {
      const response = await this.client().create({
        body: {
          type: 'online',
          processing_mode: 'automatic',
          capture_mode: 'automatic',
          external_reference: input.externalReference,
          total_amount: input.amount,
          description: 'KROW - Viaje estudiantil',
          payer: { email: input.payerEmail },
          transactions: {
            payments: [
              {
                amount: input.amount,
                payment_method: {
                  id: input.paymentMethodId,
                  type: input.paymentTypeId,
                  token: input.token,
                  installments: input.installments,
                },
              },
            ],
          },
        },
        requestOptions: { idempotencyKey: input.idempotencyKey },
      });
      return toSnapshot(response as RawOrder);
    } catch (error: unknown) {
      if (error instanceof MercadoPagoError)
        throw new MercadoPagoRequestError(
          error.error,
          error.status,
          orderIdFromError(error),
        );
      throw error;
    }
  }

  /** GET /v1/orders/{id}: fuente de verdad tras cada notificación. */
  async getOrder(orderId: string): Promise<OrderSnapshot> {
    try {
      return toSnapshot((await this.client().get({ id: orderId })) as RawOrder);
    } catch (error: unknown) {
      if (error instanceof MercadoPagoError)
        throw new MercadoPagoRequestError(error.error, error.status, orderId);
      throw error;
    }
  }
}
