// [showcase excerpt] Railway worker (plain node:http). The licensing routes (activation,
// key/blob issuance, provisioning, license-gated update checks) and the remote-access tunnel
// routes are omitted; what remains is the AI routes, the analytics beacon and the Supabase
// webhook job path.
import { createServer } from 'node:http';
import Anthropic from '@anthropic-ai/sdk';
import { makeSql } from '../src/db.js';
import { procesarJob } from './jobs.js';
import { rutaFactura, rutaAuditorChatSync, rutaDbchatSqlSync, rutaDbchatAnswerSync } from '../src/rutas.js';
import { rutaPosAsistente } from '../src/pos_asistente.js';
import { crearRateLimiter } from '../src/ratelimit.js';
import { ipConfiableDeXff, claveIpLimite } from '../src/http.js';
import { registrarEvento as regEv } from '../src/eventos.js';
import { registrarConsulta, preguntaDeMensajes } from '../src/ia_consultas.js';
import { rutaTrack } from '../src/track.js';
import { resolverGeo } from '../src/geoip.js';
import { esRutaConocida, secretoValido } from '../src/worker_gate.js';
import { llamarNvidia } from './nvidia.js';

const sql = makeSql(process.env.DATABASE_URL ?? '');
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY ?? '' });
const llamar = async (payload: any) => {
  try {
    const resNvidia = await llamarNvidia(payload);
    if (resNvidia) {
      resNvidia.__proveedor = 'nvidia';
      return resNvidia;
    }
  } catch (e) {
    console.error('[llamar] NVIDIA error:', e);
  }
  console.error('[llamar] NVIDIA falló (retornó null), fallback Anthropic');
  try {
    const resAnthropic = await anthropic.messages.create(payload) as any;
    if (resAnthropic) {
      resAnthropic.__proveedor = 'anthropic';
      resAnthropic.__modelo = typeof payload?.model === 'string' ? payload.model : null;
    }
    return resAnthropic;
  } catch (e) {
    console.error('[llamar] fallback anthropic falló:', (e as any)?.status ?? '', String((e as any)?.message ?? e).slice(0, 200));
    return null;
  }
};

const FACTURA_MAX_BODY = 20 * 1024 * 1024; // 20 MiB (base64 de un archivo de ~10 MB del cliente)

// Beacon del landing: más permisivo (una sesión genera varios pageviews).
const limitadorTrack = crearRateLimiter(120, 300000);
const TRACK_SECRET = process.env.TRACK_SECRET ?? '';

