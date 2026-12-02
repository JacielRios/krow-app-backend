import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { SupabaseAuthGuard } from '../../auth/presentation/supabase-auth.guard.js';
import { CurrentUser } from '../../auth/presentation/current-user.decorator.js';
import type { AuthenticatedUser } from '../../auth/domain/authenticated-user.js';
import {
  PaymentsService,
  type WebhookInput,
} from '../application/payments.service.js';

/** Datos que entrega el Card Payment Brick en onSubmit. El monto nunca viaja desde el cliente. */
export class CardPaymentDto {
  @IsUUID() idempotencyKey!: string;
  @IsString() @MaxLength(256) token!: string;
  @IsString() @Matches(/^[a-z_]{2,40}$/) paymentMethodId!: string;
  @IsIn(['credit_card', 'debit_card', 'prepaid_card']) paymentTypeId!:
    | 'credit_card'
    | 'debit_card';
  @IsOptional() @IsString() @MaxLength(40) issuerId?: string;
  @IsInt() @Min(1) @Max(1) installments!: number;
  @IsEmail() @MaxLength(254) payerEmail!: string;
}

@Controller('bookings/:bookingId/payments')
@UseGuards(SupabaseAuthGuard)
export class BookingPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get() checkout(
    @CurrentUser() user: AuthenticatedUser,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
  ) {
    return this.payments.checkout(user, bookingId);
  }

  @Post() pay(
    @CurrentUser() user: AuthenticatedUser,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: CardPaymentDto,
  ) {
    return this.payments.pay(user, bookingId, dto);
  }
}

/** Endpoint público: la autenticidad se comprueba con la firma x-signature. */
@Controller('payments/webhook')
export class PaymentsWebhookController {
  constructor(private readonly payments: PaymentsService) {}

  @Post() @HttpCode(200) receive(
    @Headers('x-signature') signature: string | undefined,
    @Headers('x-request-id') requestId: string | undefined,
    @Query() query: Record<string, string | undefined>,
    @Body() body: WebhookInput['body'],
  ) {
    return this.payments.receiveWebhook({
      signature,
      requestId,
      queryDataId: query['data.id'] ?? query['data_id'],
      queryType: query.type ?? query.topic,
      body: body ?? {},
    });
  }
}
