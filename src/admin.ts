// [showcase excerpt] Operator panel back end: auth, a few representative read-only views and
// the view dispatcher. Views over licensing tables, the compliance view and manual code
// issuance are omitted.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Sql } from './db.js';

// Compara token en tiempo constante. Hashea ambos lados para tolerar longitudes distintas
// (timingSafeEqual exige buffers del mismo tamaño). Fail-closed si `expected` está vacío.
export function tokenValido(provided: string, expected: string): boolean {
  if (!expected) return false;
  const a = createHash('sha256').update(String(provided)).digest();
  const b = createHash('sha256').update(String(expected)).digest();
  return timingSafeEqual(a, b);
}

// Operadores del panel con token PROPIO, además del ADMIN_TOKEN del propietario:
// ADMIN_USUARIOS="nombre:sha256hex,otro:sha256hex". En el entorno vive el HASH del token,
// nunca el token, así que leer las variables de Vercel no da acceso. Revocar a uno es
// quitar su entrada, sin rotar el token de nadie más. Una entrada mal formada se
// descarta: una configuración rota nunca abre acceso. `propietario` está reservado.
const NOMBRE_ADMIN_RE = /^[a-z0-9_-]{1,32}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

export function parseAdminUsuarios(raw: string): { nombre: string; hash: Buffer }[] {
  const out: { nombre: string; hash: Buffer }[] = [];
  for (const entrada of String(raw ?? '').split(',')) {
    const i = entrada.indexOf(':');
    if (i === -1) continue;
    const nombre = entrada.slice(0, i).trim();
    const hash = entrada.slice(i + 1).trim().toLowerCase();
    if (!NOMBRE_ADMIN_RE.test(nombre) || nombre === 'propietario' || !HASH_RE.test(hash)) continue;
    out.push({ nombre, hash: Buffer.from(hash, 'hex') });
  }
  return out;
}

/** Nombre del operador dueño del token, o null si no entra. */
export function resolverAdmin(
  provided: string,
  env: { ADMIN_TOKEN?: string; ADMIN_USUARIOS?: string },
): string | null {
  if (!provided) return null;
  if (tokenValido(provided, env.ADMIN_TOKEN ?? '')) return 'propietario';
  const digest = createHash('sha256').update(String(provided)).digest();
  let quien: string | null = null;
  for (const u of parseAdminUsuarios(env.ADMIN_USUARIOS ?? '')) {
    if (timingSafeEqual(digest, u.hash) && quien === null) quien = u.nombre;
  }
  return quien;
}

// La operación es en México. Antes `hoy` salía de toISOString() (UTC): de 18:00 a
// 24:00 hora local el UTC ya había rodado al día siguiente, así que los KPIs "hoy"
// se reiniciaban a media tarde y tiraban toda la jornada. Debe empatar con el
// `at time zone 'America/Mexico_City'` de las consultas.
export const TZ = 'America/Mexico_City';

/** Fecha YYYY-MM-DD del día en curso en hora de México. */
export function hoyMexico(now: Date = new Date()): string {
  return now.toLocaleDateString('en-CA', { timeZone: TZ });
}

export interface ParamsAdmin { fp?: string; endpoint?: string; limit?: number; key_id?: string; dominio?: string; dias?: number; solo_fallos?: unknown; id?: string }

/**
 * Ejecuta las consultas EN SERIE, nunca con Promise.all.
 *
 * `makeSql` usa max:1 (una conexión) contra pgbouncer en transaction mode. Varias queries
 * en vuelo sobre ese único socket se entremezclan y la conexión se cuelga — ver la nota de
 * `db.ts`. `max_pipeline:1` bajó la frecuencia pero no quitó la causa: en producción las
 * vistas multi-query (resumen 11, trafico_web 6, embudo 5) seguían colgándose ~50% de las
 * veces y muriendo en el timeout de 25s, mientras los endpoints de UNA query (/descarga,
 * /auditor, /trial) nunca fallaron — 10 concurrentes en <0.75s.
 *
 * Serializar cuesta un round-trip por query (~70ms a us-west-2) y elimina la clase entera.
 */
async function enSerie<T>(tareas: Array<() => Promise<T>>): Promise<T[]> {
  const out: T[] = [];
  for (const t of tareas) out.push(await t());
  return out;
}

