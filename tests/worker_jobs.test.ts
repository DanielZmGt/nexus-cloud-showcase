import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { procesarJob } from '../worker/jobs';
import type { ConsultaIA } from '../src/ia_consultas';

function fakeSql() {
  const calls: { text: string; vals: any[] }[] = [];
  const fn: any = (strings: TemplateStringsArray, ...vals: any[]) => {
    calls.push({ text: strings.join('?'), vals });
    return Promise.resolve([]);
  };
  fn.json = (x: unknown) => x;
  fn.calls = calls;
  return fn;
}

const resp = (texto: string, input = 100, output = 20) => ({
  content: [{ type: 'text', text: texto }],
  stop_reason: 'end_turn',
  usage: { input_tokens: input, output_tokens: output },
});

// Reloj falso: t0 al empezar el job y el cierre después de la IA. Así `ms` es una medición
// y no el `ms: 0` fijo que se leía como "la IA tardó cero".
const reloj = (...marcas: number[]) => { let i = 0; return () => marcas[Math.min(i++, marcas.length - 1)]; };

function deps(marcas: number[] = [1000, 1750]) {
  const consultas: ConsultaIA[] = [];
  const eventos: any[] = [];
  const usos: any[] = [];
  return {
    consultas, eventos, usos,
    d: {
      registrarConsulta: async (_s: any, c: ConsultaIA) => { consultas.push(c); },
      registrarEvento: async (_s: any, e: any) => { eventos.push(e); },
      registrarUso: async (_s: any, rfc: string, fp: string, tokens: number) => { usos.push({ rfc, fp, tokens }); },
      ahora: reloj(...marcas),
    },
  };
}

const base = { id: 'job-1', fp: 'fp-1', rfc: 'RFC1' };

