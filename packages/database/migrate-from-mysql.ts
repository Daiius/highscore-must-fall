// MySQL → Postgres のデータ移行（prd/09-postgres.md §6）。**一度きり**のエントリ。
//
// **薄い entry point に徹する。** 読み取りは `src/mysql-migration/mysql-source.ts`、
// 書き込み・違反の列挙・件数の照合は `src/mysql-migration/write.ts`、何をどう読むかは `plan.ts`。
//
// - 🔒 **MySQL には一切書かない**（読み取りは READ ONLY のトランザクション。戻し方の前提。§7.3）
// - 🔒 **Postgres へは全体を 1 つのトランザクションで書く。** 途中で失敗したら元のまま
// - **既定は dry-run**: 同じトランザクションで全部入れてみて（DB の CHECK・FK・UNIQUE で実際に検査する）、
//   **最後に ROLLBACK** する。`MIGRATE_APPLY=1` で COMMIT
// - 制約違反・表ごとの件数の不一致・日時の整合の崩れがあれば ROLLBACK して非 0 で終わる（apply でも）
// - 移行先が「0000 だけ適用済み・全表が空」でなければ何もせずに中止する（**seed より前に流す**。§7.2）
// - 移さない: `session`・`verification`（§6.2）
//
// 接続:
// - Postgres … `PG_HOST` / `PG_PORT` / `PG_DATABASE` と **管理ロール**（`PG_ADMIN_USER` / `PG_ADMIN_PASSWORD`）。
//   移行先の確認で `drizzle` schema（マイグレーションの記録）を読むため
// - MySQL … `MYSQL_HOST` / `MYSQL_PORT`（既定 3306）/ `MYSQL_USER` / `MYSQL_PASSWORD` / `MYSQL_DATABASE`
//
//   dev（compose 網の中から。`docker compose --profile mysql up -d db-mysql` で旧 MySQL を起こしておく）:
//     docker compose exec -e MYSQL_HOST=db-mysql server pnpm db:migrate-from-mysql
//   本番（イメージに同梱。distroless なので command を node から書く）:
//     command: ["node", "/app/migrate-from-mysql.js"]（apply は env に MIGRATE_APPLY=1 を足す）
//
// ⚠ 後片付けの PR（prd/09 §9 の 5）で、このエントリ・`src/mysql-migration/`・`mysql2` の依存を外す。

import pg from 'pg'
import { connectionConfig } from './src/connection'
import {
  type MysqlSource,
  mysqlConfigFromEnv,
  openMysqlSource,
} from './src/mysql-migration/mysql-source'
import {
  assertTargetPristine,
  canCommit,
  formatReport,
  migrateInto,
  TargetNotReadyError,
} from './src/mysql-migration/write'
import { shutdown } from './src/shutdown'

try {
  process.loadEnvFile('.env.database')
} catch {
  // env は既に注入済みの想定。
}

const APPLY = process.env.MIGRATE_APPLY === '1'

const main = async (client: pg.Client): Promise<number> => {
  const pgConfig = connectionConfig('admin')
  const mysqlConfig = mysqlConfigFromEnv()
  console.log(
    `MySQL ${mysqlConfig.host}:${mysqlConfig.port}/${mysqlConfig.database} → Postgres ${pgConfig.host}:${pgConfig.port}/${pgConfig.database}` +
      (APPLY
        ? '（MIGRATE_APPLY=1: 問題が無ければ COMMIT する）'
        : '（dry-run: 最後に ROLLBACK する。MIGRATE_APPLY=1 で実書込）'),
  )

  await client.connect()
  let source: MysqlSource | null = null
  try {
    await client.query('begin')
    await assertTargetPristine(client)
    // 🔴 セッションを UTC に固定して読み返す。UTC でなければここで投げ、Postgres には何も書かない
    source = await openMysqlSource(mysqlConfig)
    console.log(
      `MySQL の時刻帯: global=${source.zones.global} system=${source.zones.system}（読み取りのセッションは UTC に固定した）`,
    )

    const report = await migrateInto(client, source, {
      onProgress: (table, written) =>
        process.stdout.write(`\r  ${table}: ${written} 行`.padEnd(48)),
    })
    process.stdout.write('\n')
    console.log(formatReport(report))

    if (!canCommit(report)) {
      await client.query('rollback')
      console.error(
        '✗ 制約違反・件数の不一致・日時の整合の崩れのどれかがある。ROLLBACK した（Postgres は元のまま）',
      )
      return 1
    }
    if (!APPLY) {
      await client.query('rollback')
      console.log(
        '✓ dry-run: 全件が制約を満たし、件数も一致した。ROLLBACK した（MIGRATE_APPLY=1 で実書込）',
      )
      return 0
    }
    await client.query('commit')
    console.log('✓ COMMIT した。続けて seed.js を流す（prd/09 §7.2）')
    return 0
  } catch (err) {
    await client.query('rollback').catch(() => {})
    if (err instanceof TargetNotReadyError) {
      console.error(`✗ 中止（何も書いていない）: ${err.message}`)
    } else {
      // pg のエラーは detail・constraint に理由がある。⚠ 値を含みうるので、本番では出力の扱いに注意する
      console.error(err)
      console.error('✗ 失敗。ROLLBACK した（Postgres は元のまま）')
    }
    return 1
  } finally {
    await source?.close().catch((e) => console.error('MySQL の切断に失敗', e))
  }
}

const client = new pg.Client(connectionConfig('admin'))
const code = await main(client).catch((err) => {
  console.error(err)
  return 1
})
await shutdown(code, client)
