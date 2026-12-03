-- db/migrations/0006_worker_eventos.sql
-- Log durable de contactos con el worker (Railway). Cada request al worker escribe una fila aquí
-- vía src/eventos.ts::registrarEvento (fire-and-forget): latencia, versión, errores y
-- endpoints (factura, update_check, IA, ...). Se aplica a mano en Supabase.

create table if not exists worker_eventos (
  id         bigint generated always as identity primary key,
  ts         timestamptz not null default now(),
  endpoint   text not null,   -- 'factura' | 'update_check' | 'ia_chat' | 'ia_audit'
                               --   | 'ia_dbchat_sql' | 'ia_dbchat_answer' | ...
  fp         text,
  key_id     text,
  rfc        text,
  status     integer,         -- http status devuelto
  ok         boolean,
  ms         integer,         -- latencia en ms
  meta       jsonb,           -- {version, current, tipo, error, ...} (nunca secretos)
  created_at timestamptz not null default now()
);
create index if not exists idx_worker_eventos_fp on worker_eventos (fp, ts desc);
create index if not exists idx_worker_eventos_ep on worker_eventos (endpoint, ts desc);
alter table worker_eventos enable row level security;
