import { centsToAmount, shouldApplyOrderUpdate } from './order-status.js';

describe('shouldApplyOrderUpdate', () => {
  it('aplica el primer estado final', () => {
    expect(
      shouldApplyOrderUpdate(
        { status: 'pending', orderVersion: null },
        { status: 'processed', statusDetail: 'accredited', version: 1 },
      ),
    ).toBe(true);
    expect(
      shouldApplyOrderUpdate(
        { status: 'processing', orderVersion: 1 },
        { status: 'failed', statusDetail: 'rejected', version: 2 },
      ),
    ).toBe(true);
  });
  it('ignora una notificación repetida (idempotencia)', () => {
    expect(
      shouldApplyOrderUpdate(
        { status: 'processed', orderVersion: 2 },
        { status: 'processed', statusDetail: 'accredited', version: 2 },
      ),
    ).toBe(false);
  });
  it('nunca regresa un pago aprobado ni acepta versiones atrasadas', () => {
    expect(
      shouldApplyOrderUpdate(
        { status: 'processed', orderVersion: 2 },
        { status: 'processing', statusDetail: null, version: 3 },
      ),
    ).toBe(false);
    expect(
      shouldApplyOrderUpdate(
        { status: 'processing', orderVersion: 3 },
        { status: 'created', statusDetail: null, version: 2 },
      ),
    ).toBe(false);
  });
  it('permite reembolso o contracargo de un pago aprobado', () => {
    expect(
      shouldApplyOrderUpdate(
        { status: 'processed', orderVersion: 2 },
        { status: 'refunded', statusDetail: 'refunded', version: 3 },
      ),
    ).toBe(true);
  });
  it('formatea centavos como monto de Mercado Pago', () => {
    expect(centsToAmount(3400)).toBe('34.00');
  });
});
