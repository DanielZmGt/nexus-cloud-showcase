import { isIP } from 'node:net';
import { secretoValido } from './worker_gate.js';

export function jsonResponse(code: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: code,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

// M1/L5: la ip del cliente NUNCA sale del extremo izquierdo de x-forwarded-for
// (lo pone el cliente, spoofeable). El hop confiable es el que agrega el proxy de
// la plataforma: x-real-ip (Vercel/Railway) o el extremo DERECHO de x-forwarded-for.
export function ipConfiableDeXff(xff?: string | null, xReal?: string | null): string {
  const real = (xReal ?? '').trim();
  if (real) return real;
  const partes = (xff ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return partes.length ? partes[partes.length - 1] : '';
}

// Clave de rate-limit por IP. Un cliente IPv6 recibe un /64 entero (o más) de su proveedor, así
// que limitar por la dirección completa (/128) se esquiva rotando direcciones dentro de su propio
// prefijo: cada request estrena cubo. Para la CLAVE del límite, IPv6 se recorta a su /64 y la
// IPv4 mapeada (::ffff:a.b.c.d) se vuelve la IPv4, para que el mismo cliente no tenga dos cubos.
// SOLO para claves de límite: lo que se guarda (installs.ip, worker_eventos.meta.ip) es la
// dirección completa. Lo que no es una IP se devuelve tal cual (p. ej. 'no-ip').
export function claveIpLimite(ip: string): string {
  const crudo = ip.trim();
  const sinZona = crudo.split('%')[0];
  const fam = isIP(sinZona);
  if (fam === 4) return sinZona;
  if (fam !== 6) return crudo;
  const grupos = expandirIpv6(sinZona.toLowerCase());
  const mapeada = grupos.slice(0, 5).every((g) => g === 0) && grupos[5] === 0xffff;
  if (mapeada) {
    return [grupos[6] >> 8, grupos[6] & 0xff, grupos[7] >> 8, grupos[7] & 0xff].join('.');
  }
  return grupos.slice(0, 4).map((g) => g.toString(16)).join(':') + '::/64';
}

/** Los 8 grupos de 16 bits de una IPv6 ya validada por isIP (admite '::' y cola IPv4). */
function expandirIpv6(ip: string): number[] {
  let txt = ip;
  const cola4 = txt.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (cola4) {
    const [a, b, c, d] = cola4.slice(1).map(Number);
    txt = txt.slice(0, cola4.index) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  const [izq, der] = txt.includes('::') ? txt.split('::') : [txt, null];
  const parte = (t: string) => (t ? t.split(':').map((h) => parseInt(h, 16)) : []);
  const a = parte(izq);
  if (der === null) return a;
  const b = parte(der);
  return [...a, ...new Array(8 - a.length - b.length).fill(0), ...b];
}

// Cuando la petición llega por el proxy /api-op de la landing, el hop confiable de arriba es la
// IP de salida de la función de la landing, no la del visitante: todos los visitantes caían en el
// mismo cubo del rate-limit de /trial/registro. La landing manda la IP real del visitante en
// `x-nexus-ip-cliente`, firmada con `x-nexus-proxy-secreto`. Se honra SOLO si el secreto calza
// con OPERADOR_PROXY_SECRET (comparación en tiempo constante, falla cerrado con la variable
// vacía) y el valor es una IP. Ese secreto no autoriza nada más: es distinto de OPERADOR_TOKEN.
export const CABECERA_IP_CLIENTE = 'x-nexus-ip-cliente';
export const CABECERA_PROXY_SECRETO = 'x-nexus-proxy-secreto';

// Un secreto corto se adivina, y adivinarlo deja falsificar la IP de cualquier visitante (y con
// eso esquivar el rate-limit por IP). Menos de 32 caracteres = como si no estuviera: falla
// cerrado, la cabecera se ignora, y se avisa UNA vez por proceso para que no pase en silencio.
export const PROXY_SECRET_MIN = 32;
let avisoSecretoCorto = false;

function secretoProxyUsable(secreto: string | undefined): string | null {
  if (!secreto) return null;
  if (secreto.length < PROXY_SECRET_MIN) {
    if (!avisoSecretoCorto) {
      avisoSecretoCorto = true;
      console.warn(`[http] OPERADOR_PROXY_SECRET tiene ${secreto.length} caracteres (< ${PROXY_SECRET_MIN}): se ignora `
        + `y ${CABECERA_IP_CLIENTE} no se honra. Usa >= 32 bytes aleatorios, mismo valor en la landing.`);
    }
    return null;
  }
  return secreto;
}

/** IP del visitante que reenvía la landing, o null si no viene firmada con el secreto. */
export function ipDeProxyLanding(req: Request, secretoCrudo: string | undefined = process.env.OPERADOR_PROXY_SECRET): string | null {
  const secreto = secretoProxyUsable(secretoCrudo);
  if (!secreto) return null;
  if (!secretoValido(req.headers.get(CABECERA_PROXY_SECRETO) ?? undefined, secreto)) return null;
  const ip = (req.headers.get(CABECERA_IP_CLIENTE) ?? '').trim();
  return isIP(ip) ? ip : null;
}

// Junto con la IP, la landing reenvía el user agent y la geo que Vercel le calculó al visitante
// (x-vercel-ip-country/city, la city URI-encoded tal cual para que la cabecera siga siendo ASCII).
// Mismo candado: solo cuentan si viajan con el secreto válido. Sin ellas, una petición que llega
// por /api-op queda con el UA y la geo de la función de la landing, que no describen a nadie.
export const CABECERA_UA_CLIENTE = 'x-nexus-ua-cliente';
export const CABECERA_PAIS_CLIENTE = 'x-nexus-pais-cliente';
export const CABECERA_CIUDAD_CLIENTE = 'x-nexus-ciudad-cliente';
export const MAX_UA = 256;

const decUri = (v: string) => { try { return decodeURIComponent(v); } catch { return v; } };

export interface ClienteLanding { ip: string; ua: string; country: string; city: string }

/** IP, UA y geo del visitante que reenvía la landing, o null si no vienen firmados. */
export function clienteDeProxyLanding(req: Request, secreto: string | undefined = process.env.OPERADOR_PROXY_SECRET): ClienteLanding | null {
  const ip = ipDeProxyLanding(req, secreto);
  if (!ip) return null;
  const h = (n: string, max: number) => (req.headers.get(n) ?? '').trim().slice(0, max);
  return {
    ip,
    ua: h(CABECERA_UA_CLIENTE, MAX_UA),
    country: h(CABECERA_PAIS_CLIENTE, 8),
    city: decUri(h(CABECERA_CIUDAD_CLIENTE, 256)).slice(0, 128),
  };
}

/** IP del cliente: la del proxy de la landing si viene firmada; si no, el hop confiable. */
export function ipClienteDeRequest(req: Request, secreto: string | undefined = process.env.OPERADOR_PROXY_SECRET): string {
  return ipDeProxyLanding(req, secreto)
    ?? ipConfiableDeXff(req.headers.get('x-forwarded-for'), req.headers.get('x-real-ip'));
}

// Geo del visitante según Vercel. La city viene URI-encoded (p.ej. Culiac%C3%A1n);
// si el decode falla se conserva el valor crudo. La ip sale del hop confiable
// (ver ipConfiableDeXff), no del extremo izquierdo spoofeable. Si la petición viene por el
// proxy de la landing, `x-vercel-ip-city/country` describen la función de la landing y no al
// visitante: se usa la geo que la landing reenvía firmada, y si no la manda (landing anterior a
// este cambio) city/country van vacíos (no se sabe) en vez de una ciudad que se lee como dato.
export function geoDeHeaders(req: Request, secreto: string | undefined = process.env.OPERADOR_PROXY_SECRET): { ip: string; city: string; country: string } {
  const proxy = clienteDeProxyLanding(req, secreto);
  if (proxy) return { ip: proxy.ip, city: proxy.city, country: proxy.country };
  return {
    ip: ipConfiableDeXff(req.headers.get('x-forwarded-for'), req.headers.get('x-real-ip')),
    city: decUri(req.headers.get('x-vercel-ip-city') ?? ''),
    country: decUri(req.headers.get('x-vercel-ip-country') ?? ''),
  };
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const v = await req.json();
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
