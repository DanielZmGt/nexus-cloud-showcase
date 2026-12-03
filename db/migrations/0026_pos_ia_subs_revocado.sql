-- pos_ia_subs.revocado_en: la suscripción se revocó por un reembolso o una disputa.
--
-- Marcar estado = 'cancelada' no bastaba: si la suscripción seguía viva en Stripe, el
-- siguiente invoice.paid la volvía a poner 'activa'. Ahora el webhook la cancela en Stripe
-- de inmediato Y deja esta marca, que invoice.paid e invoice.payment_failed respetan. Un
-- checkout nuevo (otra suscripción, pagada) la limpia.
--
-- Idempotente.

alter table pos_ia_subs add column if not exists revocado_en timestamptz;
