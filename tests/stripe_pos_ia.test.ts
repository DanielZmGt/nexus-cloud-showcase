// [showcase excerpt] Cases that exercise the licensing subsystem were removed.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { crearCheckout, procesarEventoStripe } from '../src/stripe.js';
import { conBegin } from './lib/fake_sql_tx.js';

const FP = 'c'.repeat(64);

function fakeSql(routes: (q: string, vals: any[]) => any[] | undefined = () => []) {
  const calls: { q: string; vals: any[] }[] = [];
  const fn: any = (strings: TemplateStringsArray, ...vals: any[]) => {
    const q = strings.join('$');
    calls.push({ q, vals });
    return Promise.resolve(routes(q, vals) ?? []);
  };
  fn.calls = calls;
  fn.q = (frag: string) => calls.filter((c) => c.q.includes(frag));
  return conBegin(fn);
}

beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  vi.stubEnv('STRIPE_PRICE_POS_IA', 'price_pos_ia');
  vi.stubEnv('STRIPE_PRICE_CONT_IA', 'price_cia');
  vi.stubEnv('LANDING_URL', 'https://www.example.com');
  vi.stubEnv('STRIPE_OXXO', '');
  vi.stubEnv('LANDING_TOKEN', 'tok_landing');
});

describe('crearCheckout del asistente del POS', () => {
  // Hallazgo I4: /checkout tiene CORS abierto y antes aceptaba cualquier fp sin
  // autenticación — cualquiera podía pedirle un checkout con el fp de OTRO
  // comerciante y, al pagar, fulfillPosIa le pisaba el stripe_subscription_id a la
  // víctima. Ahora el producto por-fp exige el mismo LANDING_TOKEN que ya protege
  // /pos-ia/*.
  it('401 sin token del landing, y NO llega a tocar Stripe (I4)', async () => {
    const crear = vi.fn(async () => ({ url: 'u' }));
    const r = await crearCheckout({ producto: 'pos_asistente_ia', fp: FP }, crear, '');
    expect(r.code).toBe(401);
    expect(crear).not.toHaveBeenCalled();
  });

  it('401 con token equivocado, antes incluso de validar el fp', async () => {
    const crear = vi.fn(async () => ({ url: 'u' }));
    const r = await crearCheckout({ producto: 'pos_asistente_ia', fp: 'no-es-un-fp' }, crear, 'tok_falso');
    expect(r.code).toBe(401);
    expect(crear).not.toHaveBeenCalled();
  });

  it('400 sin fp: sin el fp el webhook no sabria a que equipo darle la suscripcion', async () => {
    const crear = vi.fn(async () => ({ url: 'u' }));
    const r = await crearCheckout({ producto: 'pos_asistente_ia' }, crear, 'tok_landing');
    expect(r.code).toBe(400);
    expect(crear).not.toHaveBeenCalled();
  });

  it('400 si el fp no es un sha256 hex (con token válido)', async () => {
    const r = await crearCheckout({ producto: 'pos_asistente_ia', fp: 'ABC' }, async () => ({ url: 'u' }), 'tok_landing');
    expect(r.code).toBe(400);
  });

  it('lleva el fp en client_reference_id y es suscripcion, solo tarjeta', async () => {
    vi.stubEnv('STRIPE_OXXO', '1');
    let params: any = null;
    const r = await crearCheckout(
      { producto: 'pos_asistente_ia', fp: FP },
      async (p) => { params = p; return { url: 'u' }; },
      'tok_landing',
    );
    expect(r.code).toBe(200);
    expect(params.mode).toBe('subscription');
    expect(params.client_reference_id).toBe(FP);
    expect(params.line_items).toEqual([{ price: 'price_pos_ia', quantity: 1 }]);
    expect(params.metadata.producto).toBe('pos_asistente_ia');
    expect(params.payment_method_types).toEqual(['card']);
  });

  it('los productos que no son del asistente siguen sin exigir fp ni token', async () => {
    const r = await crearCheckout({ producto: 'cont_ia' }, async () => ({ url: 'u' }));
    expect(r.code).toBe(200);
  });
});

