-- Política explícita «sin acceso» para anon/authenticated en las tablas con RLS y sin
-- políticas (advisor de Supabase 0008 «RLS Enabled No Policy»).
--
-- No cambia la conducta: RLS sin políticas ya niega todo a anon/authenticated. Lo
-- que cambia es que la intención queda escrita en el esquema en vez de parecer un
-- olvido. Todas estas tablas se leen y escriben SOLO del lado del servidor: el
-- worker con DATABASE_URL (dueño de las tablas, salta RLS) y el landing con la llave
-- service_role (salta RLS). El cliente del navegador del landing sólo usa Auth.
--
-- Una tabla nueva que se exponga al navegador necesita su política propia y
-- permisiva; ésta no la estorba porque las políticas permisivas se suman con OR.
--
-- Idempotente.

do $$
declare
  t text;
begin
  foreach t in array array[
    -- [showcase excerpt] tables of the licensing subsystem removed from this list
    'auditorias', 'descarga_codigos', 'geo_ip', 'ia_consultas', 'ia_cuentas', 'ia_uso',
    'installs', 'landing_eventos', 'pago_eventos', 'pos_ia_subs', 'suscripciones', 'trials',
    'worker_eventos'
  ] loop
    execute format('drop policy if exists sin_acceso_cliente on public.%I', t);
    execute format(
      'create policy sin_acceso_cliente on public.%I for all to anon, authenticated using (false) with check (false)',
      t);
  end loop;
end $$;
