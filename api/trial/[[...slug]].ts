import { db } from '../../src/db.js';
import { readJson, ipClienteDeRequest, claveIpLimite } from '../../src/http.js';
import { rutaTrialRegistro, rutaTrialVerificar } from '../../src/rutas.js';
import { crearRateLimiter } from '../../src/ratelimit.js';
import { paginaVerificacionTrial } from '../../src/correo.js';

export const config = { runtime: 'nodejs' };

// M1: rutaTrialRegistro manda un correo en CADA POST, así que sin tope es
// email-bombing a una víctima + abuso de cuota de Resend. Límite por correo y por
// IP. Nota: en serverless el límite es por instancia (se resetea en cold start);
// es defensa en profundidad, no un límite global duro.
const limitadorTrial = crearRateLimiter(5, 600_000);

const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, GET, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

function sub(pathname: string): string {
  const segs = pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  const i = segs.lastIndexOf('trial');
  const rest = i === -1 ? [] : segs.slice(i + 1);
  return rest[0] ?? '';
}

function json(code: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: code,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS },
  });
}

function paginaVerif(ok: boolean): Response {
  const { status, html } = paginaVerificacionTrial(ok);
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

export async function OPTIONS(): Promise<Response> {
  return new Response(null, { status: 204, headers: CORS });
}

export async function POST(req: Request): Promise<Response> {
  if (sub(new URL(req.url).pathname) !== 'registro') return json(404, { ok: false, error: 'ruta no encontrada' });
  const input = await readJson(req);
  // Por el proxy de la landing, la IP del visitante viene firmada (ver ipClienteDeRequest);
  // sin eso todos los visitantes compartían el cubo de la IP de salida de la landing.
  const ip = ipClienteDeRequest(req);
  const email = typeof input.email === 'string' ? input.email.toLowerCase().trim() : '';
  if (!limitadorTrial.permitir(`trial-reg:${email}`) || !limitadorTrial.permitir(`trial-reg-ip:${claveIpLimite(ip)}`)) {
    return json(429, { ok: false, error: 'Demasiadas solicitudes. Intenta más tarde.' });
  }
  const r = await rutaTrialRegistro(db(), input);
  return json(r.code, r.body);
}

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (sub(url.pathname) !== 'verificar') return json(404, { ok: false, error: 'ruta no encontrada' });
  const r = await rutaTrialVerificar(db(), url.searchParams.get('token') ?? '');
  return paginaVerif(r.verificado);
}