describe('webhook — alta del asistente del POS', () => {
  const sesion = {
    id: 'evt_1',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_1', mode: 'subscription', payment_status: 'paid',
        subscription: 'sub_pos_1', customer: 'cus_1', client_reference_id: FP,
        metadata: { producto: 'pos_asistente_ia' },
      },
    },
  };

  it('da de alta el fp en pos_ia_subs, no en suscripciones', async () => {
    const sql = fakeSql();
    const r = await procesarEventoStripe(sql, sesion);
    expect(r.code).toBe(200);
    const alta = sql.q('pos_ia_subs');
    expect(alta.length).toBeGreaterThan(0);
    expect(JSON.stringify(alta[0].vals)).toContain(FP);
    expect(JSON.stringify(alta[0].vals)).toContain('sub_pos_1');
    expect(sql.q('insert into suscripciones')).toHaveLength(0);
  });

  it('sin client_reference_id no escribe nada: no hay a quien darsela', async () => {
    const sinFp = JSON.parse(JSON.stringify(sesion));
    sinFp.data.object.client_reference_id = null;
    const sql = fakeSql();
    await procesarEventoStripe(sql, sinFp);
    expect(sql.q('pos_ia_subs')).toHaveLength(0);
  });

  it('un client_reference_id que no es un fp se ignora', async () => {
    const malFp = JSON.parse(JSON.stringify(sesion));
    malFp.data.object.client_reference_id = 'no-es-un-fp';
    const sql = fakeSql();
    await procesarEventoStripe(sql, malFp);
    expect(sql.q('pos_ia_subs')).toHaveLength(0);
  });

  it('una suscripcion de contabilidad NO toca pos_ia_subs', async () => {
    const cont = JSON.parse(JSON.stringify(sesion));
    cont.data.object.metadata = { producto: 'cont_ia', plan: 'ia' };
    cont.data.object.client_reference_id = null;
    const sql = fakeSql();
    await procesarEventoStripe(sql, cont);
    expect(sql.q('pos_ia_subs')).toHaveLength(0);
    expect(sql.q('insert into suscripciones').length).toBeGreaterThan(0);
  });
});

