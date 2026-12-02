'use client';

import { CardPayment, initMercadoPago } from '@mercadopago/sdk-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from 'react';
import { getAdminSupabase } from '../../lib/admin-supabase';
import { apiBaseUrl } from '../../lib/admin-utils';
import './checkout.css';

type Payment = {
  paymentId: string;
  amount: string;
  orderId: string | null;
  paymentMethodId: string | null;
  status: string;
  statusDetail: string | null;
  source: 'api' | 'webhook';
  createdAt: string;
  updatedAt: string;
};

type Checkout = {
  bookingId: string;
  bookingStatus: string;
  payable: boolean;
  amount: string;
  origin: string | null;
  destination: string | null;
  departureTime: string;
  payerEmail: string | null;
  publicKey: string | null;
  payments: Payment[];
};

const STATUS_LABEL: Record<string, string> = {
  processed: 'Aprobado',
  failed: 'Rechazado',
  processing: 'En proceso',
  action_required: 'Requiere acción',
  pending: 'Pendiente',
  canceled: 'Cancelado',
  refunded: 'Reembolsado',
  expired: 'Expirado',
};

let initializedKey: string | null = null;

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { data } = await getAdminSupabase().auth.getSession();
  if (!data.session) throw new Error('Inicia sesión para continuar.');
  const response = await fetch(
    `${apiBaseUrl(process.env.NEXT_PUBLIC_API_URL)}${path}`,
    {
      ...init,
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${data.session.access_token}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
    },
  );
  const body = (await response.json().catch(() => ({}))) as {
    message?: string | string[];
  };
  if (!response.ok) {
    const message = Array.isArray(body.message)
      ? body.message.join(' ')
      : body.message;
    throw new Error(message || `Error ${response.status}`);
  }
  return body as T;
}

export function CardCheckout({ bookingId }: { bookingId: string }) {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [checkout, setCheckout] = useState<Checkout | null>(null);
  const [result, setResult] = useState<Payment | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [brickKey, setBrickKey] = useState(0);

  const load = useCallback(async () => {
    try {
      setError(null);
      const data = await api<Checkout>(`/bookings/${bookingId}/payments`);
      if (data.publicKey && initializedKey !== data.publicKey) {
        initMercadoPago(data.publicKey, { locale: 'es-MX' });
        initializedKey = data.publicKey;
      }
      setCheckout(data);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }, [bookingId]);

  useEffect(() => {
    void getAdminSupabase()
      .auth.getSession()
      .then(({ data }) => setSignedIn(Boolean(data.session)));
  }, []);
  useEffect(() => {
    if (signedIn) void load();
  }, [signedIn, load]);

  // Tras un pago se vuelve a consultar: el webhook puede actualizar el estado.
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => void load(), 4000);
    return () => clearTimeout(timer);
  }, [result, load]);

  const paid = useMemo(
    () => checkout?.payments.some((p) => p.status === 'processed') ?? false,
    [checkout],
  );

  if (signedIn === null)
    return <main className="checkout shell">Cargando…</main>;
  if (!signedIn) return <SignIn onDone={() => setSignedIn(true)} />;

  return (
    <main className="checkout shell">
      <header className="checkout-header">
        <span className="brand">KROW</span>
        <span className="checkout-badge">
          Ambiente de prueba · Mercado Pago
        </span>
      </header>
      <h1>Pagar reserva</h1>
      {error && <p className="checkout-error">{error}</p>}
      {checkout && (
        <section className="card checkout-summary">
          <div className="metric">
            <span>Trayecto</span>
            <strong>
              {checkout.origin ?? 'Origen'} →{' '}
              {checkout.destination ?? 'Destino'}
            </strong>
          </div>
          <div className="metric">
            <span>Salida</span>
            <strong>
              {new Date(checkout.departureTime).toLocaleString('es-MX')}
            </strong>
          </div>
          <div className="metric">
            <span>Total</span>
            <strong>${checkout.amount} MXN</strong>
          </div>
        </section>
      )}

      {result && (
        <section
          className={`card checkout-result ${result.status === 'processed' ? 'ok' : 'ko'}`}
        >
          <strong>{STATUS_LABEL[result.status] ?? result.status}</strong>
          <span>{result.statusDetail ?? ''}</span>
          <small>Order {result.orderId ?? '—'}</small>
          {result.status !== 'processed' && (
            <button
              className="button secondary"
              onClick={() => {
                setResult(null);
                setBrickKey((k) => k + 1);
              }}
            >
              Intentar con otra tarjeta
            </button>
          )}
        </section>
      )}

      {checkout?.payable && !paid && !result && checkout.publicKey && (
        <section className="checkout-brick">
          <CardPayment
            key={brickKey}
            initialization={{ amount: Number(checkout.amount) }}
            customization={{ paymentMethods: { maxInstallments: 1 } }}
            onSubmit={async (formData, additional) => {
              setError(null);
              try {
                const payment = await api<Payment>(
                  `/bookings/${bookingId}/payments`,
                  {
                    method: 'POST',
                    body: JSON.stringify({
                      idempotencyKey: crypto.randomUUID(),
                      token: formData.token,
                      paymentMethodId: formData.payment_method_id,
                      paymentTypeId: additional?.paymentTypeId ?? 'credit_card',
                      issuerId: formData.issuer_id
                        ? String(formData.issuer_id)
                        : undefined,
                      installments: 1,
                      payerEmail: formData.payer.email ?? checkout.payerEmail,
                    }),
                  },
                );
                setResult(payment);
                await load();
              } catch (reason) {
                setError(
                  reason instanceof Error ? reason.message : String(reason),
                );
                throw reason;
              }
            }}
            onError={(brickError) => setError(brickError.message)}
          />
        </section>
      )}
      {checkout && !checkout.payable && (
        <p className="checkout-note">
          Esta reserva está en estado “{checkout.bookingStatus}” y ya no admite
          pago.
        </p>
      )}

      {checkout && checkout.payments.length > 0 && (
        <section className="card">
          <h2>Operaciones de esta reserva</h2>
          <table className="checkout-table">
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Order</th>
                <th>Método</th>
                <th>Estado</th>
                <th>Detalle</th>
                <th>Actualizado por</th>
              </tr>
            </thead>
            <tbody>
              {checkout.payments.map((p) => (
                <tr key={p.paymentId}>
                  <td>{new Date(p.createdAt).toLocaleString('es-MX')}</td>
                  <td>{p.orderId ?? '—'}</td>
                  <td>{p.paymentMethodId ?? '—'}</td>
                  <td>
                    <span className={`pill ${p.status}`}>
                      {STATUS_LABEL[p.status] ?? p.status}
                    </span>
                  </td>
                  <td>{p.statusDetail ?? '—'}</td>
                  <td>{p.source === 'webhook' ? 'Webhook' : 'API'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </main>
  );
}

function SignIn({ onDone }: { onDone: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const { error: failure } = await getAdminSupabase().auth.signInWithPassword(
      { email, password },
    );
    setBusy(false);
    if (failure) setError('No fue posible iniciar sesión.');
    else onDone();
  }
  return (
    <main className="checkout shell">
      <header className="checkout-header">
        <span className="brand">KROW</span>
      </header>
      <form className="card checkout-login" onSubmit={submit}>
        <h1>Inicia sesión para pagar</h1>
        <label>
          Correo
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
        </label>
        <label>
          Contraseña
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>
        {error && <p className="checkout-error">{error}</p>}
        <button className="button" disabled={busy}>
          {busy ? 'Entrando…' : 'Entrar'}
        </button>
      </form>
    </main>
  );
}
