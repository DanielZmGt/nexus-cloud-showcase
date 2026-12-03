import postgres from 'postgres';

export type Sql = postgres.Sql;

export function makeSql(url: string): Sql {
  if (!url) throw new Error('DATABASE_URL no configurada');
  // pooler de Supabase (transaction mode) → prepare:false. Timeouts obligatorios: sin ellos,
  // una conexión zombi (pooler/NAT que mata el socket sin FIN) cuelga toda query para siempre
  // en la lambda caliente (incidente /admin/data 2026-07-06, timeouts de 300s).
  // max_pipeline:1 — el default (100) mete varias queries en vuelo por el mismo socket;
  // pgbouncer en transaction mode las puede entremezclar y la conexión queda colgada
  // (incidente vista=resumen 2026-07-06: 6 queries en Promise.all → cuelgue permanente).
  // Es opción real de postgres.js (src/index.js) que su .d.ts no declara: cast necesario.
  return postgres(url, {
    prepare: false, max: 1, ssl: 'require',
    connect_timeout: 10, idle_timeout: 20, max_lifetime: 300, max_pipeline: 1,
  } as postgres.Options<{}>);
}

let _sql: Sql | null = null;
export function db(): Sql {
  if (_sql) return _sql;
  _sql = makeSql(process.env.DATABASE_URL ?? '');
  return _sql;
}

// Descarta la conexión cacheada (p.ej. tras un timeout de query): el siguiente db() reconecta.
export function resetSql(): void {
  const viejo = _sql;
  _sql = null;
  if (viejo) void viejo.end({ timeout: 1 }).catch(() => {});
}
