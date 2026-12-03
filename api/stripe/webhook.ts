import { db } from '../../src/db.js';
import { jsonResponse } from '../../src/http.js';
import { rutaStripeWebhook } from '../../src/stripe.js';

export const config = { runtime: 'nodejs' };

export async function POST(req: Request): Promise<Response> {
  // La verificación de firma exige el raw body EXACTO (HMAC byte a byte).
  const raw = await req.text();
  const firma = req.headers.get('stripe-signature') ?? '';
  const r = await rutaStripeWebhook(db(), raw, firma);
  return jsonResponse(r.code, r.body);
}
