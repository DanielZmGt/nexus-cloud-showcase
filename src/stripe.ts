import type { Sql } from './db.js';
import { genCodigo } from './subs.js';
import { correoSuscripcion, enviarCorreoResend, type EnviarCorreo } from './correo.js';
import { tokenValido } from './admin.js';

// Cobros con Stripe (Checkout Sessions + webhook). Sustituye a los Payment Links
// de Conekta del landing. El SDK oficial se carga con import dinámico para que los
// tests (patrón DI) nunca lo toquen: cada función recibe sus dependencias con
// default a la impl real, igual que src/pago.ts.

export type Producto = 'pos_basico' | 'pos_pro' | 'pos_enterprise' | 'cont_base' | 'cont_ia' | 'pos_asistente_ia' | 'nube';

type DefProducto = {
  envPrice: string;
  mode: 'payment' | 'subscription';
  tier?: 'basico' | 'pro' | 'enterprise'; // compras del POS
  plan?: 'base' | 'ia';                   // suscripciones de contabilidad
  porFp?: boolean;                        // suscripciones keyed por instalación
};

const PRODUCTOS: Record<Producto, DefProducto> = {
  pos_basico: { envPrice: 'STRIPE_PRICE_POS_BASICO', mode: 'payment', tier: 'basico' },
  pos_pro: { envPrice: 'STRIPE_PRICE_POS_PRO', mode: 'payment', tier: 'pro' },
  pos_enterprise: { envPrice: 'STRIPE_PRICE_POS_ENTERPRISE', mode: 'payment', tier: 'enterprise' },
  cont_base: { envPrice: 'STRIPE_PRICE_CONT_BASE', mode: 'subscription', plan: 'base' },
  cont_ia: { envPrice: 'STRIPE_PRICE_CONT_IA', mode: 'subscription', plan: 'ia' },
  pos_asistente_ia: { envPrice: 'STRIPE_PRICE_POS_IA', mode: 'subscription', porFp: true },
  nube: { envPrice: 'STRIPE_PRICE_NUBE', mode: 'subscription', porFp: true },
};

const PRODUCTO_POS_IA: Producto = 'pos_asistente_ia';
const PRODUCTO_NUBE: Producto = 'nube';
const esFp = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);

export function esPricePosIa(priceId: string | null | undefined): boolean {
  const propio = process.env.STRIPE_PRICE_POS_IA ?? '';
  return !!priceId && !!propio && priceId === propio;
}

export function esPriceNube(priceId: string | null | undefined): boolean {
  const propio = process.env.STRIPE_PRICE_NUBE ?? '';
  return !!priceId && !!propio && priceId === propio;
}

// Las suscripciones keyed por instalación (fp): el Asistente IA y el plan Nexus Nube.
// Cada una vive en su tabla; un evento de una nunca escribe en la otra.
type TablaPorFp = 'pos_ia_subs' | 'nube_subs';
const esPricePorFp = (priceId: string | null | undefined): boolean => esPricePosIa(priceId) || esPriceNube(priceId);

let _stripe: any = null;
async function stripeClient(): Promise<any> {
  if (!_stripe) {
    const { default: Stripe } = await import('stripe');
    _stripe = new Stripe(process.env.STRIPE_SECRET_KEY ?? '');
  }
  return _stripe;
}

export type CrearSesion = (params: Record<string, any>) => Promise<{ url: string | null }>;

async function crearSesionStripe(params: Record<string, any>): Promise<{ url: string | null }> {
  const s = await stripeClient();
  return s.checkout.sessions.create(params);
}

