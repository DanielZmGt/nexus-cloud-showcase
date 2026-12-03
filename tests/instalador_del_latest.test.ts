import { describe, it, expect, vi, beforeEach } from 'vitest';
import { instaladorDelLatest, limpiarMemoInstalador } from '../src/descargas';

const LATEST = 'https://api.github.com/repos/o/r/releases/latest';

function stub(latest: unknown, extra: Record<string, () => Response> = {}) {
  const llamadas: string[] = [];
  const f = vi.fn(async (url: string) => {
    llamadas.push(url);
    if (url === LATEST) return new Response(JSON.stringify(latest), { status: 200 });
    if (extra[url]) return extra[url]();
    return new Response('', { status: 404 });
  });
  return { f: f as unknown as typeof fetch, llamadas };
}

const assets = (...n: [string, string, number][]) => ({
  tag_name: 'v9.9.9.9',
  assets: n.map(([name, url, size]) => ({ name, url, size })),
});
const M: [string, string, number] = ['POSSetup.manifest', 'https://api/m', 600];
const E: [string, string, number] = ['POSSetup.exe', 'https://api/e', 1000];
const extra = {
  'https://api/m': () => new Response('aaa.bbb\n', { status: 200 }),
  'https://api/e': () => new Response(null, { status: 302, headers: { location: 'https://signed/x' } }),
};

describe('instaladorDelLatest', () => {
  beforeEach(() => limpiarMemoInstalador());
  it('null si no hay token', async () => {
    const { f } = stub(assets(M, E), extra);
    expect(await instaladorDelLatest('o/r', '', f)).toBeNull();
  });
  it('null si falta POSSetup.manifest en el latest', async () => {
    const { f } = stub(assets(E), extra);
    expect(await instaladorDelLatest('o/r', 't', f)).toBeNull();
  });
  it('null si falta POSSetup.exe', async () => {
    const { f } = stub(assets(M), extra);
    expect(await instaladorDelLatest('o/r', 't', f)).toBeNull();
  });
  it('una sola llamada a releases/latest', async () => {
    const { f, llamadas } = stub(assets(M, E), extra);
    await instaladorDelLatest('o/r', 't', f);
    expect(llamadas.filter((u) => u.endsWith('/releases/latest'))).toHaveLength(1);
  });
  it('devuelve tag, manifest y url del mismo release', async () => {
    const { f } = stub(assets(M, E), extra);
    expect(await instaladorDelLatest('o/r', 't', f)).toEqual({
      tag: 'v9.9.9.9', manifest: 'aaa.bbb', url: 'https://signed/x',
    });
  });
  it('null si el manifest pesa mas de 64 KB', async () => {
    const { f } = stub(assets(['POSSetup.manifest', 'https://api/m', 70000], E), extra);
    expect(await instaladorDelLatest('o/r', 't', f)).toBeNull();
  });

  describe('memo de 15 s por instancia', () => {
    it('la segunda llamada dentro del TTL no vuelve a GitHub', async () => {
      const { f, llamadas } = stub(assets(M, E), extra);
      let t = 1000;
      const a = await instaladorDelLatest('o/r', 't', f, () => t);
      t += 14_000;
      const b = await instaladorDelLatest('o/r', 't', f, () => t);
      expect(b).toEqual(a);
      expect(llamadas.filter((u) => u.endsWith('/releases/latest'))).toHaveLength(1);
    });
    it('vencido el TTL consulta de nuevo', async () => {
      const { f, llamadas } = stub(assets(M, E), extra);
      let t = 1000;
      await instaladorDelLatest('o/r', 't', f, () => t);
      t += 15_000;
      await instaladorDelLatest('o/r', 't', f, () => t);
      expect(llamadas.filter((u) => u.endsWith('/releases/latest'))).toHaveLength(2);
    });
    it('un null no se cachea', async () => {
      const { f: malo } = stub(assets(E), extra);
      expect(await instaladorDelLatest('o/r', 't', malo, () => 1000)).toBeNull();
      const { f: bueno } = stub(assets(M, E), extra);
      expect(await instaladorDelLatest('o/r', 't', bueno, () => 1001)).not.toBeNull();
    });
  });

  describe('registro de los null', () => {
    it('manifest que no baja (!m.ok) deja console.error', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { f } = stub(assets(M, E), { ...extra, 'https://api/m': () => new Response('x', { status: 500 }) });
      expect(await instaladorDelLatest('o/r', 't', f)).toBeNull();
      expect(err).toHaveBeenCalledTimes(1);
      err.mockRestore();
    });
    it('exe sin location deja console.error', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { f } = stub(assets(M, E), { ...extra, 'https://api/e': () => new Response(null, { status: 302 }) });
      expect(await instaladorDelLatest('o/r', 't', f)).toBeNull();
      expect(err).toHaveBeenCalledTimes(1);
      err.mockRestore();
    });
  });
});
