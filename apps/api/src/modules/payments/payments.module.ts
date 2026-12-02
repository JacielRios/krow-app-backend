import { Module } from '@nestjs/common';
import { PaymentsService } from './application/payments.service.js';
import { MercadoPagoGateway } from './infrastructure/mercadopago.gateway.js';
import {
  BookingPaymentsController,
  PaymentsWebhookController,
} from './presentation/payments.controller.js';

/** Pagos con tarjeta vía Mercado Pago. Usa el LOGIN limitado del piloto (PilotModule es global). */
@Module({
  providers: [PaymentsService, MercadoPagoGateway],
  controllers: [BookingPaymentsController, PaymentsWebhookController],
})
export class PaymentsModule {}
