import type { Sql } from './db.js';

// Descarga del instalador del POS, gateada por un código que emite el operador
// (bin/emitir_descarga.ts). El binario vive en un repo PRIVADO de GitHub Releases;
// este módulo valida el código y resuelve una URL firmada de corta duración del
// asset privado, que el cliente usa para descargar. La API key/token nunca llega al
// cliente: el token de GitHub vive sólo en el servidor.

export type ValidaDescarga = { ok: boolean; tipo: string | null; error: string | null };

/**
 * Valida un código de descarga contra la BD. Si es válido y está activo, registra el
 * uso (usos+1, last_used_at) y devuelve el tipo. Los códigos son reutilizables (el
 * cliente puede re-descargar/reinstalar); 'revocado' los apaga.
 */
export async function validarDescarga(sql: Sql, codigo: string): Promise<ValidaDescarga> {
  const rows = await sql<{ id: number; tipo: string; estado: string }[]>`
    select id, tipo, estado from descarga_codigos where codigo = ${codigo} limit 1`;
  if (rows.length === 0) return { ok: false, tipo: null, error: 'Código inválido.' };
  if (rows[0].estado !== 'activo') return { ok: false, tipo: null, error: 'Código revocado.' };
  await sql`update descarga_codigos set usos = usos + 1, last_used_at = now() where id = ${rows[0].id}`;
  return { ok: true, tipo: rows[0].tipo, error: null };
}

/**
 * Resuelve la URL firmada (corta duración) del asset del último release del repo
 * privado de descargas. Usa el GITHUB_TOKEN del servidor para (1) listar el release
 * y (2) pedir el binario con Accept: application/octet-stream, que devuelve un 302 a
 * una URL temporal de descarga. Devuelve null si falta config o GitHub falla.
 */
export async function contenidoAssetGitHub(
  assetName: string,
  repo: string = process.env.DESCARGAS_REPO ?? 'owner/releases-repo',
  token: string = process.env.GITHUB_TOKEN ?? '',
  maxBytes: number = 65536,
): Promise<string | null> {
  if (!token) return null;
  const base = {
    Authorization: `Bearer ${token}`,
    'User-Agent': 'nexus-descargas',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  try {
    const rel = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { ...base, Accept: 'application/vnd.github+json' },
    });
    if (!rel.ok) {
      console.error(`GitHub API error: ${rel.status} ${await rel.text()}`);
      return null;
    }
    const data = (await rel.json()) as { assets?: { name: string; url: string; size?: number }[] };
    const asset = (data.assets ?? []).find((a) => a.name === assetName);
    if (!asset) {
      console.error(`Asset ${assetName} not found in release. Available assets: ${data.assets?.map((a) => a.name).join(', ')}`);
      return null;
    }
    if (typeof asset.size === 'number' && asset.size > maxBytes) return null;
    const bin = await fetch(asset.url, {
      headers: { ...base, Accept: 'application/octet-stream' },
    });
    if (!bin.ok) return null;
    const texto = (await bin.text()).trim();
    return texto || null;
  } catch (err) {
    console.error(`Fetch exception: ${err}`);
    return null;
  }
}

export async function urlAssetGitHub(
  repo: string = process.env.DESCARGAS_REPO ?? 'owner/releases-repo',
  assetName: string = process.env.DESCARGAS_ASSET ?? 'POSSetup.exe',
  token: string = process.env.GITHUB_TOKEN ?? '',
): Promise<string | null> {
  if (!token) return null;
  const base = {
    Authorization: `Bearer ${token}`,
    'User-Agent': 'nexus-descargas',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  try {
    const rel = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { ...base, Accept: 'application/vnd.github+json' },
    });
    if (!rel.ok) return null;
    const data = (await rel.json()) as { assets?: { name: string; url: string }[] };
    const asset = (data.assets ?? []).find((a) => a.name === assetName);
    if (!asset) return null;
    // Pedir el binario con octet-stream → GitHub responde 302 a la URL firmada.
    const bin = await fetch(asset.url, {
      headers: { ...base, Accept: 'application/octet-stream' },
      redirect: 'manual',
    });
    return bin.headers.get('location');
  } catch {
    return null;
  }
}

export type InstaladorLatest = { tag: string; manifest: string; url: string };

// El gate instalador-check del release sondea este endpoint 3 veces en 10 s y cada
// llamada costaba 3 requests a GitHub (latest, manifest, exe). Se memoiza el resultado
// por instancia 15 s: dentro de esa ventana todas las respuestas salen del MISMO release
// (una sola entrada, un solo tag). Solo se guardan aciertos: un null (release a medio
// publicar) se reintenta en la siguiente llamada.
const TTL_MEMO_INSTALADOR_MS = 15_000;
let memoInstalador: { clave: string; valor: InstaladorLatest; expira: number } | null = null;

export function limpiarMemoInstalador(): void {
  memoInstalador = null;
}

/**
 * Resuelve el instalador y su manifiesto firmado desde UN solo `releases/latest`, así
 * ambos salen siempre del mismo release (nunca un exe de una versión con el manifiesto
 * de otra). Devuelve el tag, el sobre firmado (POSSetup.manifest) y la URL firmada de
 * corta duración del exe. Cualquier faltante → null (el llamador responde 503).
 */
export async function instaladorDelLatest(
  repo: string = process.env.DESCARGAS_REPO ?? 'owner/releases-repo',
  token: string = process.env.GITHUB_TOKEN ?? '',
  fetchFn: typeof fetch = fetch,
  ahora: () => number = Date.now,
): Promise<InstaladorLatest | null> {
  if (!token) return null;
  const clave = repo;
  const t = ahora();
  if (memoInstalador && memoInstalador.clave === clave && t < memoInstalador.expira) {
    return memoInstalador.valor;
  }
  const base = {
    Authorization: `Bearer ${token}`,
    'User-Agent': 'nexus-descargas',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const maxManifest = 65536;
  try {
    const rel = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { ...base, Accept: 'application/vnd.github+json' },
    });
    if (!rel.ok) {
      console.error(`GitHub API error: ${rel.status} ${await rel.text()}`);
      return null;
    }
    const data = (await rel.json()) as {
      tag_name?: string;
      assets?: { name: string; url: string; size?: number }[];
    };
    const assets = data.assets ?? [];
    const manifest = assets.find((a) => a.name === 'POSSetup.manifest');
    const exe = assets.find((a) => a.name === 'POSSetup.exe');
    if (!data.tag_name || !manifest || !exe) {
      console.error(`Instalador incompleto en el latest. Assets: ${assets.map((a) => a.name).join(', ')}`);
      return null;
    }
    if (typeof manifest.size === 'number' && manifest.size > maxManifest) return null;
    const m = await fetchFn(manifest.url, {
      headers: { ...base, Accept: 'application/octet-stream' },
    });
    if (!m.ok) {
      console.error(`Manifest del instalador no descargable: ${m.status}`);
      return null;
    }
    const texto = (await m.text()).trim();
    if (!texto) return null;
    const bin = await fetchFn(exe.url, {
      headers: { ...base, Accept: 'application/octet-stream' },
      redirect: 'manual',
    });
    const url = bin.headers.get('location');
    if (!url) {
      console.error(`POSSetup.exe sin redirect firmado (status ${bin.status})`);
      return null;
    }
    const valor = { tag: data.tag_name, manifest: texto, url };
    memoInstalador = { clave, valor, expira: t + TTL_MEMO_INSTALADOR_MS };
    return valor;
  } catch (err) {
    console.error(`Fetch exception: ${err}`);
    return null;
  }
}
