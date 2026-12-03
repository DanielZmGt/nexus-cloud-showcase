-- db/migrations/0002_descargas.sql
-- Códigos de descarga del instalador del POS (gate de la descarga pública).
-- El operador los emite con bin/emitir_descarga.ts; el cliente los canjea en /descarga.

create table if not exists descarga_codigos (
  id           bigint generated always as identity primary key,
  codigo       text unique not null,
  tipo         text not null default 'licencia',  -- 'trial' | 'licencia'
  nota         text,                               -- a quién se emitió
  estado       text not null default 'activo',     -- 'activo' | 'revocado'
  usos         integer not null default 0,
  last_used_at timestamptz,
  created_at   timestamptz not null default now()
);
