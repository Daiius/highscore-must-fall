// マイグレーション適用エントリ。`drizzle-kit generate` が作った
// drizzle/<timestamp>_<name>/migration.sql を順に適用する（未適用のものだけが走る。
// 記録先は drizzle.__drizzle_migrations）。
//
// **生成は drizzle-kit（dev 専用）、適用は drizzle-orm の migrator**（本番の実行時依存）。
// これにより本番イメージに drizzle-kit を入れずに適用でき、**dev と本番で適用経路が 1 本になる**
// ——本番で初めて走らせる経路が無くなる。
//
//   dev / ホストから … pnpm db:migrate      → tsx migrate.ts
//   本番イメージ内   … docker compose run   → node /app/migrate.js
//
// 🔒 **管理ロール（DDL）で実行する**（`PG_ADMIN_USER` / `PG_ADMIN_PASSWORD`。prd/09 §2）。
// 常駐の server のロールには DDL の権限が無い。
// ⭐ Postgres は DDL もトランザクションに入るので、途中で失敗したら丸ごと戻る。
//
// ⚠ **このファイルはパッケージルート直下に置く**（src/ ではない）。migrationsFolder を
// このファイルからの相対で解くため、`./drizzle` が dev では packages/database/drizzle を、
// バンドル後は /app/drizzle を指す必要がある。src/ に置くと両者がずれる。
// cwd 相対にしないのは、実行のしかた（どこから叩くか）で壊れるため。

import { fileURLToPath } from 'node:url'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { connectionConfig, createDb } from './src/connection'
import { shutdown } from './src/shutdown'

try {
  process.loadEnvFile('.env.database')
} catch {
  // env は既に注入済みの想定。
}

const migrationsFolder = fileURLToPath(new URL('./drizzle', import.meta.url))
const client = new pg.Pool({ ...connectionConfig('admin'), max: 1 })

// 一発限りの CLI。終了は shutdown() に任せる（プールの close が返らなくても必ず終わる）。
try {
  await migrate(createDb(client), { migrationsFolder })
  console.log('migrations applied (up to date)')
  await shutdown(0, client)
} catch (err) {
  // ⚠ err.message だけを出さない。DrizzleQueryError の message は「Failed query: <SQL>」で、
  // 本当の理由（権限不足・型の不整合など）は cause に連なっている。Error ごと渡すと cause まで出る。
  console.error(err)
  await shutdown(1, client)
}
