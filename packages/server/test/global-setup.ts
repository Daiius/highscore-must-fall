// test:db の用意（prd/09-postgres.md §8.2）。本番と同じ手順をそのまま通す:
//   1. superuser で provision（DATABASE・ロール・権限。database/src/provision.ts）
//   2. 管理ロールで drizzle/ のマイグレーションを当てる（push ではなく、本番に流す SQL そのもの）
//   3. テスト本体は server ロール（DML のみ）で動く ── 権限の付け忘れもここで捕まる
//
// ローカルでは server コンテナの中で `pnpm test:db`、CI では GitHub Actions の postgres service に対して流す。

import { fileURLToPath } from 'node:url'
import { connectionConfig, createDb } from 'database/connection'
import { provision } from 'database/provision'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'

const env = process.env
const testDatabase = `${env.PG_DATABASE ?? 'highscore_must_fall'}_test`
const migrationsFolder = fileURLToPath(new URL('../../database/drizzle', import.meta.url))

const REQUIRED = [
  'PG_HOST',
  'PG_SUPERUSER',
  'PG_SUPERUSER_PASSWORD',
  'PG_ADMIN_USER',
  'PG_ADMIN_PASSWORD',
  'PG_USER',
  'PG_PASSWORD',
] as const

function superuserConfig() {
  return {
    host: env.PG_HOST,
    port: env.PG_PORT ? Number(env.PG_PORT) : 5432,
    user: env.PG_SUPERUSER,
    password: env.PG_SUPERUSER_PASSWORD,
  }
}

async function dropTestDatabase() {
  const superuser = new pg.Client({ ...superuserConfig(), database: 'postgres' })
  await superuser.connect()
  try {
    await superuser.query(
      `drop database if exists ${pg.escapeIdentifier(testDatabase)} with (force)`,
    )
  } finally {
    await superuser.end()
  }
}

export async function setup() {
  const missing = REQUIRED.filter((name) => !env[name])
  if (missing.length > 0) {
    throw new Error(
      `test:db の env が不足しています（${missing.join(' / ')}）。` +
        'ローカルでは server コンテナの中で、CI では postgres service に対して流す（prd/09 §8.2）。',
    )
  }

  // 毎回まっさらな状態から作り直す。
  await dropTestDatabase()
  const superuser = new pg.Client({ ...superuserConfig(), database: 'postgres' })
  await superuser.connect()
  try {
    await provision(
      superuser,
      (database) => new pg.Client({ ...superuserConfig(), database }),
      {
        database: testDatabase,
        admin: { user: env.PG_ADMIN_USER ?? '', password: env.PG_ADMIN_PASSWORD ?? '' },
        server: { user: env.PG_USER ?? '', password: env.PG_PASSWORD ?? '' },
      },
      { log: () => {} },
    )
  } finally {
    await superuser.end()
  }

  const admin = new pg.Pool({
    ...connectionConfig('admin', { ...env, PG_DATABASE: testDatabase }),
    max: 1,
  })
  try {
    await migrate(createDb(admin), { migrationsFolder })
  } finally {
    await admin.end()
  }
}

export async function teardown() {
  if (!env.PG_HOST || !env.PG_SUPERUSER) return
  await dropTestDatabase()
}
