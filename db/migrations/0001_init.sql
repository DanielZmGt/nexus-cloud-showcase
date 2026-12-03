-- db/migrations/0001_init.sql
-- Port de data/schema.sql (SQLite→Postgres) + tabla auditorias

create table if not exists suscripciones (
  id                      bigint generated always as identity primary key,
  rfc                     text,
  fp                      text,
  plan                    text not null default 'base',
  estado                  text not null default 'activa',
  vigencia                date,
  conekta_customer_id     text,
  conekta_subscription_id text,
  codigo_activacion       text unique,
  activada_en             timestamptz,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);
create unique index if not exists idx_susc_rfc_fp on suscripciones (rfc, fp);

create table if not exists ia_uso (
  id       bigint generated always as identity primary key,
  rfc      text,
  fp       text,
  periodo  text not null,
  llamadas integer not null default 0,
  tokens   integer not null default 0,
  last_at  timestamptz,
  unique(rfc, fp, periodo)
);

create table if not exists pago_eventos (
  id           bigint generated always as identity primary key,
  evento_id    text unique not null,
  tipo         text,
  procesado_en timestamptz not null default now()
);

create table if not exists auditorias (
  id          uuid primary key default gen_random_uuid(),
  rfc         text not null,
  fp          text not null,
  status      text not null default 'pending',
  contexto    jsonb not null default '{}'::jsonb,
  resultado   jsonb,
  tokens      integer not null default 0,
  error       text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
