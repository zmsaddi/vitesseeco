-- The authorized (held) order state: money is held at checkout and captured
-- later. A new order_status value between awaiting_payment and paid, and the
-- timestamp it stamps.
--
-- Idempotent on purpose, like 0001: the dev database and the candidate seed
-- replay every migration file on start, and production applies this with
-- `npm run migrate` — a second run must be a no-op, not an error. The enum value is
-- permanent (PostgreSQL cannot drop one).
ALTER TYPE "order_status" ADD VALUE IF NOT EXISTS 'authorized' BEFORE 'paid';
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "authorized_at" timestamp with time zone;
