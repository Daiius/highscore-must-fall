// Postgres への接続設定（prd/09-postgres.md §2）。**プールは作らない**（作るのは呼び出し側）。
//
// ロールは 2 つ:
//   - server ロール（DML のみ）… 常駐の server。`PG_USER` / `PG_PASSWORD`
//   - 管理ロール（DDL）     … migrate / seed（とデータ移行）。`PG_ADMIN_USER` / `PG_ADMIN_PASSWORD`
//
// 🔒 変数名は MySQL の頃（`DB_HOST` / `MYSQL_*`）と衝突させない（§2.2）。切り替えの前に本番の env へ
// 両方を並べて置き、新旧どちらのイメージが動いても自分の変数を読めるようにするため。
// ⚠ libpq 標準の `PGHOST` などは使わない。node-postgres が**暗黙に読む**ので、設定し忘れても
// 別の値で繋がってしまう。下で user / password を明示し、未設定なら throw する。

import { drizzle } from 'drizzle-orm/node-postgres'
import type pg from 'pg'
import { relations } from './relations'

export type DbRole = 'server' | 'admin'

/** ロールごとに、資格情報を読む環境変数の**名前**（値ではない）。 */
const CREDENTIAL_ENV: Record<DbRole, { userEnv: string; passwordEnv: string }> = {
  server: { userEnv: 'PG_USER', passwordEnv: 'PG_PASSWORD' },
  admin: { userEnv: 'PG_ADMIN_USER', passwordEnv: 'PG_ADMIN_PASSWORD' },
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]
  if (!value) throw new Error(`${name} が未設定です（prd/09-postgres.md §2.2）`)
  return value
}

export function connectionConfig(
  role: DbRole,
  env: NodeJS.ProcessEnv = process.env,
): pg.PoolConfig {
  const names = CREDENTIAL_ENV[role]
  return {
    host: required(env, 'PG_HOST'),
    port: env.PG_PORT ? Number(env.PG_PORT) : 5432,
    database: required(env, 'PG_DATABASE'),
    user: required(env, names.userEnv),
    password: required(env, names.passwordEnv),
  }
}

/** プールから drizzle を組み立てる（server・migrate・seed が同じ形で使う）。 */
export const createDb = (client: pg.Pool | pg.Client) => drizzle({ client, relations })

export type Db = ReturnType<typeof createDb>

/** `db.transaction` のコールバックが受け取るハンドル（手で書くと drizzle の更新で静かにずれるので導出する）。 */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

/**
 * drizzle が包んだエラーから Postgres の SQLSTATE を取り出す。
 * drizzle はドライバのエラーを `DrizzleQueryError` で包む（`cause` に元のエラー）ので、`cause` を辿って `code` を探す。
 */
export function pgErrorCode(error: unknown): string | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current; depth++) {
    const code = (current as { code?: unknown }).code
    // SQLSTATE は 5 文字（node の `ECONNREFUSED` などを拾わない）。
    if (typeof code === 'string' && code.length === 5) return code
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}
