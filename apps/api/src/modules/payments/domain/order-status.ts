/** Estados de una order de Mercado Pago que ya no cambian salvo reembolso o contracargo. */
export const FINAL_ORDER_STATUSES = new Set([
  'processed',
  'failed',
  'canceled',
  'refunded',
  'expired',
  'charged_back',
]);

export interface StoredOrderState {
  status: string;
  orderVersion: number | null;
}

export interface IncomingOrderState {
  status: string;
  statusDetail: string | null;
  version: number | null;
}

/**
 * Decide si un estado consultado a Mercado Pago debe sobrescribir el guardado.
 * Garantiza actualizaciones idempotentes y monótonas: una notificación repetida
 * o atrasada nunca regresa la transacción a un estado anterior.
 */
export function shouldApplyOrderUpdate(
  current: StoredOrderState,
  next: IncomingOrderState,
): boolean {
  if (
    current.orderVersion !== null &&
    next.version !== null &&
    next.version < current.orderVersion
  )
    return false;
  if (
    current.status === next.status &&
    (next.version === null || next.version === current.orderVersion)
  )
    return false;
  if (current.status === 'processed')
    return next.status === 'refunded' || next.status === 'charged_back';
  if (FINAL_ORDER_STATUSES.has(current.status))
    return (
      FINAL_ORDER_STATUSES.has(next.status) &&
      next.version !== null &&
      current.orderVersion !== null &&
      next.version > current.orderVersion
    );
  return true;
}

export function centsToAmount(cents: number) {
  return (cents / 100).toFixed(2);
}
