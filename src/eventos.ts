import type { Sql } from './db.js';

export interface EventoWorker {
  endpoint: string;
  fp?: string | null;
  key_id?: string | null;
  rfc?: string | null;
  status?: number | null;
  ok?: boolean | null;
  ms?: number | null;
  meta?: Record<string, unknown> | null;
}

// [showcase excerpt] helpers used only by the licensing routes are omitted here.

// Log durable de un contacto con el worker. Tolerante a fallos: nunca lanza (se llama
// fire-and-forget desde worker/server.ts, no debe romper la ruta ni sumar latencia crítica).
export async function registrarEvento(sql: Sql, ev: EventoWorker): Promise<void> {
  try {
    await sql`insert into worker_eventos (endpoint, fp, key_id, rfc, status, ok, ms, meta)
      values (${ev.endpoint}, ${ev.fp ?? null}, ${ev.key_id ?? null}, ${ev.rfc ?? null},
              ${ev.status ?? null}, ${ev.ok ?? null}, ${ev.ms ?? null}, ${sql.json(ev.meta ?? {} as any)})`;
  } catch {
    return;
  }
}
