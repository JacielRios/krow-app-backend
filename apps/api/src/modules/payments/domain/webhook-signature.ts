import {
  InvalidWebhookSignatureError,
  SignatureFailureReason,
  WebhookSignatureValidator,
} from 'mercadopago';

export interface WebhookSignatureInput {
  /** Encabezado x-signature: "ts=<marca>,v1=<hmac>" */
  signature: string | undefined;
  /** Encabezado x-request-id */
  requestId: string | undefined;
  /** data.id de la URL de notificación (o del cuerpo, como respaldo) */
  dataId: string | undefined;
  secret: string;
}

export type SignatureCheck =
  | { valid: true; manifestId: string }
  | { valid: false; reason: string };

/** Plantilla oficial de Mercado Pago: id:{data.id};request-id:{x-request-id};ts:{ts}; */
export function signatureManifest(
  dataId: string,
  requestId: string,
  ts: string,
) {
  return `id:${dataId};request-id:${requestId};ts:${ts};`;
}

/**
 * Valida la firma HMAC-SHA256 con el validador oficial del SDK de Mercado Pago.
 * Mercado Pago firma los identificadores alfanuméricos (órdenes ORD...) en
 * minúsculas; se intenta esa forma y después la original.
 */
export function verifyWebhookSignature(
  input: WebhookSignatureInput,
): SignatureCheck {
  const dataId = input.dataId?.trim();
  if (!input.secret) return { valid: false, reason: 'MissingSecret' };
  if (!dataId) return { valid: false, reason: 'MissingDataId' };
  if (!input.requestId?.trim())
    return { valid: false, reason: 'MissingRequestId' };
  let reason = 'SignatureMismatch';
  for (const candidate of new Set([dataId.toLowerCase(), dataId])) {
    try {
      WebhookSignatureValidator.validate({
        xSignature: input.signature,
        xRequestId: input.requestId.trim(),
        dataId: candidate,
        secret: input.secret,
      });
      return { valid: true, manifestId: candidate };
    } catch (error: unknown) {
      if (!(error instanceof InvalidWebhookSignatureError)) throw error;
      reason = error.reason;
      if (error.reason !== SignatureFailureReason.SignatureMismatch) break;
    }
  }
  return { valid: false, reason };
}