describe('webhook — renovacion y baja del asistente del POS', () => {
  const invoice = {
    id: 'evt_2',
    type: 'invoice.paid',
    data: {
      object: {
        subscription: 'sub_pos_1', customer: 'cus_1',
        lines: { data: [{ period: { end: 1801526400 }, price: { id: 'price_pos_ia' } }] },
      },
    },
  };

  it('invoice.paid extiende la vigencia de la fila del POS', async () => {
    const sql = fakeSql((q) => (q.includes('from pos_ia_subs') ? [{ fp: FP }] : []));
    await procesarEventoStripe(sql, invoice);
    const upd = sql.q('update pos_ia_subs');
    expect(upd.length).toBeGreaterThan(0);
    expect(JSON.stringify(upd[0].vals)).toContain('sub_pos_1');
  });

  it('invoice.paid de una suscripcion ajena no toca pos_ia_subs', async () => {
    const ajena = JSON.parse(JSON.stringify(invoice));
    ajena.data.object.lines.data[0].price.id = 'price_cia';
    const sql = fakeSql(() => []);
    await procesarEventoStripe(sql, ajena);
    expect(sql.q('update pos_ia_subs')).toHaveLength(0);
    expect(sql.q('suscripciones').length).toBeGreaterThan(0);
  });

  it('invoice.paid del asistente que llega ANTES del checkout no crea una suscripcion de contabilidad', async () => {
    const sql = fakeSql(() => []);
    await procesarEventoStripe(sql, invoice);
    expect(sql.q('insert into suscripciones')).toHaveLength(0);
    expect(sql.q('update suscripciones')).toHaveLength(0);
  });

  it('invoice.payment_failed del asistente sin fila tampoco toca suscripciones', async () => {
    const sql = fakeSql(() => []);
    await procesarEventoStripe(sql, {
      id: 'evt_5', type: 'invoice.payment_failed',
      data: { object: { subscription: 'sub_pos_9', lines: { data: [{ price: { id: 'price_pos_ia' } }] } } },
    });
    expect(sql.q('update suscripciones')).toHaveLength(0);
  });

  it('customer.subscription.deleted cancela la fila del POS', async () => {
    const sql = fakeSql((q) => (q.includes('from pos_ia_subs') ? [{ fp: FP }] : []));
    await procesarEventoStripe(sql, {
      id: 'evt_3', type: 'customer.subscription.deleted', data: { object: { id: 'sub_pos_1' } },
    });
    const upd = sql.q('update pos_ia_subs');
    expect(upd.length).toBeGreaterThan(0);
    expect(JSON.stringify(upd[0].vals)).toContain('cancelada');
  });

  // I2: al cancelarse de verdad, se limpia la bandera/fecha que hubiera quedado de
  // un /pos-ia/cancelar anterior — si no, una recontratación futura hereda un
  // "cancela_al_fin: true" fantasma (ver el otro caso de I2 más abajo, en fulfillPosIa).
  it('customer.subscription.deleted (I2) también limpia cancela_al_fin/cancela_en', async () => {
    const sql = fakeSql((q) => (q.includes('from pos_ia_subs') ? [{ fp: FP }] : []));
    await procesarEventoStripe(sql, {
      id: 'evt_3b', type: 'customer.subscription.deleted', data: { object: { id: 'sub_pos_1' } },
    });
    const upd = sql.q('update pos_ia_subs')[0];
    expect(upd.q).toContain('cancela_al_fin = false');
    expect(upd.q).toContain('cancela_en = null');
  });

  it('invoice.payment_failed deja la suscripcion del POS fuera de estado activa', async () => {
    const sql = fakeSql((q) => (q.includes('from pos_ia_subs') ? [{ fp: FP }] : []));
    await procesarEventoStripe(sql, {
      id: 'evt_4', type: 'invoice.payment_failed', data: { object: { subscription: 'sub_pos_1' } },
    });
    const upd = sql.q('update pos_ia_subs');
    expect(upd.length).toBeGreaterThan(0);
    expect(JSON.stringify(upd[0].vals)).not.toContain('activa');
  });

  // 'morosa' no borra cancela_al_fin/cancela_en: la suscripción sigue viva en
  // Stripe con el cancel_at_period_end de antes; si se limpiara aquí se perdería
  // una cancelación programada legítima que el cliente ya había pedido.
  it('invoice.payment_failed NO toca cancela_al_fin/cancela_en (a diferencia de cancelada)', async () => {
    const sql = fakeSql((q) => (q.includes('from pos_ia_subs') ? [{ fp: FP }] : []));
    await procesarEventoStripe(sql, {
      id: 'evt_4b', type: 'invoice.payment_failed', data: { object: { subscription: 'sub_pos_1' } },
    });
    const upd = sql.q('update pos_ia_subs')[0];
    expect(upd.q).not.toContain('cancela_al_fin');
    expect(upd.q).not.toContain('cancela_en');
  });

  // I2 (caso principal del hallazgo): al recontratar, fulfillPosIa hace el upsert
  // que reactiva la fila — si no limpia cancela_al_fin/cancela_en ahí, /cuenta
  // sigue mostrando "cancela el <fecha vieja>, no se te vuelve a cobrar" el mismo
  // día en que se le acaba de volver a cobrar.
  it('I2 — recontratar (fulfillPosIa) limpia cancela_al_fin y cancela_en del ciclo anterior', async () => {
    const sql = fakeSql();
    const recontratacion = {
      id: 'evt_recontrata',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_2', mode: 'subscription', payment_status: 'paid',
          subscription: 'sub_pos_2', customer: 'cus_2', client_reference_id: FP,
          metadata: { producto: 'pos_asistente_ia' },
        },
      },
    };
    await procesarEventoStripe(sql, recontratacion);
    const alta = sql.q('pos_ia_subs')[0];
    expect(alta.q).toContain('cancela_al_fin = false');
    expect(alta.q).toContain('cancela_en = null');
  });
});

