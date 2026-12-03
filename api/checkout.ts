import { readJson } from '../src/http.js';
import { crearCheckout } from '../src/stripe.js';

export const config = { runtime: 'nodejs' };

// El landing (sitio público) llama este endpoint (directo o vía su proxy /api-op) → CORS.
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

function bearer(req: Request): string {
  const h = req.headers.get('authorization') ?? '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}

export async function OPTIONS(): Promise<Response> {
  return new Response(null, { status: 204, headers: CORS });
}

export async function POST(req: Request): Promise<Response> {
  // El bearer solo importa para pos_asistente_ia (ver crearCheckout / I4): los
  // productos de pago único siguen sin exigirlo, así que esto no rompe el flujo
  // abierto de /api-op/checkout para esos.
  const r = await crearCheckout(await readJson(req), undefined, bearer(req));
  return res(r.code, r.body);
}
