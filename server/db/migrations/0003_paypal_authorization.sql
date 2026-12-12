-- The PayPal authorization id of an authorize-then-capture order (temporary
-- bridge, server/payments/paypal.ts): the hold placed when the payer approves,
-- captured later by the owner or voided. The id a capture, a void or a dispute
-- is answered with before the money is taken.
--
-- Idempotent on purpose, like 0001/0002: the dev database and the candidate
-- seed replay every migration file on start, and production applies this with
-- `npm run migrate` — a second run must be a no-op, not an error. The column
-- simply stops being written when the bridge is removed.
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "paypal_authorization_id" text;
