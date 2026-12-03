export interface RateLimiter {
  permitir(clave: string): boolean;
  /** Número de claves vivas en el Map (observabilidad / pruebas). */
  tamano(): number;
}

// H1: el Map `registros` crecía sin límite — una clave vista una sola vez (p.ej.
// una IP distinta por request, trivial de spoofear vía X-Forwarded-For) dejaba su
// entrada para siempre. Como `permitir()` se llama ANTES de autenticar en /k1,
// /update, /provision, /canje, /trial/blob, un atacante llenaba la memoria y
// tiraba el worker (numReplicas=1, sin healthcheck). Ahora, al superar `maxClaves`,
// se barren las entradas cuyas marcas ya vencieron (las vigentes nunca se tocan).
export function crearRateLimiter(
  maxEventos: number,
  ventanaMs: number,
  ahora: () => number = Date.now,
  maxClaves = 50_000,
): RateLimiter {
  const registros = new Map<string, number[]>();

  function barrer(desde: number): void {
    for (const [k, ts] of registros) {
      if (ts.every((t) => t <= desde)) registros.delete(k);
    }
  }

  return {
    permitir(clave: string): boolean {
      const t = ahora();
      const desde = t - ventanaMs;
      if (registros.size > maxClaves) barrer(desde);
      const previos = (registros.get(clave) ?? []).filter((ts) => ts > desde);
      if (previos.length >= maxEventos) {
        registros.set(clave, previos);
        return false;
      }
      previos.push(t);
      registros.set(clave, previos);
      return true;
    },
    tamano(): number {
      return registros.size;
    },
  };
}
