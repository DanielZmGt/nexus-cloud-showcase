// [showcase excerpt] Route handlers that are framework-agnostic (each returns {code, body}).
// Omitted from this excerpt: subscription status/activation and signed package delivery
// (licensing subsystem), and the synchronous AI routes that live next to the worker.
import { randomBytes } from 'node:crypto';
import type { Sql } from './db.js';
import { subsEstado, genCodigo, type Estado } from './subs.js';
import { correoTrial, enviarCorreoResend, type EnviarCorreo } from './correo.js';
import { cuotaDisponible } from './quota.js';
import { crearJob, crearJobChat, crearJobDbchat } from './auditorias.js';
import { validarDescarga, urlAssetGitHub, instaladorDelLatest, type ValidaDescarga, type InstaladorLatest } from './descargas.js';
import { crearRateLimiter } from './ratelimit.js';

// Kill-switch de pruebas (variable de entorno). En el original vive junto a las rutas de
// licencias, que no forman parte de este extracto.
const trialsPausados = (): boolean => (process.env.NX_TRIALS_OFF ?? '') === '1';

type In = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const fpsAlt = (input: In, fp: string): string[] =>
  (Array.isArray(input.fps) ? input.fps.map(str) : []).filter((x) => x && x !== fp);

type AuditorDeps = {
  estadoFn?: (sql: Sql, rfc: string, fp: string, alt?: string[]) => Promise<Estado>;
  cuotaFn?: (sql: Sql, rfc: string, fp: string, limite: number) => Promise<boolean>;
  crearJobFn?: (sql: Sql, rfc: string, fp: string, ctx: object) => Promise<string>;
};

export async function rutaAuditorTrigger(
  sql: Sql, input: In, deps: AuditorDeps = {},
): Promise<{ code: number; body: object }> {
  const estadoFn = deps.estadoFn ?? subsEstado;
  const cuotaFn = deps.cuotaFn ?? cuotaDisponible;
  const crearJobFn = deps.crearJobFn ?? crearJob;
  const rfc = str(input.rfc), fp = str(input.fp);
  if (!rfc || !fp) return { code: 400, body: { ok: false, error: 'rfc y fp son obligatorios' } };
  const e = await estadoFn(sql, rfc, fp, fpsAlt(input, fp));
  if (!e.activo || e.plan !== 'ia') return { code: 403, body: { ok: false, error: 'Suscripción IA inactiva' } };
  const limite = Number(process.env.IA_CUOTA_MENSUAL ?? '100');
  if (!(await cuotaFn(sql, rfc, fp, limite))) return { code: 402, body: { ok: false, error: 'Cuota mensual de IA agotada' } };
  const contexto = (input.contexto && typeof input.contexto === 'object') ? input.contexto as object : {};
  const jobId = await crearJobFn(sql, rfc, fp, contexto);
  return { code: 202, body: { job_id: jobId, status: 'pending' } };
}

type AuditorChatDeps = {
  estadoFn?: (sql: Sql, rfc: string, fp: string, alt?: string[]) => Promise<Estado>;
  cuotaFn?: (sql: Sql, rfc: string, fp: string, limite: number) => Promise<boolean>;
  crearJobFn?: (sql: Sql, rfc: string, fp: string, ctx: object, mensajes: unknown[]) => Promise<string>;
};

/**
 * Chat conversacional del auditor: ASÍNCRONO, reusa el MISMO camino que la auditoría one-shot.
 * Encola un job en `auditorias` con tipo='chat'; el webhook de Supabase dispara al worker, que corre
 * iaChat y escribe la respuesta; el cliente sondea GET /auditor/{job_id} hasta status='done'. Así NO
 * hace falta que Vercel hable con el worker (no WORKER_URL, no relay): Supabase es quien lo dispara.
 * Revalida la suscripción IA + la cuota mensual server-side antes de encolar. El cliente persiste el hilo.
 */
