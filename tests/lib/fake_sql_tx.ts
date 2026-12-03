// `begin` para los fakes del tagged-template de porsager.
//
// - El callback recibe un `tx` DISTINTO del `sql` externo. Lo que escribe va al mismo
//   `calls`; si el callback lanza, eso sale de `calls` y pasa a `rolledBack`, como un
//   ROLLBACK. Así `calls` sólo tiene lo confirmado.
// - Llamar al `sql` EXTERNO con una transacción abierta lanza. En producción
//   `makeSql` usa max:1: la transacción tiene la única conexión, y una consulta por
//   fuera de `tx` espera esa conexión para siempre. Sin esta regla el fake la aceptaría
//   en silencio, porque las dos llegan al mismo arreglo.
export type FakeTx<T> = T & { rolledBack: { q: string; vals: any[] }[]; begin: (cb: (tx: any) => any) => Promise<any> };

export function conBegin<T extends { calls: { q: string; vals: any[] }[] }>(fn: T): FakeTx<T> {
  const interno: any = fn;
  let abiertas = 0;
  const externo: any = (...a: any[]) => {
    if (abiertas > 0) {
      throw new Error('fake_sql_tx: consulta al sql externo con una transacción abierta (con max:1 se bloquea en producción); usa el tx del callback');
    }
    return interno(...a);
  };
  Object.assign(externo, interno);
  externo.rolledBack = externo.rolledBack ?? [];
  // registrarEvento usa sql.json(meta); el fake lo deja pasar tal cual.
  externo.json = externo.json ?? ((v: unknown) => v);
  externo.begin = async (cb: (tx: any) => any) => {
    const desde = interno.calls.length;
    const tx = (...a: any[]) => interno(...a);
    abiertas++;
    try {
      return await cb(tx);
    } catch (e) {
      externo.rolledBack.push(...interno.calls.splice(desde));
      throw e;
    } finally {
      abiertas--;
    }
  };
  return externo;
}
