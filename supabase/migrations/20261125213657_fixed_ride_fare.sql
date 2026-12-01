begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Prices in the ride and favorite tables are in MXN. Booking totals already
-- captured in krow_pilot.booking_prices keep the amount agreed at reservation.
alter table public.rides alter column price_per_seat set default 34;
alter table public.favorite_routes alter column default_price_per_seat set default 34;

update public.rides r
set price_per_seat = 34
where r.status in ('scheduled', 'full') and r.departure_time > now()
  and r.price_per_seat is distinct from 34
  and not exists (select 1 from krow_runtime.rides rt where rt.ride_id = r.ride_id);

-- Enrolled rides require the existing runtime guard's per-ride marker.
do $$
declare
  v_ride_id uuid;
begin
  for v_ride_id in
    select r.ride_id from public.rides r join krow_runtime.rides rt using (ride_id)
    where r.status in ('scheduled', 'full') and r.departure_time > now()
      and r.price_per_seat is distinct from 34
  loop
    perform set_config('krow.runtime_ride', v_ride_id::text, true);
    update public.rides set price_per_seat = 34 where ride_id = v_ride_id;
  end loop;
  perform set_config('krow.runtime_ride', '', true);
end;
$$;

update public.favorite_routes set default_price_per_seat = 34
where default_price_per_seat is distinct from 34;

create function private.enforce_ride_fare() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'INSERT' or (new.status in ('scheduled', 'full') and new.departure_time > now()) then
    new.price_per_seat := 34;
  else
    new.price_per_seat := old.price_per_seat;
  end if;
  return new;
end;
$$;
revoke all on function private.enforce_ride_fare() from public, anon, authenticated;

create trigger rides_enforce_fare
before insert or update of price_per_seat, status, departure_time on public.rides
for each row execute function private.enforce_ride_fare();

create function private.enforce_favorite_ride_fare() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  new.default_price_per_seat := 34;
  return new;
end;
$$;
revoke all on function private.enforce_favorite_ride_fare() from public, anon, authenticated;

create trigger favorite_routes_enforce_fare
before insert or update of default_price_per_seat on public.favorite_routes
for each row execute function private.enforce_favorite_ride_fare();

-- Receipts from before the fare change still identify the same publication.
create or replace function public.get_ride_publication(p_request_id uuid, p_request jsonb)
returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare
  v_actor uuid := auth.uid();
  v_payload jsonb;
  v_ride_id uuid;
begin
  if v_actor is null then raise exception 'No autenticado'; end if;
  if p_request_id is null or jsonb_typeof(p_request) is distinct from 'object' then
    raise exception 'Solicitud de publicación inválida';
  end if;
  if not exists (
    select 1 from public.users
    where uuid = v_actor and is_active is distinct from false and deleted_at is null
  ) then raise exception 'La cuenta no está disponible'; end if;
  select request_payload, ride_id into v_payload, v_ride_id
  from private.ride_publication_requests
  where actor_id = v_actor and request_id = p_request_id;
  if found and (v_payload - 'pricePerSeatCents') is distinct from (p_request - 'pricePerSeatCents') then
    raise exception 'Conflicto de publicación: el identificador ya corresponde a otros datos';
  end if;
  return v_ride_id;
end;
$$;

commit;
