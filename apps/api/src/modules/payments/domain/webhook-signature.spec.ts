import { createHmac } from 'node:crypto';
import {
  signatureManifest,
  verifyWebhookSignature,
} from './webhook-signature.js';

const secret = 'secreto-de-prueba';
const requestId = '2066ca19-c6f1-498a-be75-1923005edd06';
const sign = (id: string, ts = '1742505638683') =>
  `ts=${ts},v1=${createHmac('sha256', secret)
    .update(signatureManifest(id, requestId, ts))
    .digest('hex')}`;

describe('verifyWebhookSignature', () => {
  it('acepta una firma válida de una order (id firmado en minúsculas)', () => {
    expect(
      verifyWebhookSignature({
        signature: sign('ord01jq4s4ky8hwq6na5pxb65b3d3'),
        requestId,
        dataId: 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3',
        secret,
      }),
    ).toEqual({ valid: true, manifestId: 'ord01jq4s4ky8hwq6na5pxb65b3d3' });
  });
  it('acepta la forma original del identificador', () => {
    expect(
      verifyWebhookSignature({
        signature: sign('ORD01AB'),
        requestId,
        dataId: 'ORD01AB',
        secret,
      }).valid,
    ).toBe(true);
  });
  it('rechaza otro secreto, otro request-id o un identificador alterado', () => {
    const signature = sign('ord01');
    expect(
      verifyWebhookSignature({
        signature,
        requestId,
        dataId: 'ORD01',
        secret: 'otro',
      }),
    ).toEqual({ valid: false, reason: 'SignatureMismatch' });
    expect(
      verifyWebhookSignature({
        signature,
        requestId: 'x',
        dataId: 'ORD01',
        secret,
      }).valid,
    ).toBe(false);
    expect(
      verifyWebhookSignature({ signature, requestId, dataId: 'ORD02', secret })
        .valid,
    ).toBe(false);
  });
  it('rechaza encabezados ausentes o mal formados', () => {
    expect(
      verifyWebhookSignature({
        signature: undefined,
        requestId,
        dataId: 'a',
        secret,
      }),
    ).toEqual({ valid: false, reason: 'MissingSignatureHeader' });
    expect(
      verifyWebhookSignature({
        signature: 'ts=abc,v1=00',
        requestId,
        dataId: 'a',
        secret,
      }).valid,
    ).toBe(false);
    expect(
      verifyWebhookSignature({
        signature: sign('a'),
        requestId: undefined,
        dataId: 'a',
        secret,
      }),
    ).toEqual({ valid: false, reason: 'MissingRequestId' });
    expect(
      verifyWebhookSignature({
        signature: sign('a'),
        requestId,
        dataId: 'a',
        secret: '',
      }),
    ).toEqual({ valid: false, reason: 'MissingSecret' });
  });
});