export async function rutaAuditorChat(
  sql: Sql, input: In, deps: AuditorChatDeps = {},
): Promise<{ code: number; body: object }> {
  const estadoFn = deps.estadoFn ?? subsEstado;
  const cuotaFn = deps.cuotaFn ?? cuotaDisponible;
  const crearJobFn = deps.crearJobFn ?? crearJobChat;
  const rfc = str(input.rfc), fp = str(input.fp);
  if (!rfc || !fp) return { code: 400, body: { ok: false, error: 'rfc y fp son obligatorios' } };
  if (!Array.isArray(input.mensajes) || input.mensajes.length === 0) {
    return { code: 400, body: { ok: false, error: 'mensajes es obligatorio' } };
  }
  const e = await estadoFn(sql, rfc, fp, fpsAlt(input, fp));
  if (!e.activo || e.plan !== 'ia') return { code: 403, body: { ok: false, error: 'Suscripción IA inactiva' } };
  const limite = Number(process.env.IA_CUOTA_MENSUAL ?? '100');
  if (!(await cuotaFn(sql, rfc, fp, limite))) return { code: 402, body: { ok: false, error: 'Cuota mensual de IA agotada' } };
  const contexto = (input.contexto && typeof input.contexto === 'object') ? input.contexto as object : {};
  const jobId = await crearJobFn(sql, rfc, fp, contexto, input.mensajes);
  return { code: 202, body: { job_id: jobId, status: 'pending' } };
}

const TIPOS_DBCHAT = ['dbchat_sql', 'dbchat_answer'] as const;
type TipoDbchat = typeof TIPOS_DBCHAT[number];

type DbchatDeps = {
  estadoFn?: (sql: Sql, rfc: string, fp: string, alt?: string[]) => Promise<Estado>;
  cuotaFn?: (sql: Sql, rfc: string, fp: string, limite: number) => Promise<boolean>;
  crearJobFn?: (sql: Sql, rfc: string, fp: string, tipo: string, contexto: object) => Promise<string>;
};

/**
 * Endpoint async para el chat del dashboard (text-to-SQL).
 * Fase A (tipo='dbchat_sql'): recibe esquema + mensajes → encola job que genera el SELECT.
 * Fase B (tipo='dbchat_answer'): recibe esquema + pregunta + sql + filas → encola job que redacta respuesta.
 * Revalida suscripción IA + cuota mensual antes de encolar. El cliente sondea GET /auditor/{job_id}.
 * Nota: cada pregunta genera 2 jobs (A + B), lo que implica 2 incrementos de cuota.
 */
export async function rutaDbchat(
  sql: Sql, input: In, deps: DbchatDeps = {},
): Promise<{ code: number; body: object }> {
  const estadoFn = deps.estadoFn ?? subsEstado;
  const cuotaFn = deps.cuotaFn ?? cuotaDisponible;
  const crearJobFn = deps.crearJobFn ?? crearJobDbchat;
  const rfc = str(input.rfc), fp = str(input.fp);
  if (!rfc || !fp) return { code: 400, body: { ok: false, error: 'rfc y fp son obligatorios' } };
  const tipo = str(input.tipo);
  if (!TIPOS_DBCHAT.includes(tipo as TipoDbchat)) {
    return { code: 400, body: { ok: false, error: 'tipo debe ser dbchat_sql o dbchat_answer' } };
  }
  const e = await estadoFn(sql, rfc, fp, fpsAlt(input, fp));
  if (!e.activo || e.plan !== 'ia') return { code: 403, body: { ok: false, error: 'Suscripción IA inactiva' } };
  const limite = Number(process.env.IA_CUOTA_MENSUAL ?? '100');
  if (!(await cuotaFn(sql, rfc, fp, limite))) return { code: 402, body: { ok: false, error: 'Cuota mensual de IA agotada' } };
  // Armar contexto según fase
  const esquema = (input.esquema && typeof input.esquema === 'object') ? input.esquema as object : {};
  let contexto: object;
  if (tipo === 'dbchat_sql') {
    const mensajes = Array.isArray(input.mensajes) ? input.mensajes : [];
    contexto = { esquema, mensajes };
  } else {
    contexto = {
      esquema,
      pregunta: str(input.pregunta),
      sql: str(input.sql),
      filas: Array.isArray(input.filas) ? input.filas : [],
    };
  }
  const jobId = await crearJobFn(sql, rfc, fp, tipo, contexto);
  return { code: 202, body: { job_id: jobId, status: 'pending' } };
}

