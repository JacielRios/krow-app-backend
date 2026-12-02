-- Pagos con tarjeta mediante Mercado Pago (Orders API, Checkout API + Card Payment Brick).
-- Solo agrega objetos nuevos en krow_pilot; no modifica tablas existentes.
-- El monto se toma de krow_pilot.booking_prices; nunca del cliente.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table krow_pilot.card_payments (
  payment_id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(booking_id) on delete restrict,
  payer_id uuid not null,
  idempotency_key uuid not null unique,
  amount_cents integer not null check (amount_cents > 0),
  currency text not null default 'MXN' check (currency = 'MXN'),
  mp_order_id text unique,
  mp_transaction_id text,
  payment_method_id text,
  status text not null default 'pending',
  status_detail text,
  order_version integer,
  last_source text not null default 'api' check (last_source in ('api', 'webhook')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index card_payments_booking_idx on krow_pilot.card_payments(booking_id, created_at desc);
-- Una reserva no puede quedar cobrada dos veces.
create unique index card_payments_one_processed
  on krow_pilot.card_payments(booking_id) where status = 'processed';

create table krow_pilot.payment_events (
  event_id uuid primary key default gen_random_uuid(),
  -- Clave de deduplicación: tipo + recurso + acción + id de notificación.
  dedupe_key text not null unique,
  request_id text,
  topic text not null,
  action text,
  mp_order_id text not null,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  outcome text check (outcome in ('updated', 'unchanged', 'unknown_order', 'error')),
  order_status text,
  order_status_detail text
);
create index payment_events_order_idx on krow_pilot.payment_events(mp_order_id, received_at desc);

alter table krow_pilot.card_payments enable row level security;
alter table krow_pilot.payment_events enable row level security;
create policy pilot_service_access on krow_pilot.card_payments
  for all to krow_pilot_service using (true) with check (true);
create policy pilot_service_access on krow_pilot.payment_events
  for all to krow_pilot_service using (true) with check (true);

revoke all on krow_pilot.card_payments, krow_pilot.payment_events from public, anon, authenticated;
grant select, insert, update on krow_pilot.card_payments, krow_pilot.payment_events to krow_pilot_service;

commit;