/** POST /checkout {producto} → {ok, url}. El landing redirige a la URL de Stripe. */
export async function crearCheckout(
  input: Record<string, unknown>,
  crearSesionFn: CrearSesion = crearSesionStripe,
  token: string = '',
): Promise<{ code: number; body: object }> {
  const producto = String(input.producto ?? '') as Producto;
  const def = PRODUCTOS[producto];
  if (!def) return { code: 400, body: { ok: false, error: 'producto inválido' } };
  // I4: este endpoint tiene CORS abierto y el proxy /api-op/* del landing reenviaba
  // cualquier path — así que cualquiera podía mandar un fp ajeno y encimarle a otro
  // comerciante la suscripción del Asistente IA (fulfillPosIa pisa su
  // stripe_subscription_id). Los productos por-fp ahora exigen el mismo token
  // compartido que ya protege /pos-ia/*: solo el landing, ya autenticado con su
  // propio usuario, puede pedir este checkout.
  if (def.porFp && !tokenValido(token, process.env.LANDING_TOKEN ?? '')) {
    return { code: 401, body: { ok: false, error: 'no autorizado' } };
  }
  // El fp se normaliza a minúsculas (M10): toda consulta por fp lo busca así.
  const fp = typeof input.fp === 'string' ? input.fp.toLowerCase() : input.fp;
  if (def.porFp && !esFp(fp)) {
    return { code: 400, body: { ok: false, error: 'fp es obligatorio para este producto' } };
  }
  const price = process.env[def.envPrice] ?? '';
  if (!price || !process.env.STRIPE_SECRET_KEY) {
    return { code: 503, body: { ok: false, error: 'Cobros no configurados (precio faltante).' } };
  }
  const landing = (process.env.LANDING_URL ?? 'https://www.example.com').replace(/\/$/, '');
  // OXXO sólo en pagos únicos y sólo si ya está activado en la cuenta (STRIPE_OXXO=1).
  const conOxxo = def.mode === 'payment' && (process.env.STRIPE_OXXO ?? '') === '1';
  const params: Record<string, any> = {
    mode: def.mode,
    line_items: [{ price, quantity: 1 }],
    success_url: `${landing}/gracias?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${landing}/#pricing`,
    locale: 'es',
    metadata: { producto, ...(def.tier ? { tier: def.tier } : {}), ...(def.plan ? { plan: def.plan } : {}) },
    payment_method_types: conOxxo ? ['card', 'oxxo'] : ['card'],
    ...(def.porFp && esFp(fp) ? { client_reference_id: fp } : {}),
  };
  try {
    const ses = await crearSesionFn(params);
    if (!ses?.url) return { code: 502, body: { ok: false, error: 'Stripe no devolvió URL de pago.' } };
    return { code: 200, body: { ok: true, url: ses.url } };
  } catch (err) {
    console.error(`checkout: ${err}`);
    return { code: 502, body: { ok: false, error: 'No se pudo iniciar el pago.' } };
  }
}

export type VerificarFirma = (raw: string, sig: string) => Promise<Record<string, any> | null>;

/** Verifica la firma del webhook con el SDK (HMAC del raw body + STRIPE_WEBHOOK_SECRET). */
async function verificarFirmaStripe(raw: string, sig: string): Promise<Record<string, any> | null> {
  const secreto = process.env.STRIPE_WEBHOOK_SECRET ?? '';
  if (!secreto || !sig) return null;
  try {
    const s = await stripeClient();
    return await s.webhooks.constructEventAsync(raw, sig, secreto);
  } catch {
    return null;
  }
}

/** Mapea un price ID de Stripe a plan de contabilidad (para invoices sin metadata). */
export function planDeStripePrice(priceId: string | null | undefined): 'base' | 'ia' | null {
  if (!priceId) return null;
  if (priceId === (process.env.STRIPE_PRICE_CONT_IA ?? '__')) return 'ia';
  if (priceId === (process.env.STRIPE_PRICE_CONT_BASE ?? '__')) return 'base';
  return null;
}

/** Resuelve el payment_intent de un cargo a la suscripción cuya factura pagó; null si no es de una. */
export type SubDePago = (paymentIntent: string) => Promise<string | null>;

/**
 * Desde la API 2025-03-31 el cargo ya no trae `invoice`: la liga cargo→factura vive en
 * los InvoicePayments. Sin factura (pago único, p. ej. una licencia) devuelve null.
 */
async function subDePagoStripe(paymentIntent: string): Promise<string | null> {
  const s = await stripeClient();
  const r = await s.invoicePayments.list({
    payment: { type: 'payment_intent', payment_intent: paymentIntent }, limit: 1, expand: ['data.invoice'],
  });
  let inv = r.data?.[0]?.invoice ?? null;
  if (!inv) return null;
  if (typeof inv === 'string') inv = await s.invoices.retrieve(inv);
  return subIdDeInvoice(inv) || null;
}

/** Cancela YA (no al fin del periodo) una suscripción en Stripe. */
export type CancelarSub = (subId: string) => Promise<void>;

async function cancelarSubStripe(subId: string): Promise<void> {
  const s = await stripeClient();
  await s.subscriptions.cancel(subId);
}

type DepsEvento = {
  enviarCorreoFn?: EnviarCorreo; genCodigoFn?: () => string; subDePagoFn?: SubDePago; cancelarSubFn?: CancelarSub;
};