// W0: un reembolso o un contracargo sobre el cobro de una suscripción del Asistente
// la revoca, igual que ya revocaba una licencia comprada. El cargo de Stripe (API
// dahlia) ya no trae `invoice`: el payment_intent se resuelve a la suscripción con
// `subDePagoFn` (en producción, invoicePayments.list). Los tests lo inyectan.
describe('webhook — reembolso y contracargo del asistente del POS', () => {
  const subDePago = (mapa: Record<string, string>) => async (pi: string) => mapa[pi] ?? null;
  const filaPosIa = (q: string) => (q.includes('from pos_ia_subs') ? [{ fp: FP }] : []);

  it('charge.refunded sobre el cobro de una suscripción del asistente la deja cancelada', async () => {
    const sql = fakeSql(filaPosIa);
    const r = await procesarEventoStripe(sql, {
      id: 'evt_ref_1', type: 'charge.refunded', data: { object: { payment_intent: 'pi_sub_1' } },
    }, { subDePagoFn: subDePago({ pi_sub_1: 'sub_pos_1' }), cancelarSubFn: async () => {} });
    expect(r.code).toBe(200);
    const upd = sql.q('update pos_ia_subs');
    expect(upd).toHaveLength(1);
    expect(upd[0].vals).toContain('cancelada');
    expect(upd[0].vals).toContain('sub_pos_1');
    expect(sql.q('insert into pago_eventos')).toHaveLength(1);
  });

  it('charge.dispute.created hace lo mismo', async () => {
    const sql = fakeSql(filaPosIa);
    await procesarEventoStripe(sql, {
      id: 'evt_dis_1', type: 'charge.dispute.created', data: { object: { payment_intent: 'pi_sub_2', charge: 'ch_2' } },
    }, { subDePagoFn: subDePago({ pi_sub_2: 'sub_pos_2' }), cancelarSubFn: async () => {} });
    const upd = sql.q('update pos_ia_subs');
    expect(upd).toHaveLength(1);
    expect(upd[0].vals).toContain('cancelada');
    expect(upd[0].vals).toContain('sub_pos_2');
  });

  it('un payment_intent que no es de ninguna suscripción no toca pos_ia_subs', async () => {
    const sql = fakeSql(filaPosIa);
    await procesarEventoStripe(sql, {
      id: 'evt_ref_2', type: 'charge.refunded', data: { object: { payment_intent: 'pi_suelto' } },
    }, { subDePagoFn: subDePago({}) });
    expect(sql.q('update pos_ia_subs')).toHaveLength(0);
  });

  it('si Stripe no responde, el webhook falla sin registrar el evento (Stripe reintenta)', async () => {
    const sql = fakeSql(filaPosIa);
    const r = await procesarEventoStripe(sql, {
      id: 'evt_ref_4', type: 'charge.refunded', data: { object: { payment_intent: 'pi_sub_1' } },
    }, { subDePagoFn: async () => { throw new Error('stripe caido'); } });
    expect(r.code).toBe(503);
    expect(sql.q('insert into pago_eventos')).toHaveLength(0);
  });
});

// W0: una concesión manual (bin/pos_ia_activar.mjs, origen='manual') no la pisa un
// webhook que llega por id de suscripción: ni la renovación, ni el cobro fallido, ni
// la baja, ni un reembolso. Antes la baja de una suscripción vieja le cancelaba al
// cliente la concesión que el operador le había dado después.
describe('webhook — una concesión manual sobrevive a los webhooks', () => {
  const filaPosIa = (q: string) => (q.includes('from pos_ia_subs') ? [{ fp: FP }] : []);
  const eventos = [
    { id: 'evt_m1', type: 'invoice.paid', data: { object: { subscription: 'sub_pos_1', lines: { data: [{ period: { end: 1801526400 } }] } } } },
    { id: 'evt_m2', type: 'invoice.payment_failed', data: { object: { subscription: 'sub_pos_1' } } },
    { id: 'evt_m3', type: 'customer.subscription.deleted', data: { object: { id: 'sub_pos_1' } } },
    { id: 'evt_m4', type: 'charge.refunded', data: { object: { payment_intent: 'pi_sub_1' } } },
  ];

  for (const ev of eventos) {
    it(`${ev.type}: el UPDATE por suscripción excluye las filas origen='manual'`, async () => {
      const sql = fakeSql(filaPosIa);
      await procesarEventoStripe(sql, ev, { subDePagoFn: async () => 'sub_pos_1', cancelarSubFn: async () => {} });
      const upd = sql.q('update pos_ia_subs');
      expect(upd).toHaveLength(1);
      expect(upd[0].q).toMatch(/where stripe_subscription_id = \$\s+and origen <> 'manual'/);
    });
  }

});

