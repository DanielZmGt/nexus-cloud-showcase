import { timingSafeEqual } from 'node:crypto';

// Rutas públicas que el worker atiende por nombre. Todo POST fuera de esta lista cae al
// camino del webhook de Supabase, que exige x-worker-secret. tests/worker_gate.test.ts
// deriva la lista de worker/server.ts y falla si se desincronizan.
export const RUTAS_CONOCIDAS: ReadonlySet<string> = new Set([
  // [showcase excerpt] routes of the licensing subsystem are not listed here.
  '/track',
  '/factura',
  '/pos-asistente',
  '/auditor/chat/sync',
  '/dbchat/sql/sync',
  '/dbchat/answer/sync',
]);

export function esRutaConocida(ruta: string): boolean {
  return RUTAS_CONOCIDAS.has(ruta);
}

// Falla cerrado: un secreto esperado vacío o ausente nunca autoriza. Con `!==` a secas,
// una variable sin definir valía undefined, igual que un header ausente, y dejaba pasar.
export function secretoValido(recibido: string | string[] | undefined, esperado: string | undefined): boolean {
  if (!esperado) return false;
  if (typeof recibido !== 'string' || recibido === '') return false;
  const a = Buffer.from(recibido);
  const b = Buffer.from(esperado);
  return a.length === b.length && timingSafeEqual(a, b);
}
