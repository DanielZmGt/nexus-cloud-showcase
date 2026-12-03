const NVIDIA_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const NVIDIA_MODEL_DEFAULT = 'meta/llama-3.3-70b-instruct';

type NvidiaDeps = { fetchFn?: typeof fetch; apiKey?: string; model?: string };

function textoDeContenido(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c: any) => (typeof c === 'string' ? c : c?.text ?? '')).join('');
  }
  return '';
}

function sistemaComoTexto(system: unknown): string {
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system.map((b: any) => (typeof b === 'string' ? b : b?.text ?? '')).filter(Boolean).join('\n\n');
  }
  return '';
}

export function anthropicAOpenai(payload: any): { model?: string; messages: Array<{ role: string; content: string }>; max_tokens: number } {
  const msgs: Array<{ role: string; content: string }> = [];
  const sys = sistemaComoTexto(payload?.system);
  if (sys) msgs.push({ role: 'system', content: sys });
  for (const m of Array.isArray(payload?.messages) ? payload.messages : []) {
    const content = textoDeContenido(m?.content);
    if (content.trim() === '') continue;
    msgs.push({ role: m?.role === 'assistant' ? 'assistant' : 'user', content });
  }
  return { messages: msgs, max_tokens: Number(payload?.max_tokens) || 1024 };
}

export function openaiARespuestaAnthropic(data: any): any | null {
  const choice = data?.choices?.[0];
  const texto = choice?.message?.content;
  if (typeof texto !== 'string' || texto.trim() === '') return null;
  const u = data?.usage ?? {};
  const stop = choice?.finish_reason === 'length' ? 'max_tokens' : 'end_turn';
  return {
    content: [{ type: 'text', text: texto }],
    stop_reason: stop,
    usage: {
      input_tokens: u.prompt_tokens ?? 0,
      output_tokens: u.completion_tokens ?? 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  };
}

export async function llamarNvidia(payload: any, deps: NvidiaDeps = {}): Promise<any | null> {
  const key = (deps.apiKey ?? process.env.NVIDIA_API_KEY ?? '').trim();
  if (key === '') return null;
  const fetchFn = deps.fetchFn ?? fetch;
  const model = deps.model ?? process.env.NVIDIA_MODEL ?? NVIDIA_MODEL_DEFAULT;
  const { messages, max_tokens } = anthropicAOpenai(payload);
  if (messages.length === 0) return null;
  let resp: Response;
  try {
    resp = await fetchFn(NVIDIA_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, Accept: 'application/json' },
      body: JSON.stringify({ model, messages, max_tokens, temperature: 0.2, top_p: 0.9, stream: false }),
    });
  } catch {
    return null;
  }
  if (!resp.ok) {
    console.error('[nvidia] HTTP', resp.status, 'model', model);
    return null;
  }
  let data: any;
  try { data = await resp.json(); } catch { return null; }
  const out = openaiARespuestaAnthropic(data);
  if (out) out.__modelo = model;
  return out;
}