/**
 * Procesa un evento de Stripe ya verificado. Idempotente vía pago_eventos (misma
 * tabla que Conekta; los ids evt_… no chocan). Suscripciones de contabilidad → tabla
 * suscripciones; suscripciones por equipo (fp) → pos_ia_subs / nube_subs.
 */
export async function procesarEventoStripe(
  sql: Sql, evento: Record<string, any>, deps: DepsEvento = {},
): Promise<{ code: number; body: object }> {
  const enviarCorreoFn = deps.enviarCorreoFn ?? enviarCorreoResend;
  const genCodigoFn = deps.genCodigoFn ?? genCodigo;
  const subDePagoFn = deps.subDePagoFn ?? subDePagoStripe;
  const cancelarSubFn = deps.cancelarSubFn ?? cancelarSubStripe;
  const eventoId = String(evento.id ?? ''), tipo = String(evento.type ?? '');
  if (!eventoId || !tipo) return { code: 400, body: { ok: false, error: 'Evento sin id/type' } };

  const dup = await sql<{ evento_id: string }[]>`select evento_id from pago_eventos where evento_id = ${eventoId}`;
  if (dup.length > 0) return { code: 200, body: { ok: true, duplicado: true } };

  const obj = evento.data?.object ?? {};

  if (tipo === 'checkout.session.completed' || tipo === 'checkout.session.async_payment_succeeded') {
    // OXXO: completed llega con payment_status='unpaid'; el fulfillment espera a
    // async_payment_succeeded. Tarjeta: completed ya viene 'paid'.
    if (obj.payment_status === 'paid') {
      if (obj.mode === 'payment') {
        if (!(await fulfillCompraPos(sql, obj, enviarCorreoFn, genCodigoFn))) {
          // Sin registrar el evento: Stripe reintenta y el reintento reenvía el correo.
          return { code: 503, body: { ok: false, error: 'correo de licencia pendiente' } };
        }
      }
      else if (String(obj.metadata?.producto ?? '') === PRODUCTO_POS_IA) await fulfillPosIa(sql, obj);
      else if (String(obj.metadata?.producto ?? '') === PRODUCTO_NUBE) await fulfillNube(sql, obj);
      else if (obj.mode === 'subscription') await fulfillSuscripcion(sql, obj, enviarCorreoFn, genCodigoFn);
    }
  } else if (tipo === 'invoice.paid') {
    const subId = subIdDeInvoice(obj);
    const tabla = subId ? await tablaPorFp(sql, subId) : null;
    if (tabla) {
      await porFpRenovar(sql, tabla, subId, vigenciaDeInvoice(obj));
    } else if (esPricePorFp(priceIdDeInvoice(obj))) {
      console.error('[stripe] invoice por fp (asistente o nube) sin fila aun; la crea checkout.session.completed');
    } else {
      await aplicarInvoicePagada(sql, obj, enviarCorreoFn, genCodigoFn);
    }
  } else if (tipo === 'invoice.payment_failed') {
    const subId = subIdDeInvoice(obj);
    const tabla = subId ? await tablaPorFp(sql, subId) : null;
    if (tabla) await porFpSetEstado(sql, tabla, subId, 'morosa');
    else if (esPricePorFp(priceIdDeInvoice(obj))) {
      console.error('[stripe] invoice fallido por fp (asistente o nube) sin fila aun');
    } else if (subId) await sql`update suscripciones set estado = 'morosa', updated_at = now() where stripe_subscription_id = ${subId}`;
  } else if (tipo === 'customer.subscription.deleted') {
    const subId = String(obj.id ?? '');
    const tabla = subId ? await tablaPorFp(sql, subId) : null;
    if (tabla) await porFpSetEstado(sql, tabla, subId, 'cancelada');
    else if (subId) await sql`update suscripciones set estado = 'cancelada', updated_at = now() where stripe_subscription_id = ${subId}`;
  } else if (tipo === 'charge.refunded' || tipo === 'charge.dispute.created') {
    const eraLicencia = await revocarPorContracargo(sql, obj);
    // Una licencia es un pago único: su cargo no pagó ninguna factura. Sólo si no lo
    // era se pregunta a Stripe de qué suscripción es el cargo.
    const pi = String(obj.payment_intent ?? '');
    if (!eraLicencia && pi && tipo === 'charge.refunded' && esReembolsoParcial(obj)) {
      // Rev. 4 (decisión de Daniel), SÓLO para suscripciones mensuales: un reembolso parcial
      // (p. ej. una cortesía) se registra y no cambia nada; revocan el total y la disputa. Una
      // licencia comprada conserva la regla de siempre (cualquier reembolso la revoca, arriba).
      console.log(`[stripe] reembolso parcial de ${pi} (${obj.amount_refunded}/${obj.amount}): la suscripción no se revoca`);
    } else if (!eraLicencia && pi) {
      let subId: string | null;
      try {
        subId = await subDePagoFn(pi);
      } catch (err) {
        // Sin registrar el evento: Stripe reintenta. Una revocación perdida deja
        // activo un servicio que se devolvió.
        console.error(`[stripe] ${tipo}: no se pudo resolver la suscripción del cargo: ${err}`);
        return { code: 503, body: { ok: false, error: 'suscripción del cargo sin resolver' } };
      }
      const tabla = subId ? await tablaPorFp(sql, subId) : null;
      if (subId && tabla) await revocarSubPorContracargo(sql, tabla, subId, cancelarSubFn);
    }
  }
  // checkout.session.async_payment_failed: no hay nada que revertir (nunca se emitió código).

  await sql`insert into pago_eventos (evento_id, tipo) values (${eventoId}, ${tipo}) on conflict (evento_id) do nothing`;
  return { code: 200, body: { ok: true } };
}

