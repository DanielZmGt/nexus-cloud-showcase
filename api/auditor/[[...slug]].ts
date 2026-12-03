import { db } from '../../src/db.js';
import { readJson, jsonResponse } from '../../src/http.js';
import { rutaAuditorTrigger, rutaAuditorChat } from '../../src/rutas.js';
import { leerJob } from '../../src/auditorias.js';

// Router consolidado de /auditor/* (una sola función serverless en vez de tres,
// por el límite de 12 del plan Hobby). Rutea por método + sufijo del path, así
// que es indiferente a si Vercel expone la URL original o la reescrita:
//   POST /auditor          → dispara auditoría         (rutaAuditorTrigger)
//   POST /auditor/chat     → chat del auditor          (rutaAuditorChat)
//   GET  /auditor/{job_id} → sondeo del job            (leerJob)
export const config = { runtime: 'nodejs' };

function segsDespuesDeAuditor(pathname: string): string[] {
  const segs = pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  const i = segs.lastIndexOf('auditor');
  return i === -1 ? [] : segs.slice(i + 1);
}

export async function POST(req: Request): Promise<Response> {
  const rest = segsDespuesDeAuditor(new URL(req.url).pathname);
  if (rest[0] === 'chat') {
    const r = await rutaAuditorChat(db(), await readJson(req));
    return jsonResponse(r.code, r.body);
  }
  const r = await rutaAuditorTrigger(db(), await readJson(req));
  return jsonResponse(r.code, r.body);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: Request): Promise<Response> {
  const rest = segsDespuesDeAuditor(new URL(req.url).pathname);
  const jobId = rest[rest.length - 1] ?? '';
  if (!jobId || jobId === 'chat') return jsonResponse(400, { ok: false, error: 'job_id requerido' });
  if (!UUID_RE.test(jobId)) return jsonResponse(404, { ok: false, error: 'Job no encontrado' });
  const job = await leerJob(db(), jobId);
  if (!job) return jsonResponse(404, { ok: false, error: 'Job no encontrado' });
  if (job.status !== 'done') return jsonResponse(200, { status: job.status, error: job.error });
  // resultado puede volver de Postgres como objeto (jsonb parseado) o como string JSON; normaliza.
  const resultado = typeof job.resultado === 'string' ? JSON.parse(job.resultado) : job.resultado;
  return jsonResponse(200, { status: 'done', ...(resultado as object) });
}
