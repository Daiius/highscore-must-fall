// database: Drizzle スキーマ・DB クライアントのエントリポイント。
// server はここから db / schema / relations を import する。
// スキーマ定義は ./schema、リレーションは ./relations。方針: ../../.claude/rules/database.md

import pg from 'pg'
import { connectionConfig, createDb } from './connection'

// .env.database があれば読み込む（compose 実行時は env が注入されるため任意）。
// Node 22+ の組み込み。ファイル未存在時は throw するので握りつぶす。
try {
  process.loadEnvFile('.env.database')
} catch {
  // 環境変数が既に注入されている想定（docker compose / CI）。
}

/**
 * 接続設定。必須の変数が無ければ throw する（設定し忘れを既定値で黙って埋めない。prd/09 §2.2）。
 * ただし **DB に触らない単体テスト**（`vitest` の通常の `test`）は、この module を import するだけで
 * 落ちないようにする（接続は最初のクエリまで張られないので、設定が空でも import は安全）。
 */
function serverConfig(): pg.PoolConfig {
  try {
    return connectionConfig('server')
  } catch (error) {
    if (process.env.VITEST) return {}
    throw error
  }
}

/**
 * server ロールの接続（DML のみ。prd/09 §2）。接続は最初のクエリまで張られない。
 *
 * プールの上限は同居先の Postgres の `max_connections` をほかのプロジェクトと分け合うので小さく明示する
 * （node-postgres の既定は 10。§2.1）。`PG_POOL_MAX` で差し替えられる。
 *
 * ⚠ node-postgres は bigint・numeric（`count(*)`・`avg(…)` など）を文字列で返す。drizzle の `count()` は
 * 数値に直すが、`sql` の断片で集計を取るときは `.mapWith(Number)` を通す（§3.6）。
 */
export const client = new pg.Pool({
  ...serverConfig(),
  max: process.env.PG_POOL_MAX ? Number(process.env.PG_POOL_MAX) : 5,
})

// 🔒 アイドルの接続が DB 側で切られたとき（Postgres の再起動・`pg_terminate_backend`・ネットワーク断）、
// Pool は 'error' を emit する。リスナーが無いと未処理の例外で**プロセスごと落ちる**（停止の手順も通らない）。
// Pool は壊れた接続を自分で捨て、次のクエリで張り直すので、ここではログを出すだけにする
// （girls-side で dev に `pg_terminate_backend` を当てて確かめた挙動）。
client.on('error', (error) => {
  console.error('pg pool: idle client error (discarded and re-created on demand):', error)
})

export const db = createDb(client)

// カタログ名称リストの正典（DB 非依存）。server が「この行は seed 由来か」を判定するのに使う
// （seed の名前は消せない＝孤児掃除・マージの対象外。prd/08 §7）。
export * from './catalog-data'
export { createDb, type Db, pgErrorCode, type Tx } from './connection'
export { relations } from './relations'
export * from './schema'
