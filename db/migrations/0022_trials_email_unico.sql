-- trials.email único: una prueba por correo, también bajo carrera.
--
-- `rutaTrialRegistro` lee «¿ya hay fila para este correo?» y, si no, inserta. Dos
-- registros simultáneos del mismo correo leían los dos «no» y los dos insertaban: dos
-- filas, dos códigos de descarga, y los dos devueltos en la respuesta — o sea, quien
-- conoce un correo ajeno recibía un código a nombre del dueño. Con el índice único el
-- insert va con `on conflict (email) do nothing` y el perdedor sigue el camino del
-- reenvío, que nunca devuelve el código (src/rutas.ts).
--
-- Idempotente. Aplicar A MANO en Supabase ANTES de desplegar el código: `on conflict
-- (email)` sin índice único falla con 42P10 y tumbaría todo registro de prueba.

create unique index if not exists trials_email_key on trials (email);
drop index if exists idx_trials_email;
