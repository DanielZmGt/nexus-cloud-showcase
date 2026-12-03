# Nexus Cloud — operator backend (excerpt)

Nexus POS is a point-of-sale system for small businesses in Mexico that runs on the store's own
computers. This repository is the cloud side the product needs around it: a set of Vercel
serverless functions, a long-running worker on Railway, and a Postgres database on Supabase.
Together they take payments through Stripe, register self-serve trials, hand out the installer
from private GitHub Releases, run paid AI features for installations with an active
subscription, and give the operator an admin panel with logs and analytics.

## My role

Sole developer: design, implementation, infrastructure, tests and operations.

## Tech stack

- TypeScript (strict), Node.js 20, Vitest
- Vercel serverless functions (`@vercel/node`, Web `Request`/`Response` handlers)
- Railway worker: plain `node:http` server in a Docker image
- Supabase Postgres through `postgres.js` (pgbouncer transaction mode), row-level security,
  database webhooks, `pg_cron`
- Stripe Checkout Sessions and webhooks (card and OXXO cash payments, subscriptions)
- Resend for transactional e-mail
- GitHub Releases (private repo) for installer distribution
- LLM calls through an OpenAI-compatible provider with the Anthropic SDK as fallback

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    L[Marketing site<br/>server-side proxy]
    P[POS installations<br/>Windows desktop]
    A[Operator browser]
  end
  subgraph Vercel["Vercel (serverless API)"]
    CK["/checkout"]
    WH["/stripe/webhook"]
    TR["/trial/registro · /trial/verificar"]
    DL["/descarga · /descarga/instalador"]
    AU["/auditor · /dbchat (enqueue + poll)"]
    AD["/admin (panel + data)"]
  end
  subgraph Railway["Railway worker (node:http)"]
    SY["sync AI routes"]
    JB["webhook job path"]
  end
  DB[(Supabase Postgres)]
  ST[Stripe]
  GH[GitHub Releases<br/>private]
  RS[Resend]
  LLM[LLM providers<br/>primary + fallback]

  L --> CK --> ST
  ST -- signed events --> WH --> DB
  L --> TR --> DB
  TR --> RS
  P --> DL --> GH
  P --> AU --> DB
  DB -- "insert in auditorias → DB webhook (shared secret)" --> JB
  JB --> LLM
  JB -- result --> DB
  P --> SY --> LLM
  A --> AD --> DB
  WH --> RS
