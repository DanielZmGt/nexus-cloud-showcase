-- Bitácora de contenido de las consultas de IA.
--
-- Desde que los chats pasaron del flujo asíncrono (fila en `auditorias` → webhook → worker
-- escribe `resultado`) a los endpoints síncronos del worker, el CONTENIDO dejó de guardarse:
-- `worker_eventos` sólo registra {ip, fase, proveedor, modelo} y `ia_uso` sólo contadores,
-- así que no quedaba rastro de la pregunta ni de la respuesta.
--
-- Tabla aparte a propósito: la retención de 30 días que aplica al contenido de clientes
-- sería incorrecta para el log operativo de `worker_eventos`, que se conserva.
create table if not exists ia_consultas (
  id            bigserial primary key,
  ts            timestamptz not null default now(),
  fp            text,
  rfc           text,
  endpoint      text not null,   -- pos_asistente | dbchat_sql_sync | dbchat_answer_sync | auditor_chat_sync
  fase          text,            -- pos_asistente: clasificar | narrar
  pregunta      text,
  sql_generado  text,
  respuesta     text,
  filas_n       integer,         -- cuántas filas vio el modelo (el conteo real, no la muestra)
  filas_muestra jsonb,           -- sólo las primeras 3: para ver si alucinó o si el dato ya venía mal
  proveedor     text,            -- nvidia | anthropic
  modelo        text,
  tokens        integer,
  ok            boolean,
  status        integer,
  error         text,
  ms            integer
);

-- Lista del panel (más recientes primero).
create index if not exists ia_consultas_ts_idx on ia_consultas (ts desc);
-- Drill-down por instalación.
create index if not exists ia_consultas_fp_ts_idx on ia_consultas (fp, ts desc);
-- Parcial: cazar fallos sin escanear la tabla entera.
create index if not exists ia_consultas_fallos_idx on ia_consultas (ts desc) where ok = false;

-- Retención: 30 días. Contiene preguntas de clientes, que pueden traer nombres, montos y
-- proveedores de su negocio; no se acumulan indefinidamente.
--
-- OJO: pg_cron NO estaba instalado en este proyecto (el proceso "pg_cron scheduler" que
-- aparece en pg_stat_activity es el worker que Supabase corre siempre, no la extensión).
-- Esta línea es obligatoria; sin ella cron.schedule falla con 'schema "cron" does not exist'.
create extension if not exists pg_cron;

select cron.schedule(
  'purgar_ia_consultas',
  '15 4 * * *',
  $$delete from ia_consultas where ts < now() - interval '30 days'$$
);