// [showcase excerpt] One-time POS purchases are fulfilled by the licensing subsystem, which
// is not part of this excerpt. Contract kept here: returns false when the customer e-mail did
// not go out, so the webhook answers non-2xx, skips recording the event, and Stripe retries.
declare function fulfillCompraPos(
  sql: Sql, obj: any, enviarCorreoFn: EnviarCorreo, genCodigoFn: () => string,
): Promise<boolean>;

/**
 * Un charge.refunded es parcial cuando trae los dos montos y lo reembolsado no cubre el cargo.
 * Stripe siempre manda `amount` y `amount_refunded`; si faltan, se trata como total.
 */
function esReembolsoParcial(obj: any): boolean {
  const monto = Number(obj?.amount), reembolsado = Number(obj?.amount_refunded);
  return Number.isFinite(monto) && Number.isFinite(reembolsado) && obj?.amount != null && obj?.amount_refunded != null
    && reembolsado < monto;
}

// [showcase excerpt] Refund/dispute handling for one-time purchases lives in the licensing
// subsystem (omitted). Returns true when the charge belonged to a one-time purchase.
declare function revocarPorContracargo(sql: Sql, obj: any): Promise<boolean>;

/** Alta de suscripción de contabilidad desde el checkout. */
async function fulfillSuscripcion(sql: Sql, obj: any, enviarCorreoFn: EnviarCorreo, genCodigoFn: () => string): Promise<void> {
  const subId = String(obj.subscription ?? '');
  if (!subId) return;
  const email = String(obj.customer_details?.email ?? obj.customer_email ?? '');
  const customer = String(obj.customer ?? '');
  const plan = (obj.metadata?.plan === 'ia' ? 'ia' : 'base') as 'base' | 'ia';
  const existe = await sql<{ id: number }[]>`select id from suscripciones where stripe_subscription_id = ${subId}`;
  if (existe.length > 0) {
    // La creó invoice.paid (orden de webhooks no garantizado): completa datos, sin re-emitir código.
    await sql`update suscripciones set plan = ${plan}, email = ${email || null}, stripe_customer_id = ${customer || null}, updated_at = now()
              where stripe_subscription_id = ${subId}`;
    return;
  }
  const codigo = genCodigoFn();
  await sql`insert into suscripciones (plan, estado, vigencia, stripe_customer_id, stripe_subscription_id, email, codigo_activacion)
            values (${plan}, 'activa', ${null}, ${customer || null}, ${subId}, ${email || null}, ${codigo})`;
  if (email) await enviarCorreoFn(correoSuscripcion({ email, codigo, plan }));
}

/**
 * Reembolso o disputa sobre el cobro de una suscripción por fp (Asistente o Nube):
 * revocación DEFINITIVA. Marcar la fila no basta — si la suscripción sigue viva en
 * Stripe, el siguiente invoice.paid la reactivaba. Por eso (1) revocado_en, que
 * invoice.paid y morosa respetan, y (2) la cancelación inmediata en Stripe. Si Stripe
 * falla aquí, la fila ya quedó revocada: se registra el id para cancelarla a mano y el
 * webhook NO lanza (un reintento de Stripe no arreglaría una caída de su propia API).
 */