describe('procesarJob: el camino del webhook deja rastro en ia_consultas', () => {
  it('chat: guarda la última pregunta del usuario, la respuesta, tokens y la duración medida', async () => {
    const sql = fakeSql();
    const { consultas, eventos, usos, d } = deps();
    await procesarJob(sql, {
      ...base, tipo: 'chat', contexto: {},
      mensajes: [{ rol: 'user', contenido: 'hola' }, { rol: 'assistant', contenido: 'qué tal' }, { rol: 'user', contenido: '¿y el IVA?' }],
    }, async () => resp('El IVA cuadra.'), d);

    expect(consultas).toHaveLength(1);
    const c = consultas[0];
    expect(c.endpoint).toBe('ia_chat');
    expect(c.fp).toBe('fp-1');
    expect(c.rfc).toBe('RFC1');
    expect(c.pregunta).toBe('¿y el IVA?');
    expect(c.respuesta).toBe('El IVA cuadra.');
    expect(c.tokens).toBe(120);
    expect(c.ok).toBe(true);
    expect(c.status).toBe(200);
    expect(c.ms).toBe(750);
    expect(eventos).toHaveLength(1);
    expect(eventos[0]).toMatchObject({ endpoint: 'ia_chat', ok: true, ms: 750 });
    expect(usos).toEqual([{ rfc: 'RFC1', fp: 'fp-1', tokens: 120 }]);
    expect(sql.calls.some((q: any) => q.text.includes("status='done'"))).toBe(true);
  });

  // `mensajes` y `contexto` llegaban doble-codificados (jsonb string escalar). El parseo
  // defensivo tiene que seguir funcionando ahora que vive fuera de server.ts.
  it('chat: tolera mensajes doble-codificados como string JSON', async () => {
    const { consultas, d } = deps();
    await procesarJob(fakeSql(), {
      ...base, tipo: 'chat', contexto: '{}',
      mensajes: JSON.stringify([{ rol: 'user', contenido: 'pregunta codificada' }]),
    }, async () => resp('ok'), d);
    expect(consultas[0].pregunta).toBe('pregunta codificada');
  });

  // Los caminos de falla de ia.ts devuelven `tokens: 0`. En la bitácora eso se leería como
  // "la llamada no costó nada"; lo honesto es null (no se sabe), igual que la ruta síncrona.
  it('falla de la IA: tokens null, no 0, y el error queda registrado', async () => {
    const sql = fakeSql();
    const { consultas, usos, d } = deps();
    await procesarJob(sql, {
      ...base, tipo: 'chat', contexto: {}, mensajes: [{ rol: 'user', contenido: 'hola' }],
    }, async () => null, d);
    expect(consultas).toHaveLength(1);
    expect(consultas[0].ok).toBe(false);
    expect(consultas[0].status).toBe(500);
    expect(consultas[0].tokens).toBeNull();
    expect(consultas[0].error).toBe('Proveedor de IA no disponible');
    expect(usos).toHaveLength(0);
    expect(sql.calls.some((q: any) => q.text.includes("status='error'"))).toBe(true);
  });

  it('dbchat_sql: guarda la pregunta y el SQL propuesto (no lo ejecuta)', async () => {
    const { consultas, d } = deps();
    await procesarJob(fakeSql(), {
      ...base, tipo: 'dbchat_sql',
      contexto: { esquema: { ventas: ['id', 'total'] }, mensajes: [{ rol: 'user', contenido: '¿cuánto vendí?' }] },
    }, async () => resp('SELECT SUM(total) AS total FROM ventas'), d);
    const c = consultas[0];
    expect(c.endpoint).toBe('ia_dbchat_sql');
    expect(c.pregunta).toBe('¿cuánto vendí?');
    expect(String(c.sql_generado)).toMatch(/^SELECT SUM\(total\)/);
    expect(c.ok).toBe(true);
  });

  // La muestra de filas se recorta en registrarConsulta (3 filas); aquí solo se verifica que
  // llegan las filas y no el esquema, que es enorme y no aporta al depurar.
  it('dbchat_answer: guarda pregunta, SQL, filas y respuesta, pero no el esquema', async () => {
    const { consultas, d } = deps();
    const filas = [{ total: 10 }, { total: 20 }, { total: 30 }, { total: 40 }];
    await procesarJob(fakeSql(), {
      ...base, tipo: 'dbchat_answer',
      contexto: { esquema: { secreto: ['x'] }, pregunta: '¿ventas?', sql: 'SELECT total FROM ventas', filas },
    }, async () => resp('Vendiste 100.'), d);
    const c = consultas[0];
    expect(c.endpoint).toBe('ia_dbchat_answer');
    expect(c.pregunta).toBe('¿ventas?');
    expect(c.sql_generado).toBe('SELECT total FROM ventas');
    expect(c.filas).toEqual(filas);
    expect(c.respuesta).toBe('Vendiste 100.');
    expect(JSON.stringify(c)).not.toContain('secreto');
  });

  it('auditoría (default): guarda el resumen, no el contexto con los libros del cliente', async () => {
    const { consultas, d } = deps();
    await procesarJob(fakeSql(), {
      ...base, tipo: null, contexto: { polizas: ['dato-del-cliente'] },
    }, async () => resp(JSON.stringify({ hallazgos: [], resumen: 'Todo en orden.' })), d);
    const c = consultas[0];
    expect(c.endpoint).toBe('ia_audit');
    expect(c.respuesta).toBe('Todo en orden.');
    expect(c.pregunta).toBeUndefined();
    expect(JSON.stringify(c)).not.toContain('dato-del-cliente');
  });

  // Un job = una fila. El camino síncrono (/auditor/chat/sync, /dbchat/*/sync) es OTRA
  // petición con su propio endpoint `_sync`, así que no hay doble registro entre los dos.
  it('cada tipo de job registra exactamente una consulta y un evento', async () => {
    for (const tipo of ['chat', 'dbchat_sql', 'dbchat_answer', null]) {
      const { consultas, eventos, d } = deps();
      await procesarJob(fakeSql(), {
        ...base, tipo, contexto: { mensajes: [{ rol: 'user', contenido: 'q' }], pregunta: 'q', sql: 'SELECT 1', filas: [] },
        mensajes: [{ rol: 'user', contenido: 'q' }],
      }, async () => null, d);
      expect(consultas).toHaveLength(1);
      expect(eventos).toHaveLength(1);
      expect(consultas[0].endpoint).toBe(eventos[0].endpoint);
    }
  });

  // Si la base truena al guardar el resultado, el job debe lanzar (queda `pending` y el webhook
  // reintenta) y NO dejar rastro: el reintento es el que registra. Si registrara antes, cada
  // reintento duplicaría la fila.
  it('si guardar el resultado truena, lanza y no registra (el reintento registrará)', async () => {
    const sqlRoto: any = () => Promise.reject(new Error('base caída'));
    sqlRoto.json = (x: unknown) => x;
    const { consultas, eventos, d } = deps();
    await expect(procesarJob(sqlRoto, {
      ...base, tipo: 'chat', contexto: {}, mensajes: [{ rol: 'user', contenido: 'q' }],
    }, async () => resp('r'), d)).rejects.toThrow('base caída');
    expect(consultas).toHaveLength(0);
    expect(eventos).toHaveLength(0);
  });
});

// worker/server.ts no se puede levantar en un test (abre la base en el top-level); el candado
// de que el webhook delega en procesarJob —y no en una segunda copia inline que vuelva a perder
// la bitácora— tiene que ser de fuente.
describe('worker/server.ts delega el webhook en procesarJob', () => {
  const server = readFileSync(fileURLToPath(new URL('../worker/server.ts', import.meta.url)), 'utf8');
  it('llama a procesarJob con el registrarEvento que agrega la ip', () => {
    expect(server).toMatch(/procesarJob\(sql, rec, llamar, \{ registrarEvento \}\)/);
  });
  it('no conserva una copia inline de los jobs de IA', () => {
    for (const f of ['iaChat(', 'iaDbchatSql(', 'iaDbchatAnswer(', 'iaAuditar(']) {
      expect(server).not.toContain(f);
    }
    expect(server).not.toContain('ms: 0');
  });
});