type TrialDeps = {
  enviarCorreoFn?: EnviarCorreo;
  urlFn?: () => Promise<string | null>;
  genCodigoFn?: () => string;
  genTokenFn?: () => string;
  trialsOff?: boolean;
  permitirReenvioFn?: (email: string) => boolean;
};

// Reenvío del código a un correo que ya tenía prueba. El límite por correo del
// handler (5 en 10 min) frena el abuso del endpoint; éste es más estrecho porque
// cada reenvío es un correo a un buzón que quien pide no tiene por qué controlar.
// En serverless vive por instancia, igual que el del handler.
const limitadorReenvioTrial = crearRateLimiter(3, 3_600_000);

function genVerifToken(): string {
  return randomBytes(24).toString('hex');
}

const landingBase = () => (process.env.LANDING_URL ?? 'https://www.example.com').replace(/\/$/, '');

/**
 * Registro de la prueba de 7 días (gate por email del landing). Un correo nuevo crea
 * el registro en trials + su código de descarga (tabla descarga_codigos, tipo
 * 'trial'), manda el correo con instrucciones y devuelve el código + URL firmada
 * para descargar al instante: quien lo pide es quien acaba de teclear ese correo.
 *
 * Un correo que ya tenía prueba NO recibe el código en la respuesta: saber el correo
 * de alguien no basta para obtener su código. Se reenvía al buzón (mismo correo,
 * mismo código) y se responde `{ ok: true, reenviado: true }`, sin código, URL ni
 * estado de verificación. El reenvío tiene su propio tope por correo.
 * La activación de la prueba en el equipo la hace el subsistema de licencias (omitido).
 */