async function revocarSubPorContracargo(sql: Sql, tabla: TablaPorFp, subId: string, cancelarSubFn: CancelarSub): Promise<void> {
  if (tabla === 'nube_subs') {
    await sql`update nube_subs set estado = ${'cancelada'}, revocado_en = now(), cancela_al_fin = false, cancela_en = null,
                     updated_at = now()
              where stripe_subscription_id = ${subId}
                and origen <> 'manual'`;
  } else {
    await sql`update pos_ia_subs set estado = ${'cancelada'}, revocado_en = now(), cancela_al_fin = false, cancela_en = null,
                     updated_at = now()
              where stripe_subscription_id = ${subId}
                and origen <> 'manual'`;
  }
  try {
    await cancelarSubFn(subId);
  } catch (err) {
    console.error(`[stripe] contracargo: no se pudo cancelar en Stripe la suscripción ${subId}; la fila ya quedó revocada, cancélala a mano: ${err}`);
  }
}

/** De qué tabla por-fp es esa suscripción de Stripe; null si de ninguna (p. ej. Contabilidad). */
async function tablaPorFp(sql: Sql, subId: string): Promise<TablaPorFp | null> {
  const ia = await sql<{ fp: string }[]>`select fp from pos_ia_subs where stripe_subscription_id = ${subId} limit 1`;
  if (ia.length > 0) return 'pos_ia_subs';
  const nube = await sql<{ fp: string }[]>`select fp from nube_subs where stripe_subscription_id = ${subId} limit 1`;
  return nube.length > 0 ? 'nube_subs' : null;
}

// Renovar nunca reactiva una fila revocada por contracargo (revocado_en).
async function porFpRenovar(sql: Sql, tabla: TablaPorFp, subId: string, vigencia: string | null): Promise<void> {
  if (tabla === 'nube_subs') {
    await sql`update nube_subs set estado = ${'activa'}, vigencia = ${vigencia}, updated_at = now()
              where stripe_subscription_id = ${subId}
                and origen <> 'manual'
                and revocado_en is null`;
    return;
  }
  await sql`update pos_ia_subs set estado = ${'activa'}, vigencia = ${vigencia}, updated_at = now()
            where stripe_subscription_id = ${subId}
              and origen <> 'manual'
              and revocado_en is null`;
}

// Toda escritura keyed por id de suscripción excluye origen='manual': una concesión
// del operador (bin/pos_ia_activar.mjs) no la deshace el webhook de una suscripción
// vieja que la fila todavía recuerda.
async function porFpSetEstado(sql: Sql, tabla: TablaPorFp, subId: string, estado: 'morosa' | 'cancelada'): Promise<void> {
  if (tabla === 'nube_subs') {
    if (estado === 'cancelada') {
      await sql`update nube_subs set estado = ${estado}, cancela_al_fin = false, cancela_en = null, updated_at = now()
                where stripe_subscription_id = ${subId}
                  and origen <> 'manual'`;
    } else {
      await sql`update nube_subs set estado = ${estado}, updated_at = now()
                where stripe_subscription_id = ${subId}
                  and origen <> 'manual'
                  and revocado_en is null`;
    }
    return;
  }
  if (estado === 'cancelada') {
    // La cancelación ya surtió efecto en Stripe: la bandera/fecha que veníamos
    // arrastrando de /pos-ia/cancelar cumplió su propósito. Se limpia aquí (I2) para
    // que, si el cliente vuelve a contratar más tarde, fulfillPosIa no encuentre un
    // rastro viejo — aunque también lo limpia por su cuenta, por si acaso.
    await sql`update pos_ia_subs set estado = ${estado}, cancela_al_fin = false, cancela_en = null, updated_at = now()
              where stripe_subscription_id = ${subId}
                and origen <> 'manual'`;
    return;
  }
  // 'morosa': el cobro falló pero la suscripción sigue viva en Stripe con el mismo
  // cancel_at_period_end de antes — no se toca cancela_al_fin/cancela_en aquí, o se
  // borraría una cancelación programada legítima que el cliente ya había pedido.
  await sql`update pos_ia_subs set estado = ${estado}, updated_at = now()
            where stripe_subscription_id = ${subId}
              and origen <> 'manual'
              and revocado_en is null`;
}