// W0b: revocar por contracargo es definitivo. Marcar la fila no basta: si la suscripción
// sigue viva en Stripe, el siguiente invoice.paid la reactivaba. Ahora el reembolso o la
// disputa (1) cancelan la suscripción en Stripe de inmediato y (2) dejan revocado_en, que
// invoice.paid respeta aunque Stripe vuelva a cobrar.
describe('webhook — un contracargo revoca para siempre', () => {
  // Fake con estado para UNA fila de pos_ia_subs: aplica cada UPDATE según las guardas que
  // trae el SQL, para que «invoice.paid después del reembolso» se pueda observar.
  function filaConEstado() {
    const fila = { fp: FP, estado: 'activa', origen: 'stripe', stripe_subscription_id: 'sub_pos_1', revocado_en: null as string | null, vigencia: null as string | null };
    const sql = fakeSql((q, vals) => {
      if (q.includes('from pos_ia_subs where stripe_subscription_id')) return vals[0] === fila.stripe_subscription_id ? [{ fp: FP }] : [];
      if (q.startsWith('update pos_ia_subs')) {
        if (!vals.includes(fila.stripe_subscription_id)) return [];
        if (q.includes("origen <> 'manual'") && fila.origen === 'manual') return [];
        if (q.includes('revocado_en is null') && fila.revocado_en !== null) return [];
        if (q.includes('revocado_en = now()')) fila.revocado_en = '2026-11-23T00:00:00Z';
        if (q.includes('vigencia =')) fila.vigencia = vals[1];
        fila.estado = String(vals[0]);
      }
      return [];
    });
    return { fila, sql };
  }
  const reembolso = { id: 'evt_rv_1', type: 'charge.refunded', data: { object: { payment_intent: 'pi_sub_1' } } };
  const renovacion = {
    id: 'evt_rv_2', type: 'invoice.paid',
    data: { object: { subscription: 'sub_pos_1', lines: { data: [{ period: { end: 1801526400 }, price: { id: 'price_pos_ia' } }] } } },
  };

  it('un reembolso seguido de invoice.paid deja la fila cancelada', async () => {
    const { fila, sql } = filaConEstado();
    await procesarEventoStripe(sql, reembolso, { subDePagoFn: async () => 'sub_pos_1', cancelarSubFn: async () => {} });
    expect(fila.estado).toBe('cancelada');
    expect(fila.revocado_en).not.toBeNull();
    await procesarEventoStripe(sql, renovacion);
    expect(fila.estado).toBe('cancelada');
  });

  it('el reembolso cancela la suscripción en Stripe con su id', async () => {
    const { sql } = filaConEstado();
    const cancelar = vi.fn(async (_subId: string) => {});
    await procesarEventoStripe(sql, reembolso, { subDePagoFn: async () => 'sub_pos_1', cancelarSubFn: cancelar });
    expect(cancelar).toHaveBeenCalledTimes(1);
    expect(cancelar).toHaveBeenCalledWith('sub_pos_1');
  });

  it('una disputa también cancela en Stripe', async () => {
    const { sql } = filaConEstado();
    const cancelar = vi.fn(async (_subId: string) => {});
    await procesarEventoStripe(sql, { id: 'evt_rv_3', type: 'charge.dispute.created', data: { object: { payment_intent: 'pi_sub_1' } } },
      { subDePagoFn: async () => 'sub_pos_1', cancelarSubFn: cancelar });
    expect(cancelar).toHaveBeenCalledWith('sub_pos_1');
  });

  it('si la cancelación en Stripe falla, la fila queda revocada, se registra el id y el webhook responde 200', async () => {
    const { fila, sql } = filaConEstado();
    const errores = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await procesarEventoStripe(sql, reembolso, {
      subDePagoFn: async () => 'sub_pos_1', cancelarSubFn: async () => { throw new Error('stripe caido'); },
    });
    expect(r.code).toBe(200);
    expect(fila.estado).toBe('cancelada');
    expect(fila.revocado_en).not.toBeNull();
    expect(errores.mock.calls.some((c) => String(c[0]).includes('sub_pos_1'))).toBe(true);
    expect(sql.q('insert into pago_eventos')).toHaveLength(1);
    errores.mockRestore();
  });

  it('un cargo que no es de una suscripción del asistente no cancela nada en Stripe', async () => {
    const sql = fakeSql(() => []);
    const cancelar = vi.fn(async (_subId: string) => {});
    await procesarEventoStripe(sql, reembolso, { subDePagoFn: async () => 'sub_de_contabilidad', cancelarSubFn: cancelar });
    expect(cancelar).not.toHaveBeenCalled();
    expect(sql.q('update pos_ia_subs')).toHaveLength(0);
  });

  it('recontratar (checkout nuevo) limpia revocado_en: es otra suscripción, pagada', async () => {
    const sql = fakeSql();
    await procesarEventoStripe(sql, {
      id: 'evt_rv_4', type: 'checkout.session.completed',
      data: { object: { mode: 'subscription', payment_status: 'paid', subscription: 'sub_pos_9', client_reference_id: FP, metadata: { producto: 'pos_asistente_ia' } } },
    });
    expect(sql.q('insert into pos_ia_subs')[0].q).toContain('revocado_en = null');
  });
});