createServer((req, res) => {
  const ruta = (req.url ?? '').split('?')[0].replace(/\/+$/, '');
  // M1/L5: hop confiable, no el extremo izquierdo spoofeable de x-forwarded-for
  // (rotarlo reseteaba todos los límites: brute-force de /canje, enum de /trial).
  const ip = ipConfiableDeXff(
    req.headers['x-forwarded-for'] as string | undefined,
    req.headers['x-real-ip'] as string | undefined,
  ) || null;
  // La clave del límite agrupa IPv6 por /64 (claveIpLimite); `ip` completa sigue yendo a meta y geo.
  const limClave = ip ? claveIpLimite(ip) : 'no-ip';
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  const registrarEvento = (s: any, ev: any) => regEv(s, { ...ev, meta: { ...(ev.meta || {}), ip } });
  if (ip && esRutaConocida(ruta)) void resolverGeo(sql, ip); // fire-and-forget: llena geo_ip para el panel (Dominio A); el tráfico de escáneres no cuenta

  // Beacon de analítica del landing (Dominio B). Lo reenvía /api/track del sitio con el secreto.
  if (ruta === '/track') {
    if (!secretoValido(req.headers['x-track-secret'], TRACK_SECRET)) { res.writeHead(401).end(); return; }
    let body = '';
    req.on('data', (c) => { if (body.length <= 8192) body += c; });
    req.on('end', async () => {
      let input: any = {};
      try { input = JSON.parse(body || '{}'); } catch { input = {}; }
      if (!limitadorTrack.permitir(`track:${typeof input?.session === 'string' ? input.session : limClave}`)) {
        res.writeHead(429).end(); return;
      }
      try {
        const r = await rutaTrack(sql, input);
        res.writeHead(r.code, r.body ? { 'Content-Type': 'application/json' } : undefined)
           .end(r.body ? JSON.stringify(r.body) : undefined);
      } catch { res.writeHead(204).end(); } // la analítica jamás rompe al visitante
    });
    return;
  }

  // Endpoint SÍNCRONO factura→partidas: el cliente PHP llama DIRECTO al worker (sin x-worker-secret;
  // se autentica validando suscripción+cuota server-side dentro de rutaFactura). NO es el webhook.
  if (ruta === '/factura') {
    let body = '';
    req.on('data', (c) => { if (body.length <= FACTURA_MAX_BODY) body += c; });
    req.on('end', async () => {
      const t0 = Date.now();
      if (body.length > FACTURA_MAX_BODY) {
        res.writeHead(413, { 'Content-Type': 'application/json' })
           .end(JSON.stringify({ ok: false, error: 'Archivo demasiado grande' }));
        return;
      }
      let input: any = {};
      try { input = JSON.parse(body || '{}'); } catch { input = {}; }
      try {
        const r = await rutaFactura(sql, llamar, input);
        res.writeHead(r.code, { 'Content-Type': 'application/json' }).end(JSON.stringify(r.body));
        void registrarEvento(sql, { endpoint: 'factura', fp: typeof input?.fp === 'string' ? input.fp : null, rfc: typeof input?.rfc === 'string' ? input.rfc : null, status: r.code, ok: r.code < 400, ms: Date.now() - t0 });
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
           .end(JSON.stringify({ ok: false, error: 'Error interno' }));
        void registrarEvento(sql, { endpoint: 'factura', fp: typeof input?.fp === 'string' ? input.fp : null, rfc: typeof input?.rfc === 'string' ? input.rfc : null, status: 500, ok: false, ms: Date.now() - t0 });
      }
    });
    return;
  }

  if (ruta === '/pos-asistente') {
    let body = '';
    req.on('data', (c) => { if (body.length <= 262144) body += c; });
    req.on('end', async () => {
      const t0 = Date.now();
      if (body.length > 262144) {
        res.writeHead(413, { 'Content-Type': 'application/json' })
           .end(JSON.stringify({ ok: false, error: 'Payload demasiado grande' }));
        return;
      }
      let input: any = {};
      try { input = JSON.parse(body || '{}'); } catch { input = {}; }
      try {
        const r = await rutaPosAsistente(sql, llamar, input);
        res.writeHead(r.code, { 'Content-Type': 'application/json' }).end(JSON.stringify(r.body));
        const fase = typeof input?.fase === 'string' ? input.fase : null;
        void registrarEvento(sql, { endpoint: 'pos_asistente', fp: typeof input?.fp === 'string' ? input.fp : null, status: r.code, ok: r.code < 400, ms: Date.now() - t0, meta: { fase, proveedor: r.proveedor ?? null, modelo: r.modelo ?? null } });
        void registrarConsulta(sql, {
          endpoint: 'pos_asistente', fp: typeof input?.fp === 'string' ? input.fp : null, fase,
          pregunta: input?.pregunta, respuesta: (r.body as any)?.texto, filas: input?.filas,
          // En `clasificar` el cuerpo no trae `texto` sino la intencion elegida; en `narrar`
          // la manda el POS en el payload. Sin las dos mitades el log queda ciego justo en la
          // fase que se depura.
          intent: (r.body as any)?.intent ?? input?.intent ?? null,
          proveedor: r.proveedor ?? null, modelo: r.modelo ?? null, tokens: r.tokens ?? null,
          ok: r.code < 400, status: r.code, error: (r.body as any)?.error, ms: Date.now() - t0,
        });
      } catch (e) {
        console.error('[pos-asistente]', String((e as any)?.message ?? e).slice(0, 200));
        res.writeHead(500, { 'Content-Type': 'application/json' })
           .end(JSON.stringify({ ok: false, error: 'Error interno' }));
        void registrarEvento(sql, { endpoint: 'pos_asistente', fp: typeof input?.fp === 'string' ? input.fp : null, status: 500, ok: false, ms: Date.now() - t0 });
        void registrarConsulta(sql, {
          endpoint: 'pos_asistente', fp: typeof input?.fp === 'string' ? input.fp : null,
          fase: typeof input?.fase === 'string' ? input.fase : null, pregunta: input?.pregunta,
          ok: false, status: 500, error: String((e as any)?.message ?? e), ms: Date.now() - t0,
        });
      }
    });
    return;
  }

  // Rutas síncronas para chats (reemplazan el polling por Supabase).
  if (ruta === '/auditor/chat/sync' || ruta === '/dbchat/sql/sync' || ruta === '/dbchat/answer/sync') {
    let body = '';
    req.on('data', (c) => { if (body.length <= 1024 * 1024) body += c; }); // 1MB max para el chat
    req.on('end', async () => {
      const t0 = Date.now();
      if (body.length > 1024 * 1024) {
        res.writeHead(413, { 'Content-Type': 'application/json' })
           .end(JSON.stringify({ ok: false, error: 'Payload demasiado grande' }));
        return;
      }
      let input: any = {};
      try { input = JSON.parse(body || '{}'); } catch { input = {}; }
      try {
        let r;
        const endpoint_name = ruta.replace(/\//g, '_').substring(1);
        if (ruta === '/auditor/chat/sync') r = await rutaAuditorChatSync(sql, llamar, input);
        else if (ruta === '/dbchat/sql/sync') r = await rutaDbchatSqlSync(sql, llamar, input);
        else r = await rutaDbchatAnswerSync(sql, llamar, input);

        res.writeHead(r.code, { 'Content-Type': 'application/json' }).end(JSON.stringify(r.body));
        void registrarEvento(sql, { endpoint: endpoint_name, fp: typeof input?.fp === 'string' ? input.fp : null, rfc: typeof input?.rfc === 'string' ? input.rfc : null, status: r.code, ok: r.code < 400, ms: Date.now() - t0 });
        // Cada ruta trae la pregunta en un lugar distinto: answer la recibe suelta (junto con el
        // SQL y las filas ya ejecutadas), mientras que sql/chat reciben la conversación completa.
        void registrarConsulta(sql, {
          endpoint: endpoint_name,
          fp: typeof input?.fp === 'string' ? input.fp : null,
          rfc: typeof input?.rfc === 'string' ? input.rfc : null,
          pregunta: ruta === '/dbchat/answer/sync' ? input?.pregunta : preguntaDeMensajes(input?.mensajes),
          // El SQL viene del input en la fase B (ya ejecutado por el cliente) y del body en la fase A.
          sql_generado: ruta === '/dbchat/answer/sync' ? input?.sql : (r.body as any)?.sql,
          respuesta: (r.body as any)?.respuesta,
          filas: input?.filas,
          tokens: (r.body as any)?.uso?.tokens ?? null,
          ok: r.code < 400, status: r.code, error: (r.body as any)?.error, ms: Date.now() - t0,
        });
      } catch (e) {
        const detalle = { msg: String((e as any)?.message ?? e), status: (e as any)?.status ?? (e as any)?.statusCode ?? null, tipo: (e as any)?.error?.type ?? (e as any)?.type ?? null };
        console.error('[chat_sync]', ruta, detalle);
        res.writeHead(500, { 'Content-Type': 'application/json' })
           .end(JSON.stringify({ ok: false, error: 'Error interno' }));
        void registrarEvento(sql, { endpoint: 'chat_sync_error', fp: typeof input?.fp === 'string' ? input.fp : null, rfc: typeof input?.rfc === 'string' ? input.rfc : null, status: 500, ok: false, ms: Date.now() - t0, meta: detalle });
        void registrarConsulta(sql, {
          endpoint: ruta.replace(/\//g, '_').substring(1),
          fp: typeof input?.fp === 'string' ? input.fp : null,
          rfc: typeof input?.rfc === 'string' ? input.rfc : null,
          pregunta: ruta === '/dbchat/answer/sync' ? input?.pregunta : preguntaDeMensajes(input?.mensajes),
          sql_generado: ruta === '/dbchat/answer/sync' ? input?.sql : null,
          filas: input?.filas, ok: false, status: 500, error: detalle.msg, ms: Date.now() - t0,
        });
      }
    });
    return;
  }

  // --- A partir de aquí, el camino del WEBHOOK de Supabase (async); el job vive en worker/jobs.ts ---
  if (!secretoValido(req.headers['x-worker-secret'], process.env.WORKER_WEBHOOK_SECRET)) { res.writeHead(401).end(); return; }
  // L2: tope de cuerpo como en el resto de rutas. El webhook está tras el secreto
  // (caller de confianza), pero un secreto filtrado no debe poder bufferizar sin límite.
  let body = '';
  let bodyCortado = false;
  req.on('data', (c) => { if (body.length <= 1048576) body += c; else bodyCortado = true; });
  req.on('end', async () => {
    res.writeHead(202).end();                        // ack inmediato al webhook
    if (bodyCortado) return;                          // cuerpo sobre el tope: no se procesa
    try {
      const rec = JSON.parse(body).record;
      await procesarJob(sql, rec, llamar, { registrarEvento });
    } catch (e) { /* el job queda pending → reintento del webhook */ }
  });
}).listen(Number(process.env.PORT ?? 8080));
