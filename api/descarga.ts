import { db } from '../src/db.js';
import { readJson, ipClienteDeRequest, claveIpLimite } from '../src/http.js';
import { crearRateLimiter } from '../src/ratelimit.js';
import { registrarEvento } from '../src/eventos.js';
import { rutaDescarga, rutaDescargaInstalador } from '../src/rutas.js';
import { metaDescargaInstalador, sembrarGeoIp } from '../src/descarga_rastreo.js';

export const config = { runtime: 'nodejs' };

// El landing (sitio público) llama este endpoint desde otro origen → CORS.
const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

function res(code: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: code,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS },
  });
}

export async function OPTIONS(): Promise<Response> {
  return new Response(null, { status: 204, headers: CORS });
}

// El instalador pequeño (launcher) llama /descarga/instalador sin código ni sesión: el
// límite por IP es la única barrera. En memoria por instancia (mismo precedente que /trial).
// Vive aquí y no en api/descarga/instalador.ts: el plan Hobby topa en 12 funciones por deployment
// (vercel.json reescribe /descarga/instalador a /api/descarga?ruta=instalador).
const limitadorInstalador = crearRateLimiter(20, 600_000);

async function postInstalador(req: Request): Promise<Response> {
  const t0 = Date.now();
  if (!limitadorInstalador.permitir(`instalador-ip:${claveIpLimite(ipClienteDeRequest(req))}`)) {
    return res(429, { ok: false, error: 'Demasiados intentos. Espera unos minutos.' });
  }
  const input = await readJson(req);
  const r = await rutaDescargaInstalador(input);
  // ip/ua/geo/origen van SOLO a la BD (RLS cerrada); nunca a la respuesta ni al log.
  const meta = metaDescargaInstalador(req, input);
  // Se espera el evento: en Vercel una promesa suelta se pierde al devolver la respuesta
  // y el embudo se quedaba sin fila. registrarEvento ya traga sus errores; el try cubre
  // db() (sin DATABASE_URL lanza al construirse) para que la respuesta de la ruta no cambie.
  try {
    const sql = db();
    await Promise.all([
      registrarEvento(sql, {
        endpoint: 'descarga_instalador', status: r.code, ok: r.code === 200, ms: Date.now() - t0,
        meta: { ...meta },
      }),
      sembrarGeoIp(sql, meta),
    ]);
  } catch (err) {
    console.error(`descarga_instalador: no se registro el evento: ${err}`);
  }
  return res(r.code, r.body);
}

export async function POST(req: Request): Promise<Response> {
  if (new URL(req.url).searchParams.get('ruta') === 'instalador') return postInstalador(req);
  const r = await rutaDescarga(db(), await readJson(req));
  return res(r.code, r.body);
}