async function fulfillPosIa(sql: Sql, obj: any): Promise<void> {
  const ref = obj.client_reference_id;
  const fp = typeof ref === 'string' ? ref.toLowerCase() : ref; // M10: minúsculas
  const subId = String(obj.subscription ?? '');
  if (!esFp(fp) || !subId) return;
  const customer = String(obj.customer ?? '');
  await sql`insert into pos_ia_subs (fp, estado, vigencia, origen, stripe_customer_id, stripe_subscription_id)
            values (${fp}, 'activa', ${null}, 'stripe', ${customer || null}, ${subId})
            on conflict (fp) do update
            set estado = 'activa',
                origen = 'stripe',
                stripe_customer_id = excluded.stripe_customer_id,
                stripe_subscription_id = excluded.stripe_subscription_id,
                cancela_al_fin = false,
                cancela_en = null,
                revocado_en = null,
                updated_at = now()`;
}

/** Alta (o recontratación) del plan Nexus Nube: espejo de fulfillPosIa sobre nube_subs. */
async function fulfillNube(sql: Sql, obj: any): Promise<void> {
  const ref = obj.client_reference_id;
  const fp = typeof ref === 'string' ? ref.toLowerCase() : ref; // M10: minúsculas
  const subId = String(obj.subscription ?? '');
  if (!esFp(fp) || !subId) return;
  const customer = String(obj.customer ?? '');
  await sql`insert into nube_subs (fp, estado, vigencia, origen, stripe_customer_id, stripe_subscription_id)
            values (${fp}, 'activa', ${null}, 'stripe', ${customer || null}, ${subId})
            on conflict (fp) do update
            set estado = 'activa',
                origen = 'stripe',
                stripe_customer_id = excluded.stripe_customer_id,
                stripe_subscription_id = excluded.stripe_subscription_id,
                cancela_al_fin = false,
                cancela_en = null,
                revocado_en = null,
                updated_at = now()`;
}

function subIdDeInvoice(obj: any): string {
  // El campo cambió entre versiones de la API de Stripe: viejo obj.subscription,
  // nuevo obj.parent.subscription_details.subscription.
  return String(obj.subscription ?? obj.parent?.subscription_details?.subscription ?? '');
}

function vigenciaDeInvoice(obj: any): string | null {
  const linea = obj.lines?.data?.[0];
  const fin = Number(linea?.period?.end ?? obj.period_end ?? 0);
  return fin > 0 ? new Date(fin * 1000).toISOString().slice(0, 10) : null;
}

function priceIdDeInvoice(obj: any): string | null {
  const linea = obj.lines?.data?.[0];
  return linea?.price?.id ?? linea?.pricing?.price_details?.price ?? null;
}

/** Renovación (o primer cobro si llegó antes que el checkout.completed). */
async function aplicarInvoicePagada(sql: Sql, obj: any, enviarCorreoFn: EnviarCorreo, genCodigoFn: () => string): Promise<void> {
  const subId = subIdDeInvoice(obj);
  if (!subId) return;
  const vig = vigenciaDeInvoice(obj);
  const existe = await sql<{ id: number }[]>`select id from suscripciones where stripe_subscription_id = ${subId}`;
  if (existe.length > 0) {
    await sql`update suscripciones set estado = 'activa', vigencia = ${vig}, updated_at = now()
              where stripe_subscription_id = ${subId}`;
    return;
  }
  // Primer invoice antes del checkout.completed: crea la fila para no perder la vigencia.
  const plan = planDeStripePrice(priceIdDeInvoice(obj)) ?? 'base';
  const email = String(obj.customer_email ?? '');
  const customer = String(obj.customer ?? '');
  const codigo = genCodigoFn();
  await sql`insert into suscripciones (plan, estado, vigencia, stripe_customer_id, stripe_subscription_id, email, codigo_activacion)
            values (${plan}, 'activa', ${vig}, ${customer || null}, ${subId}, ${email || null}, ${codigo})
            on conflict (stripe_subscription_id) do nothing`;
  if (email) await enviarCorreoFn(correoSuscripcion({ email, codigo, plan }));
}

type DepsWebhook = DepsEvento & { verificarFn?: VerificarFirma };

/** POST /stripe/webhook: verifica la firma sobre el raw body y procesa el evento. */
export async function rutaStripeWebhook(
  sql: Sql, raw: string, firma: string, deps: DepsWebhook = {},
): Promise<{ code: number; body: object }> {
  const verificarFn = deps.verificarFn ?? verificarFirmaStripe;
  const evento = await verificarFn(raw, firma);
  if (!evento) return { code: 400, body: { ok: false, error: 'Firma de webhook inválida' } };
  return procesarEventoStripe(sql, evento, deps);
}
