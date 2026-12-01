begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table krow_pilot.devices
  add column platform text not null default 'android' check (platform in ('android', 'ios')),
  add column token_fingerprint text;
create unique index pilot_devices_token_fingerprint
  on krow_pilot.devices (platform, token_fingerprint) where token_fingerprint is not null;

alter table krow_pilot.outbox
  add column delivered_device_ids uuid[] not null default '{}';

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'krow_runtime_service') then
    grant select(uuid,is_active,deleted_at) on public.users to krow_runtime_service;
    drop policy if exists runtime_service_notification_recipient on public.users;
    create policy runtime_service_notification_recipient on public.users
      for select to krow_runtime_service using (true);
  end if;
end $$;

commit;
