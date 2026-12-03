-- db/migrations/0009_stripe_licencias.sql
-- [showcase excerpt] Stripe columns on `suscripciones` and the 7-day trial registry.
-- The one-time-purchase table and the license-related columns of `trials` belong to the
-- licensing subsystem and are omitted here.
-- Aplicar A MANO en Supabase (no hay runner).

alter table suscripciones add column if not exists email text;
alter table suscripciones add column if not exists stripe_customer_id text;
alter table suscripciones add column if not exists stripe_subscription_id text;
create unique index if not exists idx_susc_stripe_sub on suscripciones (stripe_subscription_id);

-- Registros de prueba de 7 días (email obligatorio antes de descargar).
create table if not exists trials (
  id               bigint generated always as identity primary key,
  email            text not null,
  nombre           text,
  empresa          text,
  codigo_descarga  text,
  created_at       timestamptz not null default now()
);
create index if not exists idx_trials_email on trials (email);
