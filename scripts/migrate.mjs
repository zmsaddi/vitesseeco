/**
 * Apply the repository's SQL migrations to a target database.
 *
 *   DATABASE_URL=postgres://… node scripts/migrate.mjs      (or: npm run migrate)
 *
 * This is the one command that keeps a deployed database in step with the schema.
 * Production runs on Neon and used to be migrated BY HAND; forgetting that step
 * once took the whole shop down (every `insert into orders` 500'd because a
 * column a release added did not exist). Encoding the step as a command removes
 * that class of outage: run it as part of every release, after the deploy whose
 * commit introduced the migration.
 *
 * Every migration file is written to be idempotent (`IF NOT EXISTS`,
 * `ADD VALUE IF NOT EXISTS`), so replaying all of them is a safe no-op on a
 * database that is already current. Statements run in autocommit (no wrapping
 * transaction) so `ALTER TYPE … ADD VALUE` is accepted. The script is additive
 * only — it never drops anything, matching drizzle.config.ts `strict`.
 *
 * It reads DATABASE_URL and nothing else, never prints the connection string,
 * and verifies TLS for any non-loopback host (e.g. Neon).
 */
import pg from 'pg'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

const url = process.env.DATABASE_URL
if (!url) {
  console.error('FATAL: DATABASE_URL is not set. Point it at the database to migrate.')
  process.exit(2)
}

// Loopback needs no TLS; everything else (Neon) must present a verifiable cert —
// never disable verification.
const host = (() => {
  const m = url.match(/@([^/:?]+)/)
  return m ? m[1] : ''
})()
const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1'
const db = (url.match(/\/([^/?]+)(\?|$)/) || [])[1] ?? '(unknown)'
console.log(`→ migrating ${isLoopback ? 'local' : host} / ${db}`)

const migrationsDir = join(process.cwd(), 'server', 'db', 'migrations')
const files = readdirSync(migrationsDir)
  .filter((n) => n.endsWith('.sql'))
  .sort()
if (files.length === 0) {
  console.error(`FATAL: no .sql migrations found in ${migrationsDir}`)
  process.exit(2)
}

const client = new pg.Client({
  connectionString: url,
  ssl: isLoopback ? false : { rejectUnauthorized: true },
})
await client.connect()

let applied = 0
let skipped = 0
try {
  for (const file of files) {
    const contents = readFileSync(join(migrationsDir, file), 'utf8')
    for (const statement of contents.split('--> statement-breakpoint')) {
      const sql = statement
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .trim()
      if (!sql) continue
      try {
        await client.query(sql)
        applied++
      } catch (error) {
        // An object that already exists means this migration (or part of it) is
        // already in place — the idempotent no-op we expect on a current DB.
        if (/already exists/i.test(error.message)) {
          skipped++
          continue
        }
        console.error(`\n✗ ${file}: ${error.message}\n  while running: ${sql.slice(0, 120)}`)
        throw error
      }
    }
    console.log(`  ✓ ${file}`)
  }
} finally {
  await client.end()
}

console.log(`\n✅ migrations applied — ${files.length} file(s), ${applied} statement(s) run, ${skipped} already present.`)
