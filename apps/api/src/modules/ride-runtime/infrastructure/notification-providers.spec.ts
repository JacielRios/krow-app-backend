import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { NotificationProviders } from './notification-providers.js';

afterEach(() => jest.restoreAllMocks());

it('preserves the event copy and authorized destination in an FCM data message', async () => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const provider = new NotificationProviders(
    new ConfigService({
      FCM_PROJECT_ID: 'fixture-project',
      FCM_CLIENT_EMAIL: 'fixture@example.test',
      FCM_PRIVATE_KEY: privateKey,
    }),
  );
  const request = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      Response.json({ access_token: 'fixture-access', expires_in: 3600 }),
    )
    .mockResolvedValueOnce(Response.json({ name: 'fixture-message' }));
  const rideId = randomUUID(),
    bookingId = randomUUID(),
    intentId = randomUUID(),
    recipientId = randomUUID();
  await expect(
    provider.push('android', 'fixture-token', {
      source: 'pilot',
      kind: 'booking',
      eventKey: bookingId + ':pending',
      intentId,
      recipientId,
      title: 'Nueva solicitud de viaje',
      body: 'Abre la solicitud para aceptarla o rechazarla.',
      expiresAt: new Date(Date.now() + 60000),
      target: { screen: 'booking', rideId, bookingId },
    }),
  ).resolves.toBe('fixture-message');
  const [, options] = request.mock.calls[1];
  if (typeof options?.body !== 'string') {
    throw new Error('Expected a JSON body in the FCM request');
  }
  const { message } = JSON.parse(options.body) as {
    message: Record<string, unknown>;
  };
  expect(message).not.toHaveProperty('notification');
  expect(message.data).toMatchObject({
    source: 'pilot',
    kind: 'booking',
    intentId,
    recipientId,
    rideId,
    bookingId,
    title: 'Nueva solicitud de viaje',
    body: 'Abre la solicitud para aceptarla o rechazarla.',
  });
});
