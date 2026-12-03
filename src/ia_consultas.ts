import type { Sql } from './db.js';

/**
 * Bitácora del CONTENIDO de las consultas de IA (pregunta, SQL generado, respuesta).
 *
 * `registrarEvento` guarda el contacto (endpoint, status, ms, ip); esto guarda lo que se dijo.
 * Son cosas distintas a propósito: el contenido se purga a los 30 días (trae datos del negocio
 * del cliente) y el log operativo no.
 */

// Topes duros: una sola fila no puede crecer sin control. La respuesta es la más larga porque
// es prosa del modelo; el esquema/catálogo NO se guardan (son enormes y no aportan al depurar).
export const LIMITES = { pregunta: 2000, sql: 4000, respuesta: 8000, error: 1000, fila: 1000, intent: 64 } as const;
export const MAX_FILAS_MUESTRA = 3;

const rec = (v: unknown, max: number): string | null => {
  if (v === null || v === undefined) return null;
  const s = typeof v === 'string' ? v : String(v);
  return s.length > max ? s.slice(0, max) : s;
};

/** Primeras N filas, cada una recortada. Sirve para ver si el modelo alucinó o si el dato ya venía mal. */
export function muestraFilas(filas: unknown): unknown[] | null {
  if (!Array.isArray(filas) || filas.length === 0) return null;
  return filas.slice(0, MAX_FILAS_MUESTRA).map((f) => {
    const s = JSON.stringify(f) ?? 'null';
    // Si la fila es gigante la guardamos como texto recortado en vez de perderla entera.
    return s.length > LIMITES.fila ? { _recortada: s.slice(0, LIMITES.fila) } : f;
  });
}

export interface ConsultaIA {
  endpoint: string;
  fp?: string | null;
  rfc?: string | null;
  fase?: string | null;
  pregunta?: unknown;
  /** `pos_asistente`/clasificar: la key que eligio el modelo, o null si ninguna aplicaba. */
  intent?: unknown;
  sql_generado?: unknown;
  respuesta?: unknown;
  filas?: unknown;
  proveedor?: string | null;
  modelo?: string | null;
  tokens?: number | null;
  ok?: boolean | null;
  status?: number | null;
  error?: unknown;
  ms?: number | null;
}

/**
 * Fire-and-forget: NUNCA lanza. Mismo contrato que `registrarEvento` — se llama sin await
 * desde worker/server.ts y no debe romper la respuesta al cliente ni sumarle latencia.
 * Si el guardado falla, el usuario igual recibe su respuesta de IA.
 */
export async function registrarConsulta(sql: Sql, c: ConsultaIA): Promise<void> {
  try {
    const filas = Array.isArray(c.filas) ? c.filas : null;
    const muestra = muestraFilas(c.filas);
    await sql`insert into ia_consultas
      (endpoint, fp, rfc, fase, pregunta, sql_generado, respuesta, intent, filas_n, filas_muestra,
       proveedor, modelo, tokens, ok, status, error, ms)
      values (${c.endpoint}, ${c.fp ?? null}, ${c.rfc ?? null}, ${c.fase ?? null},
              ${rec(c.pregunta, LIMITES.pregunta)}, ${rec(c.sql_generado, LIMITES.sql)},
              ${rec(c.respuesta, LIMITES.respuesta)}, ${rec(c.intent, LIMITES.intent)},
              ${filas ? filas.length : null},
              ${muestra ? sql.json(muestra as any) : null},
              ${c.proveedor ?? null}, ${c.modelo ?? null}, ${c.tokens ?? null},
              ${c.ok ?? null}, ${c.status ?? null}, ${rec(c.error, LIMITES.error)}, ${c.ms ?? null})`;
  } catch {
    return;
  }
}

/**
 * Extrae la pregunta de un arreglo `mensajes` estilo chat: el último turno del usuario.
 * `auditor_chat_sync` y `dbchat_sql_sync` reciben la conversación completa, no un campo suelto.
 *
 * Acepta las dos formas: `{rol, contenido}` es la que manda el cliente de Contabilidad y la que
 * consume `MensajeChat` (worker/ia.ts); `{role, content}` es la de la API de Anthropic. Leer solo
 * la segunda devolvía null para TODO chat real, así que la columna `pregunta` quedaba vacía
 * justo en los endpoints que existen para contestar preguntas.
 */
export function preguntaDeMensajes(mensajes: unknown): string | null {
  if (!Array.isArray(mensajes)) return null;
  for (let i = mensajes.length - 1; i >= 0; i--) {
    const m: any = mensajes[i];
    if (typeof m === 'string') return m;
    if (!m || typeof m !== 'object') continue;
    const rol = m.rol ?? m.role;
    const texto = typeof m.contenido === 'string' ? m.contenido : m.content;
    if (rol !== 'assistant' && typeof texto === 'string') return texto;
  }
  return null;
}