export async function rutaTrialRegistro(
  sql: Sql, input: In, deps: TrialDeps = {},
): Promise<{ code: number; body: object }> {
  const enviarCorreoFn = deps.enviarCorreoFn ?? enviarCorreoResend;
  const urlFn = deps.urlFn ?? urlAssetGitHub;
  const genCodigoFn = deps.genCodigoFn ?? genCodigo;
  const genTokenFn = deps.genTokenFn ?? genVerifToken;
  const permitirReenvioFn = deps.permitirReenvioFn ?? ((e: string) => limitadorReenvioTrial.permitir(`trial-reenvio:${e}`));
  if (deps.trialsOff ?? trialsPausados()) {
    return { code: 503, body: { ok: false, error: 'Las pruebas gratis están pausadas temporalmente. Escríbenos a soporte@example.com.' } };
  }
  const nombre = str(input.nombre), empresa = str(input.empresa);
  const email = str(input.email).toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { code: 400, body: { ok: false, error: 'email inválido' } };
  }
  // `verif_vencido` se calcula en la BD con el mismo criterio que rutaTrialVerificar
  // (`verif_expira > now()`), para que «vencido» signifique lo mismo en los dos lados.
  type FilaTrial = { codigo_descarga: string | null; verif_token: string | null; verif_vencido?: boolean | null; email_verificado: boolean; nombre: string | null };
  const leerFila = () => sql<FilaTrial[]>`
    select codigo_descarga, verif_token, (verif_expira is not null and verif_expira <= now()) as verif_vencido,
           email_verificado, nombre from trials where email = ${email} limit 1`;
  const previo = await leerFila();

  const linkVerif = (verificado: boolean, token: string | null) =>
    (!verificado && token ? `${landingBase()}/api-op/trial/verificar?token=${token}` : null);

  const reenviar = async (fila: FilaTrial): Promise<{ code: number; body: object }> => {
    if (!permitirReenvioFn(email)) {
      return { code: 429, body: { ok: false, error: 'Ya te enviamos el código hace poco. Revisa tu buzón (y la carpeta de spam) o intenta más tarde.' } };
    }
    let codigo = fila.codigo_descarga;
    const verificado = fila.email_verificado === true;
    let token = fila.verif_token;
    // Un token vencido se renueva igual que uno ausente: rutaTrialVerificar rechaza un
    // verif_expira pasado, así que reenviar el mismo enlace mandaba un 410 seguro y la
    // prueba no se podía confirmar nunca.
    if (!verificado && (!token || fila.verif_vencido === true)) {
      token = genTokenFn();
      await sql`update trials set verif_token = ${token}, verif_expira = now() + interval '30 days' where email = ${email}`;
    }
    // Fila vieja sin código: se le emite uno igual que a un registro nuevo, porque
    // sin código no hay descarga y el correo sería una caja vacía. El `is null` del
    // update hace que, si dos reenvíos compiten, gane uno y el otro lea el ganador.
    // Las dos escrituras van en una transacción: un código asignado en trials sin su
    // fila en descarga_codigos no descarga nada, y ya no es null, así que ningún
    // reenvío posterior lo repararía.
    if (!codigo) {
      const nuevo = genCodigoFn();
      const asignado = await sql.begin(async (tx) => {
        const up = await tx<{ codigo_descarga: string }[]>`
          update trials set codigo_descarga = ${nuevo}
          where email = ${email} and codigo_descarga is null returning codigo_descarga`;
        if (up.length === 0) return false;
        await tx`insert into descarga_codigos (codigo, tipo, nota) values (${nuevo}, 'trial', ${'trial ' + email})
                 on conflict (codigo) do nothing`;
        return true;
      });
      if (asignado) {
        codigo = nuevo;
      } else {
        const ganador = await sql<{ codigo_descarga: string | null }[]>`
          select codigo_descarga from trials where email = ${email} limit 1`;
        codigo = ganador[0]?.codigo_descarga ?? null;
      }
      if (!codigo) {
        return { code: 503, body: { ok: false, error: 'No pudimos reenviar el correo. Intenta más tarde o escribe a soporte@example.com.' } };
      }
    }
    // El saludo usa el nombre del DUEÑO del correo (el guardado), nunca el que manda
    // quien pide: éste llega a un buzón ajeno con la marca de Nexus.
    const enviado = await enviarCorreoFn(correoTrial({ email, nombre: fila.nombre ?? undefined, codigo, verifLink: linkVerif(verificado, token) }));
    if (!enviado) {
      return { code: 503, body: { ok: false, error: 'No pudimos reenviar el correo. Intenta más tarde o escribe a soporte@example.com.' } };
    }
    return { code: 200, body: { ok: true, reenviado: true } };
  };

  if (previo.length > 0) return reenviar(previo[0]);

  const codigo = genCodigoFn();
  const token = genTokenFn();
  // Una transacción por la misma razón que en el reenvío: la prueba y su código de
  // descarga existen juntos o no existen.
  // `on conflict (email)` cubre la carrera de dos registros simultáneos del mismo
  // correo: los dos leyeron «no hay fila», y sin el índice único los dos insertaban y
  // los dos devolvían su código en la respuesta — justo lo que el reenvío evita. El
  // perdedor no inserta nada y sigue el camino del correo ya registrado.
  const insertada = await sql.begin(async (tx) => {
    const ins = await tx<{ id: number }[]>`insert into trials (email, nombre, empresa, codigo_descarga, verif_token, verif_expira)
             values (${email}, ${nombre || null}, ${empresa || null}, ${codigo}, ${token}, now() + interval '30 days')
             on conflict (email) do nothing returning id`;
    if (ins.length === 0) return false;
    await tx`insert into descarga_codigos (codigo, tipo, nota) values (${codigo}, 'trial', ${'trial ' + email})
             on conflict (codigo) do nothing`;
    return true;
  });
  if (!insertada) {
    const ganador = await leerFila();
    if (ganador.length === 0) {
      return { code: 503, body: { ok: false, error: 'No pudimos registrar la prueba. Intenta más tarde o escribe a soporte@example.com.' } };
    }
    return reenviar(ganador[0]);
  }
  const url = await urlFn();
  // `correo_enviado` dice si el correo con el enlace de confirmación salió. Sin él, un
  // fallo de Resend respondía 200 igual y quien se registró desde el launcher esperaba
  // un correo que nunca iba a llegar; con `false` puede pedir el reenvío de inmediato.
  // El código y la URL se devuelven igual: la descarga no depende del correo.
  const correoEnviado = await enviarCorreoFn(correoTrial({ email, nombre: nombre || undefined, codigo, verifLink: linkVerif(false, token) }));
  return { code: 200, body: { ok: true, codigo, url, correo_enviado: correoEnviado } };
}

