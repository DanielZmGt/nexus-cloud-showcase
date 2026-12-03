import type { Sql } from '../src/db.js';
import { registrarUso as registrarUsoReal } from '../src/quota.js';
import { registrarEvento as registrarEventoReal, type EventoWorker } from '../src/eventos.js';
import { registrarConsulta as registrarConsultaReal, preguntaDeMensajes, type ConsultaIA } from '../src/ia_consultas.js';
import { iaAuditar, iaChat, iaDbchatSql, iaDbchatAnswer, type LlamarIA } from './ia.js';

/**
 * Camino del WEBHOOK de Supabase: una fila nueva en `auditorias` dispara al worker, que corre la
 * IA y escribe `resultado`. Vive aparte de worker/server.ts porque ese archivo levanta el servidor
 * y abre la base en el top-level, y por eso nada de lo que hay ahí se puede probar por conducta:
 * los candados de server.ts son de fuente. Lo de aquí sí se prueba con un `sql` y un `llamar`
 * falsos (tests/worker_jobs.test.ts).
 *
 * Cada job deja DOS rastros, y son cosas distintas a propósito: `worker_eventos` (el contacto:
 * status, ms) y `ia_consultas` (el contenido: pregunta, SQL, respuesta), que se purga a los 30
 * días. Antes el camino asíncrono solo dejaba el primero, así que de un chat por webhook no
 * quedaba ni la pregunta.
 */
export interface JobDeps {
  registrarUso?: (sql: Sql, rfc: string, fp: string, tokens: number) => Promise<void>;
  registrarEvento?: (sql: Sql, ev: EventoWorker) => Promise<void>;
  registrarConsulta?: (sql: Sql, c: ConsultaIA) => Promise<void>;
  /** Reloj en ms. Inyectable para que el test mida `ms` sin depender del tiempo real. */
  ahora?: () => number;
}

// `contexto`/`mensajes` pueden llegar como objeto jsonb O como string JSON (el insert los guardaba
// doble-codificados con ${JSON.stringify(x)}::jsonb → jsonb 'string' escalar).
const parseJ = (v: any, fb: any) => {
  if (typeof v === 'string') { try { return JSON.parse(v); } catch { return fb; } }
  return v ?? fb;
};

/**
 * Lanza si la base truena al guardar el resultado: el job queda `pending` y el webhook lo
 * reintenta. Los dos registros de telemetría van DESPUÉS del guardado y son fire-and-forget,
 * así que un reintento solo vuelve a registrar si el intento anterior no llegó a registrar.
 */
export async function procesarJob(sql: Sql, rec: any, llamar: LlamarIA, deps: JobDeps = {}): Promise<void> {
  const registrarUso = deps.registrarUso ?? registrarUsoReal;
  const registrarEvento = deps.registrarEvento ?? registrarEventoReal;
  const registrarConsulta = deps.registrarConsulta ?? registrarConsultaReal;
  const ahora = deps.ahora ?? Date.now;
  const t0 = ahora();

  const ctx: any = parseJ(rec.contexto, {});
  const msgsRec: any[] = (() => { const m = parseJ(rec.mensajes, []); return Array.isArray(m) ? m : []; })();
  const quien = { fp: rec.fp ?? null, rfc: rec.rfc ?? null };

  // Cierre común de los cuatro tipos. `tokens` solo cuando hubo respuesta: los caminos de falla
  // de ia.ts devuelven `tokens: 0`, que no es "cero tokens" sino "no sé", y un 0 en la bitácora
  // se lee como dato. Mismo criterio que las rutas síncronas, cuyo cuerpo de error no trae `uso`.
  const cerrar = async (endpoint: string, r: { ok: boolean; tokens: number; error: string | null },
                        consulta: Omit<ConsultaIA, 'endpoint' | 'ok' | 'status' | 'error' | 'tokens' | 'ms'>,
                        resultado: object) => {
    if (r.ok) {
      await sql`update auditorias set status='done', resultado=${JSON.stringify(resultado)}::jsonb, tokens=${r.tokens}, updated_at=now() where id=${rec.id}`;
      await registrarUso(sql, rec.rfc, rec.fp, r.tokens);
    } else {
      await sql`update auditorias set status='error', error=${r.error}, updated_at=now() where id=${rec.id}`;
    }
    const ms = ahora() - t0;
    const status = r.ok ? 200 : 500;
    void registrarEvento(sql, { endpoint, ...quien, ok: r.ok, status, ms, meta: r.ok ? { tokens: r.tokens } : { error: r.error } });
    void registrarConsulta(sql, {
      endpoint, ...quien, ...consulta,
      tokens: r.ok ? r.tokens : null, ok: r.ok, status, error: r.error, ms,
    });
  };

  // Chat conversacional: corre iaChat con el hilo y guarda {respuesta, uso} en `resultado`;
  // el cliente lo sondea por GET /auditor/{id}.
  if (rec.tipo === 'chat') {
    const c = await iaChat(ctx, msgsRec, llamar);
    await cerrar('ia_chat', c, { pregunta: preguntaDeMensajes(msgsRec), respuesta: c.respuesta },
      { respuesta: c.respuesta, uso: { tokens: c.tokens } });
    return;
  }
  // Fase A dbchat: genera el SELECT de solo lectura (el cliente lo valida y lo corre, no el worker).
  if (rec.tipo === 'dbchat_sql') {
    const mensajes = Array.isArray(ctx.mensajes) ? ctx.mensajes : [];
    const c = await iaDbchatSql(ctx.esquema ?? {}, mensajes, llamar);
    await cerrar('ia_dbchat_sql', c, { pregunta: preguntaDeMensajes(mensajes), sql_generado: c.sql },
      { sql: c.sql, uso: { tokens: c.tokens } });
    return;
  }
  // Fase B dbchat: redacta respuesta en lenguaje natural. De las filas solo se guarda la muestra
  // recortada que ya guarda la ruta síncrona (`muestraFilas`), nunca el esquema.
  if (rec.tipo === 'dbchat_answer') {
    const filas = Array.isArray(ctx.filas) ? ctx.filas : [];
    const c = await iaDbchatAnswer(ctx.esquema ?? {}, ctx.pregunta ?? '', ctx.sql ?? '', filas, llamar);
    await cerrar('ia_dbchat_answer', c,
      { pregunta: ctx.pregunta ?? null, sql_generado: ctx.sql ?? null, filas, respuesta: c.respuesta },
      { respuesta: c.respuesta, uso: { tokens: c.tokens } });
    return;
  }
  // Default: auditoría one-shot. El `contexto` (los libros del cliente) no se guarda en la
  // bitácora; el resumen sí, igual que la respuesta de un chat.
  const r = await iaAuditar(ctx, llamar);
  await cerrar('ia_audit', r, { respuesta: r.resumen },
    { hallazgos: r.hallazgos, resumen: r.resumen, uso: { tokens: r.tokens } });
}