async function errores(sql: Sql) {
  const [worker, ia] = await enSerie([
    () => sql`select ts, endpoint, fp, status, meta from worker_eventos
        where ok=false order by ts desc limit 100`,
    () => sql`select id, tipo, fp, rfc, error, updated_at from auditorias
        where status='error' order by updated_at desc limit 100`,
  ]);
  return { worker, ia };
}

// Bitácora de contenido de IA (tabla ia_consultas, migración 0016). Una sola query, como
// exige la guarda de concurrencia: nada de Promise.all sobre la conexión con max:1.
// `pregunta` va recortada en la lista; el texto completo vive en la vista de detalle.
async function iaConsultas(sql: Sql, params: ParamsAdmin) {
  const limit = Math.min(Math.max(Number(params.limit ?? 200), 1), 500);
  const dias = Math.min(Math.max(Number(params.dias ?? 30), 1), 30);   // la purga borra a los 30
  const soloFallos = params.solo_fallos === true || String(params.solo_fallos) === '1';
  const fp = params.fp ?? null;
  return sql`
    select c.id, c.ts, c.fp, c.rfc, c.endpoint, c.fase, c.intent,
           left(coalesce(c.pregunta,''), 160) as pregunta,
           c.filas_n, c.proveedor, c.modelo, c.tokens, c.ok, c.status, c.ms,
           left(coalesce(c.error,''), 160) as error,
           i.empresa_nombre
    from ia_consultas c
    left join installs i on i.fp = c.fp
    where c.ts >= now() - (${dias} || ' days')::interval
      and (${fp}::text is null or c.fp = ${fp})
      and (${soloFallos} = false or c.ok = false)
    order by c.ts desc limit ${limit}`;
}

// Detalle: aquí sí van los textos completos y la muestra de filas.
async function iaConsulta(sql: Sql, id: string) {
  const filas = await sql`
    select c.*, i.empresa_nombre from ia_consultas c
    left join installs i on i.fp = c.fp
    where c.id = ${Number(id)}`;
  if (!filas[0]) throw new Error('consulta no encontrada');
  return filas[0];
}

async function descargas(sql: Sql) {
  // Columnas según 0002_descargas.sql (usos_max/descargas/creado_en NO existen).
  return sql`select id, codigo, tipo, estado, usos, nota, last_used_at, created_at
             from descarga_codigos order by created_at desc limit 100`;
}

// ── Dominio B: LANDING / VISITANTES (analítica web) ──────────────────────────
// Agregados de landing_eventos de los últimos 30 días para el tab de tráfico.
async function traficoWeb(sql: Sql) {
  const [serie, paginas, referrers, utm, paises, dispositivos] = await enSerie([
    () => sql`select ts::date as dia, count(*)::int as visitas, count(distinct session)::int as unicos
        from landing_eventos where evento='pageview' and ts >= now() - interval '30 days'
        group by dia order by dia`,
    () => sql`select path, count(*)::int as n from landing_eventos
        where evento='pageview' and ts >= now() - interval '30 days' group by path order by n desc limit 20`,
    () => sql`select coalesce(nullif(referrer,''),'(directo)') as referrer, count(*)::int as n from landing_eventos
        where evento='pageview' and ts >= now() - interval '30 days' group by referrer order by n desc limit 20`,
    () => sql`select coalesce(nullif(utm_source,''),'(sin utm)') as utm_source, count(*)::int as n from landing_eventos
        where evento='pageview' and ts >= now() - interval '30 days' group by utm_source order by n desc limit 20`,
    () => sql`select coalesce(nullif(country,''),'?') as country, count(*)::int as n from landing_eventos
        where evento='pageview' and ts >= now() - interval '30 days' group by country order by n desc limit 20`,
    () => sql`select coalesce(nullif(device,''),'?') as device, count(*)::int as n from landing_eventos
        where evento='pageview' and ts >= now() - interval '30 days' group by device order by n desc`,
  ]);
  return { serie, paginas, referrers, utm, paises, dispositivos };
}

export async function datosAdmin(
  sql: Sql,
  vista: string,
  params: ParamsAdmin = {},
  hoy: string = hoyMexico(),
): Promise<unknown> {
  void hoy; // usado por las vistas de KPIs del original (omitidas en este extracto)
  switch (vista) {
    case 'trafico_web': return traficoWeb(sql);
    case 'ia_consultas': return iaConsultas(sql, params);
    case 'ia_consulta':
      if (!params.id) throw new Error('id requerido');
      return iaConsulta(sql, params.id);
    case 'errores': return errores(sql);
    case 'descargas': return descargas(sql);
    default: throw new Error('vista invalida');
  }
}