export async function rutaTrialVerificar(
  sql: Sql, token: string,
): Promise<{ code: number; verificado: boolean }> {
  const t = str(token);
  if (!t) return { code: 400, verificado: false };
  const upd = await sql<{ id: number }[]>`
    update trials set email_verificado = true
    where verif_token = ${t} and email_verificado = false and (verif_expira is null or verif_expira > now())
    returning id`;
  if (upd.length > 0) return { code: 200, verificado: true };
  const ya = await sql<{ id: number }[]>`
    select id from trials where verif_token = ${t} and email_verificado = true limit 1`;
  if (ya.length > 0) return { code: 200, verificado: true };
  return { code: 410, verificado: false };
}

/**
 * Descarga gateada del instalador del POS. Recibe { codigo }; si es válido, resuelve
 * la URL firmada del asset privado en GitHub Releases y la devuelve. El binario no es
 * público: sólo se entrega contra un código que el operador emitió.
 */
export async function rutaDescarga(
  sql: Sql, input: In,
  validarFn: (sql: Sql, codigo: string) => Promise<ValidaDescarga> = validarDescarga,
  urlFn: () => Promise<string | null> = urlAssetGitHub,
): Promise<{ code: number; body: object }> {
  const cod = str(input.codigo);
  if (!cod) return { code: 400, body: { ok: false, error: 'codigo es obligatorio' } };
  const v = await validarFn(sql, cod);
  if (!v.ok) return { code: 403, body: { ok: false, error: v.error } };
  const url = await urlFn();
  if (!url) return { code: 503, body: { ok: false, error: 'Descarga no disponible (config del servidor).' } };
  return { code: 200, body: { ok: true, url, filename: process.env.DESCARGAS_ASSET ?? 'POSSetup.exe' } };
}

/**
 * Instalador pequeño y estable: devuelve el manifiesto firmado y la URL firmada del
 * POSSetup.exe del MISMO release (un solo `latestFn`). No toca la BD; el llamador
 * registra el evento y aplica el límite por IP.
 */
export async function rutaDescargaInstalador(
  input: In,
  latestFn: () => Promise<InstaladorLatest | null> = instaladorDelLatest,
): Promise<{ code: number; body: object }> {
  const v = input.instalador;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
    return { code: 400, body: { ok: false, error: 'instalador debe ser un entero positivo' } };
  }
  const r = await latestFn();
  if (!r) {
    return { code: 503, body: { ok: false, error: 'Estamos publicando una actualización. Intenta de nuevo en unos minutos.' } };
  }
  return { code: 200, body: { ok: true, manifest: r.manifest, url: r.url, release: r.tag } };
}
