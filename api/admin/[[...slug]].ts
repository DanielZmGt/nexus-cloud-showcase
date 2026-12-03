import { makeSql, type Sql } from '../../src/db.js';
import { jsonResponse } from '../../src/http.js';
import { resolverAdmin, datosAdmin, type ParamsAdmin } from '../../src/admin.js';
import { paginaAdminHtml } from '../../src/admin_html.js';
import { logsRailway } from '../../src/railway.js';

// Router consolidado de /admin/* (una sola función serverless en vez de cuatro,
// por el límite de 12 del plan Hobby). Rutea por sufijo del path:
//   GET  /admin          → HTML del panel
//   GET  /admin/data     → datos (JSON) con carrera de 25s→504
//   GET  /admin/railway  → logs de Railway (opcional)
//   POST /admin/emitir   → (omitido en este extracto)
// maxDuration 30: cota dura si la DB cuelga (mismo criterio que antes).
export const config = { runtime: 'nodejs', maxDuration: 30 };

function bearer(req: Request): string {
  const h = req.headers.get('authorization') ?? '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}
// Quién entra: 'propietario' (ADMIN_TOKEN) o el nombre de una entrada de ADMIN_USUARIOS.
function operador(req: Request): string | null {
  return resolverAdmin(bearer(req), process.env);
}
function autorizado(req: Request): boolean {
  return operador(req) !== null;
}
function sub(pathname: string): string {
  const segs = pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  const i = segs.lastIndexOf('admin');
  const rest = i === -1 ? [] : segs.slice(i + 1);
  return rest[0] ?? '';           // '' | 'index' | 'data' | 'railway' | 'emitir'
}

const TIMEOUT = Symbol('timeout');
const esperar = (ms: number) => new Promise<typeof TIMEOUT>(res => {
  const t = setTimeout(() => res(TIMEOUT), ms);
  (t as unknown as { unref?: () => void }).unref?.();
});

const cache = new Map<string, { data: any, ts: number }>();
const CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes

// Conexión EFÍMERA por request, en vez del singleton db().
//
// db() cachea el cliente en scope de módulo y `max:1` lo reduce a UN socket, compartido por
// todos los requests concurrentes que el lambda atienda. El camino del timeout llamaba a
// resetSql(), que hace end({timeout:1}) — o sea DESTRUYE ese socket — y con él las queries en
// vuelo de los OTROS requests, que morían con `write CONNECTION_DESTROYED`.
//
// Incidente 2026-08-08: abrir el panel en frío disparaba 5 XHR a la vez; resumen agotaba sus
// 25s, llamaba a resetSql(), y instalaciones/geo/actividad morían en el MISMO instante (504 +
// tres 400). Los timeouts de db.ts (idle_timeout/max_lifetime) no ayudan aquí: Vercel congela
// el proceso entre invocaciones, así que esos timers no corren y el socket llega muerto.
//
// Con una conexión por request no hay nada compartido que destruir ni nada cacheado que se
// quede zombi. Cuesta un handshake por request (~100-300ms), irrelevante en un panel interno.
const sqlEfimero = (): Sql => makeSql(process.env.DATABASE_URL ?? '');

type DataDeps = { datosFn?: typeof datosAdmin; timeoutMs?: number; sqlFn?: () => Sql };

export async function GET(req: Request, deps: DataDeps = {}): Promise<Response> {
  const s = sub(new URL(req.url).pathname);

  if (s === 'data') {
    if (!autorizado(req)) return jsonResponse(401, { ok: false, error: 'no autorizado' });
    const { datosFn = datosAdmin, timeoutMs = 25_000, sqlFn = sqlEfimero } = deps;
    const url = new URL(req.url);
    const params: ParamsAdmin = {
      fp: url.searchParams.get('fp') ?? undefined,
      endpoint: url.searchParams.get('endpoint') ?? undefined,
      limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
      key_id: url.searchParams.get('key_id') ?? undefined,
      dominio: url.searchParams.get('dominio') ?? undefined,
      dias: url.searchParams.has('dias') ? Number(url.searchParams.get('dias')) : undefined,
      solo_fallos: url.searchParams.get('solo_fallos') ?? undefined,
      id: url.searchParams.get('id') ?? undefined,
    };
    const vista = url.searchParams.get('vista') ?? 'resumen';
    const cacheKey = vista + '?' + url.searchParams.toString();
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS) {
      return jsonResponse(200, hit.data);
    }
    
    let sql: Sql | null = null;
    try {
      sql = sqlFn();
      const data = await Promise.race([datosFn(sql, vista, params), esperar(timeoutMs)]);
      if (data === TIMEOUT) return jsonResponse(504, { ok: false, error: 'timeout consultando datos; reintenta' });

      cache.set(cacheKey, { data, ts: Date.now() });

      return jsonResponse(200, data);
    } catch (e) {
      return jsonResponse(400, { ok: false, error: e instanceof Error ? e.message : 'error' });
    } finally {
      // Cerrar SIEMPRE, incluido el camino del timeout: la query colgada sigue viva sobre
      // este socket y hay que soltarlo. Es nuestro, así que nadie más se ve afectado.
      if (sql) void sql.end({ timeout: 1 }).catch(() => {});
    }
  }

  if (s === 'railway') {
    if (!autorizado(req)) return jsonResponse(401, { ok: false, error: 'no autorizado' });
    const token = process.env.RAILWAY_TOKEN ?? '';
    const serviceId = process.env.RAILWAY_SERVICE_ID ?? '';
    if (!token || !serviceId) return jsonResponse(503, { ok: false, error: 'Railway no configurado' });
    const logs = await logsRailway(token, serviceId, 200);
    return jsonResponse(200, logs);
  }

  // '' o 'index' → HTML del panel (no requiere token; el token se pide al cargar datos).
  const railway = !!process.env.RAILWAY_TOKEN;
  return new Response(paginaAdminHtml(railway), {
    status: 200, headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

// [showcase excerpt] POST /admin/emitir (manual issuance of activation/download codes) is
// part of the licensing subsystem and is omitted.
