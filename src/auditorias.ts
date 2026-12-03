import type { Sql } from './db.js';

export async function crearJob(sql: Sql, rfc: string, fp: string, contexto: object): Promise<string> {
  const rows = await sql<{ id: string }[]>`insert into auditorias (rfc, fp, contexto)
    values (${rfc}, ${fp}, ${JSON.stringify(contexto)}::jsonb) returning id`;
  return rows[0].id;
}

/**
 * Encola un job de CHAT del auditor (tipo='chat'). Reusa la tabla `auditorias` y su webhook de
 * Supabase; el worker distingue por `tipo` y corre iaChat con el hilo `mensajes`. El resultado
 * ({respuesta, uso}) se escribe en `resultado` y el cliente lo sondea por GET /auditor/{id}.
 */
export async function crearJobChat(sql: Sql, rfc: string, fp: string, contexto: object, mensajes: unknown[]): Promise<string> {
  const rows = await sql<{ id: string }[]>`insert into auditorias (rfc, fp, tipo, contexto, mensajes)
    values (${rfc}, ${fp}, 'chat', ${JSON.stringify(contexto)}::jsonb, ${JSON.stringify(mensajes)}::jsonb) returning id`;
  return rows[0].id;
}

/**
 * Encola un job de DBCHAT (fase A: tipo='dbchat_sql' o fase B: tipo='dbchat_answer').
 * El contexto guarda el payload completo de la fase (esquema+mensajes para A; esquema+pregunta+sql+filas para B).
 * El webhook de Supabase dispara al worker, que corre iaDbchatSql/iaDbchatAnswer y escribe el resultado.
 */
export async function crearJobDbchat(sql: Sql, rfc: string, fp: string, tipo: string, contexto: object): Promise<string> {
  const rows = await sql<{ id: string }[]>`insert into auditorias (rfc, fp, tipo, contexto)
    values (${rfc}, ${fp}, ${tipo}, ${JSON.stringify(contexto)}::jsonb) returning id`;
  return rows[0].id;
}

export async function leerJob(sql: Sql, jobId: string) {
  const rows = await sql<{ status: string; resultado: object | null; error: string | null }[]>`
    select status, resultado, error from auditorias where id = ${jobId}`;
  return rows[0] ?? null;
}