```

The Vercel functions are thin: each one parses the request and calls a plain function in `src/`
that takes its dependencies as parameters and returns `{ code, body }`. That keeps the business
logic testable without a running server, a database or Stripe.

## Notable problems solved

1. **Idempotent Stripe webhook that survives retries and out-of-order events.** Every event is
   checked against `pago_eventos` first and recorded only at the end, so a failure before the end
   leaves Stripe free to retry. If the customer e-mail did not go out, the handler answers 503 on
   purpose so the retry resends it. `invoice.paid` can arrive before `checkout.session.completed`,
   so either one may create the row and the other only completes it. Field names that moved
   between Stripe API versions are read from both places.
   `src/stripe.ts`, `api/stripe/webhook.ts`, `tests/stripe_pos_ia.test.ts`.
2. **Refunds and disputes that actually revoke.** Marking a row cancelled was not enough: the next
   `invoice.paid` reactivated it. A full refund or a dispute now cancels the subscription in
   Stripe immediately and sets `revocado_en`, which renewals respect. Partial refunds are logged
   and change nothing. Grants made by hand by the operator (`origen = 'manual'`) are never
   overwritten by a webhook. `src/stripe.ts`, `db/migrations/0026_pos_ia_subs_revocado.sql`.
3. **Trial sign-up that does not leak codes.** A new e-mail gets its download code in the response;
   an e-mail that already has a trial never does — the code is re-sent to that inbox instead, with
   its own tighter limit. Two simultaneous sign-ups for the same e-mail are resolved by a unique
   index and `on conflict do nothing`; the trial row and its download code are written in one
   transaction. Expired verification links are renewed on resend.
   `src/rutas.ts`, `api/trial/[[...slug]].ts`, `db/migrations/0022_trials_email_unico.sql`,
   `tests/ruta_trial.test.ts`.
4. **Serverless functions against a transaction-mode pooler.** Queries hung forever in warm
   lambdas. The fix was a combination: explicit connect/idle/lifetime timeouts, one connection with
   `max_pipeline: 1`, running multi-query views in series instead of `Promise.all`, and an
   ephemeral connection per admin request so a timeout in one request cannot destroy the socket
   another request is using. `src/db.ts`, `src/admin.ts`, `api/admin/[[...slug]].ts`.
5. **Staying inside the Vercel Hobby limit of 12 functions.** Related routes share one catch-all
   function (`[[...slug]].ts`) and `vercel.json` rewrites map public paths onto them. A test counts
   the functions so a new file cannot silently break the next deploy.
   `vercel.json`, `api/*/[[...slug]].ts`, `tests/funciones_vercel_limite.test.ts`.
6. **Installer delivery from a private release repo.** The server resolves a short-lived signed
   download URL with its own token, so the token never reaches the client. The installer and its
   signed manifest are always taken from the same `releases/latest` response, and the result is
   memoized for 15 s per instance so release checks do not multiply GitHub API calls.
   `src/descargas.ts`, `tests/instalador_del_latest.test.ts`.
7. **Rate limits keyed on an IP you can trust.** The client IP comes from the platform's hop, not
   the spoofable left end of `X-Forwarded-For`. IPv6 addresses are bucketed by /64. When requests
   arrive through the marketing site's proxy, the visitor's IP is honored only if it comes with a
   shared secret of at least 32 characters (compared in constant time). The in-memory limiter
   sweeps expired keys so it cannot be used to exhaust memory. `src/http.ts`, `src/ratelimit.ts`.
8. **AI jobs without a direct link from Vercel to the worker.** An API call inserts a row in
   `auditorias`; a Supabase database webhook calls the worker with a shared secret; the worker
   answers 202 at once, runs the model and writes the result, and the client polls. Calls go to
   the primary provider and fall back to Anthropic. Questions and answers are logged with hard
   size caps and purged after 30 days by `pg_cron`.
   `worker/jobs.ts`, `worker/server.ts`, `worker/nvidia.ts`, `src/ia_consultas.ts`,
   `db/migrations/0016_ia_consultas.sql`, `tests/worker_jobs.test.ts`.

Admin access uses one owner token plus per-operator tokens stored in the environment only as
SHA-256 hashes, so reading the deployment's variables does not grant access, and revoking one
operator does not rotate anyone else's token (`src/admin.ts`).

## What's in this excerpt / what's left out

Included: the main Vercel handlers behind `vercel.json`, the Stripe, trial, download, admin and AI
job code, the trimmed Railway worker, a selection of Supabase migrations, tests, and the
`vercel.json` / `railway.toml` / Dockerfile that show how it is deployed.

Left out: licensing, deployment secrets and customer-specific code are omitted. A licensing
subsystem exists and is not part of this excerpt; places where the remaining code touches it are
marked `[showcase excerpt]`. E-mail templates, the AI prompts, the admin panel's HTML and some
helper modules are also left out, so the excerpt is meant for reading and does not build on its
own.

## Resumen en español

Backend en la nube de Nexus POS, un punto de venta para pequeños negocios en México que corre en
las computadoras de la tienda. Funciones serverless en Vercel, un worker en Railway y Postgres en
Supabase: cobros con Stripe (tarjeta y OXXO, pagos únicos y suscripciones), registro de pruebas
gratuitas, descarga del instalador desde releases privados de GitHub, funciones de IA para
instalaciones con suscripción activa y un panel de administración con bitácoras y analítica.
Lo desarrollé yo solo. Lo más interesante: el webhook de Stripe idempotente que tolera reintentos
y eventos fuera de orden, reembolsos que sí revocan, un registro de pruebas que no filtra
códigos, conexiones estables entre funciones serverless y el pooler de Postgres, y una cola de
trabajos de IA disparada por un webhook de la base de datos. El subsistema de licencias, los
secretos y el código específico de clientes no se incluyen.

Curated excerpt of a private codebase, shared for portfolio review. © Daniel Zamudio. All rights reserved.
