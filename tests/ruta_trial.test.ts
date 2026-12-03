// [showcase excerpt] Registration and verification cases only; e-mail copy tests removed.
import { describe, it, expect } from 'vitest';
import { rutaTrialRegistro, rutaTrialVerificar } from '../src/rutas.js';
import type { Correo } from '../src/correo.js';
import { crearRateLimiter } from '../src/ratelimit.js';
import { conBegin } from './lib/fake_sql_tx.js';

// Lo que corre dentro de `begin` se descarta de `calls` si el callback lanza
// (ver tests/lib/fake_sql_tx.ts), así `calls` sólo tiene lo confirmado.
// Sin ruta propia, `insert into trials … returning id` devuelve una fila: el insert
// ganó. Una ruta que devuelve [] para él simula que otro registro del mismo correo
// ganó la carrera (`on conflict (email) do nothing`).
function fakeSql(routes: (q: string, vals: any[]) => any[] | undefined = () => undefined) {
  const calls: { q: string; vals: any[] }[] = [];
  const fn: any = (strings: TemplateStringsArray, ...vals: any[]) => {
    const q = strings.join('$');
    calls.push({ q, vals });
    try { return Promise.resolve(routes(q, vals) ?? (q.includes('insert into trials') ? [{ id: 1 }] : [])); } catch (e) { return Promise.reject(e); }
  };
  fn.calls = calls;
  fn.q = (frag: string) => calls.filter((c) => c.q.includes(frag));
  return conBegin(fn);
}

const urlOk = async () => 'https://signed.example/POSSetup.exe';

