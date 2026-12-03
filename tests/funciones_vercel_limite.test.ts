import { describe, it, expect } from 'vitest';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// El plan Hobby de Vercel admite como maximo 12 funciones serverless por deployment, y
// vercel.json construye `api/**/*.ts`. El deployment dpl_<redacted> fallo con
// exceeded_serverless_functions_per_deployment al agregar la 13a (api/descarga/instalador.ts) y
// produccion siguio sirviendo el deployment anterior. Para una ruta nueva, enrutar por una
// funcion existente (query ?ruta=, o un catch-all [[...slug]].ts).
const LIMITE_HOBBY = 12;

function contar(dir: string): number {
  let n = 0;
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) n += contar(p);
    else if (e.endsWith('.ts')) n++;
  }
  return n;
}

describe('funciones serverless de Vercel', () => {
  it(`api/**/*.ts no pasa de ${LIMITE_HOBBY} (tope del plan Hobby)`, () => {
    expect(contar(join(__dirname, '..', 'api'))).toBeLessThanOrEqual(LIMITE_HOBBY);
  });
});