// M10: esFp acepta mayúsculas, pero toda consulta por fp (posIaActiva, /cuenta) usa el fp
// en minúsculas. Un client_reference_id en mayúsculas creaba una fila que nadie encontraba:
// el cliente pagaba y no tenía el Asistente. El fp se normaliza al entrar.
describe('M10 — el fp se guarda en minúsculas', () => {
  it('checkout.session.completed con client_reference_id en mayúsculas da de alta el fp en minúsculas', async () => {
    const sql = fakeSql();
    await procesarEventoStripe(sql, {
      id: 'evt_m10_1', type: 'checkout.session.completed',
      data: { object: { mode: 'subscription', payment_status: 'paid', subscription: 'sub_m10', client_reference_id: 'C'.repeat(64), metadata: { producto: 'pos_asistente_ia' } } },
    });
    const alta = sql.q('insert into pos_ia_subs');
    expect(alta).toHaveLength(1);
    expect(alta[0].vals).toContain('c'.repeat(64));
    expect(alta[0].vals).not.toContain('C'.repeat(64));
  });

  it('crearCheckout manda el fp en minúsculas en client_reference_id', async () => {
    let params: any = null;
    await crearCheckout({ producto: 'pos_asistente_ia', fp: 'C'.repeat(64) }, async (p) => { params = p; return { url: 'u' }; }, 'tok_landing');
    expect(params.client_reference_id).toBe('c'.repeat(64));
  });
});

// Rev. 4 (decisión de Daniel, 2026-11-23): sólo un reembolso TOTAL, o una disputa, revoca.
// Un reembolso parcial (amount_refunded < amount) se registra y no cambia nada.
describe('rev. 4 — sólo el reembolso total revoca', () => {
  const filaPosIa = (q: string) => (q.includes('from pos_ia_subs') ? [{ fp: FP }] : []);
  const cargo = (amount_refunded: number) => ({
    id: `evt_r4_${amount_refunded}`, type: 'charge.refunded',
    data: { object: { payment_intent: 'pi_sub_1', amount: 10000, amount_refunded } },
  });

  it('parcial: la fila sigue activa, no se cancela en Stripe ni se consulta, y queda en el log', async () => {
    const sql = fakeSql(filaPosIa);
    const cancelar = vi.fn(async (_s: string) => {});
    const resolver = vi.fn(async () => 'sub_pos_1');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const r = await procesarEventoStripe(sql, cargo(2500), { subDePagoFn: resolver, cancelarSubFn: cancelar });
    expect(r.code).toBe(200);
    expect(sql.q('update pos_ia_subs')).toHaveLength(0);
    expect(sql.q('update licencias')).toHaveLength(0);
    expect(cancelar).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
    expect(log.mock.calls.some((c) => String(c[0]).includes('parcial') && String(c[0]).includes('pi_sub_1'))).toBe(true);
    expect(sql.q('insert into pago_eventos')).toHaveLength(1);
    log.mockRestore();
  });

  it('total: revoca y cancela en Stripe', async () => {
    const sql = fakeSql(filaPosIa);
    const cancelar = vi.fn(async (_s: string) => {});
    await procesarEventoStripe(sql, cargo(10000), { subDePagoFn: async () => 'sub_pos_1', cancelarSubFn: cancelar });
    const upd = sql.q('update pos_ia_subs');
    expect(upd).toHaveLength(1);
    expect(upd[0].vals).toContain('cancelada');
    expect(upd[0].q).toContain('revocado_en = now()');
    expect(cancelar).toHaveBeenCalledWith('sub_pos_1');
  });

  it('disputa: revoca aunque el cargo no traiga montos de reembolso', async () => {
    const sql = fakeSql(filaPosIa);
    const cancelar = vi.fn(async (_s: string) => {});
    await procesarEventoStripe(sql, {
      id: 'evt_r4_dis', type: 'charge.dispute.created', data: { object: { payment_intent: 'pi_sub_1', amount: 10000 } },
    }, { subDePagoFn: async () => 'sub_pos_1', cancelarSubFn: cancelar });
    expect(sql.q('update pos_ia_subs')[0].vals).toContain('cancelada');
    expect(cancelar).toHaveBeenCalledWith('sub_pos_1');
  });
});