describe('rutaTrialRegistro', () => {
  it('400 con email inválido o vacío', async () => {
    expect((await rutaTrialRegistro(fakeSql(), { email: 'noesemail' })).code).toBe(400);
    expect((await rutaTrialRegistro(fakeSql(), {})).code).toBe(400);
  });

  it('kill-switch: con trialsOff devuelve 503 sin insertar ni mandar correo', async () => {
    const enviados: Correo[] = [];
    const sql = fakeSql();
    const r = await rutaTrialRegistro(sql, { email: 'ana@x.mx' }, {
      enviarCorreoFn: async (c) => { enviados.push(c); return true; },
      urlFn: urlOk,
      genCodigoFn: () => 'X32',
      trialsOff: true,
    });
    expect(r.code).toBe(503);
    expect(sql.calls.length).toBe(0);
    expect(enviados).toHaveLength(0);
  });

  it('registro nuevo: inserta trials con token de verificación + descarga_codigos, manda correo con enlace de confirmación', async () => {
    const enviados: Correo[] = [];
    const sql = fakeSql();
    const r = await rutaTrialRegistro(sql, { nombre: 'Ana', email: 'ANA@x.mx', empresa: 'Tienda' }, {
      enviarCorreoFn: async (c) => { enviados.push(c); return true; },
      urlFn: urlOk,
      genCodigoFn: () => 'TRIAL32',
      genTokenFn: () => 'TOK123',
    });
    expect(r.code).toBe(200);
    expect((r.body as any)).toEqual({ ok: true, codigo: 'TRIAL32', url: 'https://signed.example/POSSetup.exe', correo_enviado: true });
    const ins = sql.q('insert into trials');
    expect(ins).toHaveLength(1);
    expect(ins[0].vals[0]).toBe('ana@x.mx');
    expect(ins[0].vals).toContain('TOK123');
    expect(sql.q('insert into descarga_codigos')).toHaveLength(1);
    expect(enviados).toHaveLength(1);
    expect(enviados[0].to).toBe('ana@x.mx');
    expect(enviados[0].html).toContain('TRIAL32');
    expect(enviados[0].html).toContain('/api-op/trial/verificar?token=TOK123');
    expect(enviados[0].asunto).toContain('7 días');
  });

  it('dos registros simultáneos del mismo correo: el que pierde el insert no devuelve código, sigue el reenvío', async () => {
    const enviados: Correo[] = [];
    let lecturas = 0;
    const sql = fakeSql((q) => {
      // La primera lectura no ve fila (la carrera); el insert choca con el índice
      // único; la relectura ve la fila del ganador.
      if (q.includes('select codigo_descarga')) {
        lecturas++;
        return lecturas === 1 ? [] : [{ codigo_descarga: 'GANADOR32', verif_token: 'tv', email_verificado: false, nombre: 'Dueña' }];
      }
      if (q.includes('insert into trials')) return [];
      return undefined;
    });
    const r = await rutaTrialRegistro(sql, { nombre: 'Intruso', email: 'ana@x.mx' }, {
      enviarCorreoFn: async (c) => { enviados.push(c); return true; },
      urlFn: urlOk,
      genCodigoFn: () => 'PERDEDOR32',
      genTokenFn: () => 'TOKP',
    });
    expect(r.code).toBe(200);
    expect(r.body).toEqual({ ok: true, reenviado: true });
    expect(JSON.stringify(r.body)).not.toContain('32');
    expect(sql.q('insert into trials')[0].q).toContain('on conflict (email) do nothing');
    expect(sql.q('insert into descarga_codigos')).toHaveLength(0);
    expect(enviados).toHaveLength(1);
    expect(enviados[0].html).toContain('GANADOR32');
    expect(enviados[0].html).not.toContain('PERDEDOR32');
    expect(enviados[0].html).not.toContain('Intruso');
  });

  it('email ya registrado y verificado: el código NO va en la respuesta, se reenvía al buzón una vez', async () => {
    const enviados: Correo[] = [];
    let urlPedida = 0;
    const sql = fakeSql((q) => (q.includes('select codigo_descarga') ? [{ codigo_descarga: 'VIEJO32', verif_token: 'tv', email_verificado: true }] : []));
    const r = await rutaTrialRegistro(sql, { email: 'ana@x.mx' }, {
      enviarCorreoFn: async (c) => { enviados.push(c); return true; },
      urlFn: async () => { urlPedida++; return 'https://signed.example/POSSetup.exe'; },
      genCodigoFn: () => 'NUEVO32',
      permitirReenvioFn: () => true,
    });
    expect(r.code).toBe(200);
    expect(r.body).toEqual({ ok: true, reenviado: true });
    expect(JSON.stringify(r.body)).not.toContain('VIEJO32');
    expect(urlPedida).toBe(0);
    expect(sql.q('insert into trials')).toHaveLength(0);
    expect(enviados).toHaveLength(1);
    expect(enviados[0].to).toBe('ana@x.mx');
    expect(enviados[0].html).toContain('VIEJO32');
    expect(enviados[0].html).not.toContain('/api-op/trial/verificar');
  });

  it('email ya registrado: la respuesta es idéntica esté o no verificado (no filtra estado)', async () => {
    const cuerpo = async (verificado: boolean) => (await rutaTrialRegistro(
      fakeSql((q) => (q.includes('select codigo_descarga') ? [{ codigo_descarga: 'VIEJO32', verif_token: 'tv', email_verificado: verificado }] : [])),
      { email: 'ana@x.mx' },
      { enviarCorreoFn: async () => true, urlFn: urlOk, permitirReenvioFn: () => true },
    )).body;
    expect(await cuerpo(true)).toEqual(await cuerpo(false));
  });

  it('reenvíos repetidos al mismo correo: el limitador corta y ya no manda correo', async () => {
    const enviados: Correo[] = [];
    const lim = crearRateLimiter(3, 3_600_000, () => 1_000);
    const deps = {
      enviarCorreoFn: async (c: Correo) => { enviados.push(c); return true; },
      urlFn: urlOk,
      permitirReenvioFn: (e: string) => lim.permitir(`trial-reenvio:${e}`),
    };
    const sql = fakeSql((q) => (q.includes('select codigo_descarga') ? [{ codigo_descarga: 'VIEJO32', verif_token: 'tv', email_verificado: true }] : []));
    const codigos: number[] = [];
    for (let i = 0; i < 5; i++) codigos.push((await rutaTrialRegistro(sql, { email: 'ana@x.mx' }, deps)).code);
    expect(codigos).toEqual([200, 200, 200, 429, 429]);
    expect(enviados).toHaveLength(3);
    const r = await rutaTrialRegistro(sql, { email: 'ana@x.mx' }, deps);
    expect(JSON.stringify(r.body)).not.toContain('VIEJO32');
  });

  it('el tope por defecto existe: sin inyectar limitador, un correo no recibe reenvíos ilimitados', async () => {
    const enviados: Correo[] = [];
    const sql = fakeSql((q) => (q.includes('select codigo_descarga') ? [{ codigo_descarga: 'VIEJO32', verif_token: 'tv', email_verificado: true }] : []));
    const codigos: number[] = [];
    for (let i = 0; i < 10; i++) {
      codigos.push((await rutaTrialRegistro(sql, { email: 'tope-default@x.mx' }, {
        enviarCorreoFn: async (c) => { enviados.push(c); return true; }, urlFn: urlOk,
      })).code);
    }
    expect(codigos).toContain(429);
    expect(enviados.length).toBeLessThan(10);
  });

  it('reenvío: el saludo usa el nombre guardado del dueño, nunca el que manda quien pide', async () => {
    const enviados: Correo[] = [];
    const sql = fakeSql((q) => (q.includes('select codigo_descarga') ? [{ codigo_descarga: 'VIEJO32', verif_token: 'tv', email_verificado: true, nombre: 'Ana' }] : []));
    await rutaTrialRegistro(sql, { email: 'ana@x.mx', nombre: 'Tu cuenta fue suspendida entra a malo' }, {
      enviarCorreoFn: async (c) => { enviados.push(c); return true; }, urlFn: urlOk, permitirReenvioFn: () => true,
    });
    expect(enviados).toHaveLength(1);
    expect(enviados[0].html).toContain('Hola Ana,');
    expect(enviados[0].html).not.toContain('suspendida');
  });

  it('reenvío a fila sin nombre guardado: saludo neutro aunque quien pide mande uno', async () => {
    const enviados: Correo[] = [];
    const sql = fakeSql((q) => (q.includes('select codigo_descarga') ? [{ codigo_descarga: 'VIEJO32', verif_token: 'tv', email_verificado: true, nombre: null }] : []));
    await rutaTrialRegistro(sql, { email: 'ana@x.mx', nombre: 'Intruso' }, {
      enviarCorreoFn: async (c) => { enviados.push(c); return true; }, urlFn: urlOk, permitirReenvioFn: () => true,
    });
    expect(enviados[0].html).toContain('Hola,');
    expect(enviados[0].html).not.toContain('Intruso');
  });

  it('fila vieja sin código: se le emite uno como a un registro nuevo y el correo lo lleva (nunca caja vacía)', async () => {
    const enviados: Correo[] = [];
    const sql = fakeSql((q) => {
      if (q.includes('select codigo_descarga')) return [{ codigo_descarga: null, verif_token: 'tv', email_verificado: true, nombre: null }];
      if (q.includes('update trials set codigo_descarga')) return [{ codigo_descarga: 'EMITIDO32' }];
      return [];
    });
    const r = await rutaTrialRegistro(sql, { email: 'ana@x.mx' }, {
      enviarCorreoFn: async (c) => { enviados.push(c); return true; }, urlFn: urlOk,
      genCodigoFn: () => 'EMITIDO32', permitirReenvioFn: () => true,
    });
    expect(r.body).toEqual({ ok: true, reenviado: true });
    const up = sql.q('update trials set codigo_descarga');
    expect(up).toHaveLength(1);
    expect(up[0].q).toContain('codigo_descarga is null');
    const dc = sql.q('insert into descarga_codigos');
    expect(dc).toHaveLength(1);
    expect(dc[0].vals[0]).toBe('EMITIDO32');
    expect(enviados[0].html).toContain('EMITIDO32');
  });

  it('registro nuevo: si falla la fila de descarga_codigos, la prueba tampoco queda (transacción)', async () => {
    const enviados: Correo[] = [];
    const sql = fakeSql((q) => {
      if (q.includes('insert into descarga_codigos')) throw new Error('falla simulada');
      return undefined;
    });
    await expect(rutaTrialRegistro(sql, { email: 'ana@x.mx' }, {
      enviarCorreoFn: async (c) => { enviados.push(c); return true; }, urlFn: urlOk, genCodigoFn: () => 'TRIAL32',
    })).rejects.toThrow('falla simulada');
    expect(sql.q('insert into trials')).toHaveLength(0);
    expect(sql.rolledBack.some((c: any) => c.q.includes('insert into trials'))).toBe(true);
    expect(enviados).toHaveLength(0);
  });

  it('fila vieja sin código: si falla la fila de descarga_codigos, el código no queda asignado y un reenvío lo repara', async () => {
    let falla = true;
    let asignado: string | null = null;
    const sql = fakeSql((q, vals) => {
      if (q.includes('select codigo_descarga, verif_token')) return [{ codigo_descarga: asignado, verif_token: 'tv', email_verificado: true, nombre: null }];
      if (q.includes('update trials set codigo_descarga')) return [{ codigo_descarga: vals[0] }];
      if (q.includes('insert into descarga_codigos') && falla) throw new Error('falla simulada');
      return [];
    });
    const deps = { enviarCorreoFn: async () => true, urlFn: urlOk, genCodigoFn: () => 'EMITIDO32', permitirReenvioFn: () => true };
    await expect(rutaTrialRegistro(sql, { email: 'ana@x.mx' }, deps)).rejects.toThrow('falla simulada');
    expect(sql.q('update trials set codigo_descarga')).toHaveLength(0);
    // Si el update hubiera persistido, la fila ya no tendría código null y nadie la repararía.
    asignado = sql.q('update trials set codigo_descarga').length ? 'EMITIDO32' : null;
    falla = false;
    const r = await rutaTrialRegistro(sql, { email: 'ana@x.mx' }, deps);
    expect(r.body).toEqual({ ok: true, reenviado: true });
    expect(sql.q('insert into descarga_codigos')).toHaveLength(1);
  });

  it('fila sin código y otro reenvío ganó la carrera: usa el código del ganador, sin segundo descarga_codigos', async () => {
    const enviados: Correo[] = [];
    let selects = 0;
    const sql = fakeSql((q) => {
      if (q.includes('select codigo_descarga, verif_token')) return [{ codigo_descarga: null, verif_token: 'tv', email_verificado: true, nombre: null }];
      if (q.includes('update trials set codigo_descarga')) return [];
      if (q.includes('select codigo_descarga from trials')) { selects++; return [{ codigo_descarga: 'GANADOR32' }]; }
      return [];
    });
    await rutaTrialRegistro(sql, { email: 'ana@x.mx' }, {
      enviarCorreoFn: async (c) => { enviados.push(c); return true; }, urlFn: urlOk,
      genCodigoFn: () => 'PERDEDOR32', permitirReenvioFn: () => true,
    });
    expect(selects).toBe(1);
    expect(sql.q('insert into descarga_codigos')).toHaveLength(0);
    expect(enviados[0].html).toContain('GANADOR32');
    expect(enviados[0].html).not.toContain('PERDEDOR32');
  });

  it('registro nuevo cuyo correo no sale: 200 con el código, pero correo_enviado=false', async () => {
    const sql = fakeSql();
    const r = await rutaTrialRegistro(sql, { email: 'ana@x.mx' }, {
      enviarCorreoFn: async () => false, urlFn: urlOk, genCodigoFn: () => 'TRIAL32', genTokenFn: () => 'TOK123',
    });
    expect(r.code).toBe(200);
    expect((r.body as any).codigo).toBe('TRIAL32');
    expect((r.body as any).correo_enviado).toBe(false);
  });

  it('reenvío cuyo correo no sale: 503 honesto, no un «te lo reenviamos» falso', async () => {
    const sql = fakeSql((q) => (q.includes('select codigo_descarga') ? [{ codigo_descarga: 'VIEJO32', verif_token: 'tv', email_verificado: true }] : []));
    const r = await rutaTrialRegistro(sql, { email: 'ana@x.mx' }, {
      enviarCorreoFn: async () => false, urlFn: urlOk, permitirReenvioFn: () => true,
    });
    expect(r.code).toBe(503);
    expect((r.body as any).reenviado).toBeUndefined();
    expect(JSON.stringify(r.body)).not.toContain('VIEJO32');
  });

  it('email registrado pero NO verificado: re-manda con enlace de verificación (token existente)', async () => {
    const enviados: Correo[] = [];
    const sql = fakeSql((q) => (q.includes('select codigo_descarga') ? [{ codigo_descarga: 'VIEJO32', verif_token: 'TOKPREV', email_verificado: false }] : []));
    const r = await rutaTrialRegistro(sql, { email: 'ana@x.mx' }, {
      enviarCorreoFn: async (c) => { enviados.push(c); return true; },
      urlFn: urlOk,
      permitirReenvioFn: () => true,
    });
    expect(r.body).toEqual({ ok: true, reenviado: true });
    expect(sql.q('insert into trials')).toHaveLength(0);
    expect(enviados[0].html).toContain('/api-op/trial/verificar?token=TOKPREV');
  });

  it('fila vieja sin token: genera y persiste uno para poder verificar', async () => {
    const sql = fakeSql((q) => (q.includes('select codigo_descarga') ? [{ codigo_descarga: 'VIEJO32', verif_token: null, email_verificado: false }] : []));
    await rutaTrialRegistro(sql, { email: 'ana@x.mx' }, {
      enviarCorreoFn: async () => true, urlFn: urlOk, genTokenFn: () => 'TOKGEN', permitirReenvioFn: () => true,
    });
    const up = sql.q('update trials set verif_token');
    expect(up).toHaveLength(1);
    expect(up[0].vals).toContain('TOKGEN');
  });

  it('token de verificación VENCIDO: el reenvío genera uno nuevo con vencimiento nuevo y lo manda', async () => {
    const enviados: Correo[] = [];
    const sql = fakeSql((q) => (q.includes('select codigo_descarga') ? [{ codigo_descarga: 'VIEJO32', verif_token: 'TOKVIEJO', verif_vencido: true, email_verificado: false }] : []));
    const r = await rutaTrialRegistro(sql, { email: 'ana@x.mx' }, {
      enviarCorreoFn: async (c) => { enviados.push(c); return true; }, urlFn: urlOk, genTokenFn: () => 'TOKNUEVO', permitirReenvioFn: () => true,
    });
    expect(r.body).toEqual({ ok: true, reenviado: true });
    const up = sql.q('update trials set verif_token');
    expect(up).toHaveLength(1);
    expect(up[0].vals).toContain('TOKNUEVO');
    expect(up[0].q).toContain("verif_expira = now() + interval '30 days'");
    expect(enviados[0].html).toContain('/api-op/trial/verificar?token=TOKNUEVO');
    expect(enviados[0].html).not.toContain('TOKVIEJO');
  });

  it('token vigente: el reenvío conserva el mismo enlace (no lo rota)', async () => {
    const enviados: Correo[] = [];
    const sql = fakeSql((q) => (q.includes('select codigo_descarga') ? [{ codigo_descarga: 'VIEJO32', verif_token: 'TOKPREV', verif_vencido: false, email_verificado: false }] : []));
    await rutaTrialRegistro(sql, { email: 'ana@x.mx' }, {
      enviarCorreoFn: async (c) => { enviados.push(c); return true; }, urlFn: urlOk, genTokenFn: () => 'TOKNUEVO', permitirReenvioFn: () => true,
    });
    expect(sql.q('update trials set verif_token')).toHaveLength(0);
    expect(enviados[0].html).toContain('/api-op/trial/verificar?token=TOKPREV');
  });

  it('el vencimiento se decide en la BD con el mismo corte que rutaTrialVerificar', async () => {
    const sql = fakeSql();
    await rutaTrialRegistro(sql, { email: 'ana@x.mx' }, { enviarCorreoFn: async () => true, urlFn: urlOk, genCodigoFn: () => 'C32' });
    expect(sql.q('select codigo_descarga')[0].q).toContain('(verif_expira is not null and verif_expira <= now()) as verif_vencido');
  });

  it('si la URL firmada no se puede resolver, aun así responde ok con codigo', async () => {
    const sql = fakeSql();
    const r = await rutaTrialRegistro(sql, { email: 'b@x.mx' }, {
      enviarCorreoFn: async () => true,
      urlFn: async () => null,
      genCodigoFn: () => 'C32',
    });
    expect(r.code).toBe(200);
    expect((r.body as any).url).toBe(null);
  });
});

describe('rutaTrialVerificar', () => {
  it('400 sin token', async () => {
    expect((await rutaTrialVerificar(fakeSql(), '')).code).toBe(400);
  });

  it('token válido no usado: marca verificado y responde 200', async () => {
    const sql = fakeSql((q) => (q.includes('update trials set email_verificado') ? [{ id: 5 }] : []));
    const r = await rutaTrialVerificar(sql, 'TOK1');
    expect(r.code).toBe(200);
    expect(r.verificado).toBe(true);
    expect(sql.q('update trials set email_verificado')).toHaveLength(1);
  });

  it('idempotente: token ya verificado responde 200 sin re-marcar', async () => {
    const sql = fakeSql((q) => {
      if (q.includes('update trials set email_verificado')) return [];
      if (q.includes('email_verificado = true limit 1')) return [{ id: 5 }];
      return [];
    });
    const r = await rutaTrialVerificar(sql, 'TOK1');
    expect(r.code).toBe(200);
    expect(r.verificado).toBe(true);
  });

  it('token inválido o vencido: 410', async () => {
    const sql = fakeSql(() => []);
    const r = await rutaTrialVerificar(sql, 'NADA');
    expect(r.code).toBe(410);
    expect(r.verificado).toBe(false);
  });
});
