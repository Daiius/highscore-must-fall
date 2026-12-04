// MySQL → Postgres のデータ移行（prd/09-postgres.md §6）で**何をどの順に、どう読んで移すか**。
//
// 列の一覧と型は **Postgres の schema（`schema.ts`）から導く**（移行のために列を 2 か所に書かない）。
// 列名は MySQL と同じ（どちらも snake_case）。**表名は `user` → `users` だけが違う**（§3.2）。
// MySQL に列が無ければ SELECT が落ちて、何も書かずに止まる。
//
// 🔒 **日時の列は、MySQL にどう入ったかを列ごとに宣言する**（§6.3）。宣言の無い日時の列があれば、
// この module を読み込んだ時点で投げる（表を足したときに、黙って片方の読み方に落ちないように）。
//
// ⚠ 後片付けの PR（prd/09 §9 の 5）で、このディレクトリごと消す。

import { getTableColumns, getTableName, type Table } from 'drizzle-orm'
import {
  account,
  analysisJob,
  catalogAlias,
  rewardCatalog,
  rewardEntry,
  run,
  runImage,
  runPayload,
  session,
  upgradeCatalog,
  upgradeEntry,
  user,
  verification,
} from '../schema'
import { type ColumnSpec, type DatetimeSource, kindOfSqlType } from './convert'

export type PlannedTable = {
  /** Postgres の表名 */
  name: string
  /** MySQL の表名 */
  source: string
  columns: ColumnSpec[]
  /** 違反の一覧で行を示す列（PK） */
  keys: string[]
  /**
   * 秘密の値（OAuth のトークン）や個人情報（メールアドレス）を持つ表。違反の一覧に Postgres のエラーの
   * `detail`（`Key (email)=(…) already exists` のように**値そのもの**を含む）を出さない
   */
  hasSecrets?: boolean
}

type PlanOptions = {
  /** 日時の列ごとの読み方。**日時の列すべて**を挙げる（過不足があれば投げる） */
  datetime?: Record<string, DatetimeSource>
  hasSecrets?: boolean
}

export const plan = (
  table: Table,
  source: string,
  keys: string[],
  { datetime = {}, hasSecrets }: PlanOptions = {},
): PlannedTable => {
  const name = getTableName(table)
  const columns = Object.values(getTableColumns(table)).map((c) => ({
    name: c.name,
    kind: kindOfSqlType(c.getSQLType()),
  }))
  const names = columns.map((c) => c.name)
  for (const k of keys) {
    if (!names.includes(k)) throw new Error(`${name} に列 ${k} が無い`)
  }
  for (const col of Object.keys(datetime)) {
    const found = columns.find((c) => c.name === col)
    if (found?.kind !== 'timestamptz') throw new Error(`${name}.${col} は日時の列ではない`)
  }
  return {
    name,
    source,
    keys,
    hasSecrets,
    columns: columns.map((c) => {
      if (c.kind !== 'timestamptz') return c
      const how = datetime[c.name]
      if (!how) {
        throw new Error(
          `${name}.${c.name} の読み方（utc / utc-plus-9h）が宣言されていない（prd/09 §6.3）`,
        )
      }
      return { ...c, datetime: how }
    }),
  }
}

/**
 * **移す表**（FK の順。親を先に入れる）。prd/09 §6.2。
 *
 * - 認証の表（`user`・`account`）の日時は better-auth が書いた値なので 9 時間足す（§6.3）
 * - ほかの `TIMESTAMP` は DB の既定値で入った値、`DATETIME` はアプリが UTC で書いた値で、どちらも読んだまま
 * - 違反の一覧で行を示すのは PK だけ。`users`（メールアドレス）・`account`（トークン）はエラーの詳細も出さない
 */
export const MIGRATED_TABLES: readonly PlannedTable[] = [
  plan(user, 'user', ['id'], {
    datetime: { created_at: 'utc-plus-9h', updated_at: 'utc-plus-9h' },
    hasSecrets: true,
  }),
  plan(account, 'account', ['id'], {
    datetime: {
      access_token_expires_at: 'utc-plus-9h',
      refresh_token_expires_at: 'utc-plus-9h',
      created_at: 'utc-plus-9h',
      updated_at: 'utc-plus-9h',
    },
    hasSecrets: true,
  }),
  plan(run, 'run', ['id'], {
    datetime: { played_at: 'utc', created_at: 'utc', updated_at: 'utc' },
  }),
  plan(upgradeCatalog, 'upgrade_catalog', ['id'], { datetime: { created_at: 'utc' } }),
  plan(rewardCatalog, 'reward_catalog', ['id'], { datetime: { created_at: 'utc' } }),
  plan(catalogAlias, 'catalog_alias', ['id']),
  plan(runPayload, 'run_payload', ['run_id']),
  plan(upgradeEntry, 'upgrade_entry', ['id']),
  plan(rewardEntry, 'reward_entry', ['id']),
  plan(runImage, 'run_image', ['id'], { datetime: { created_at: 'utc' } }),
  plan(analysisJob, 'analysis_job', ['run_id'], {
    datetime: { leased_until: 'utc', created_at: 'utc', updated_at: 'utc' },
  }),
]

/**
 * **移さない表**。移行先で空であることだけを確かめる（二重実行・取り違えの検出）。
 * - `session` … 切り替えの後に一度ログインし直すだけ（利用者は今のところ所有者 1 人）
 * - `verification` … OAuth の往復の途中の状態だけ
 */
export const SKIPPED_TABLES: readonly string[] = [getTableName(session), getTableName(verification)]

/**
 * 移行先に適用済みであるべき**唯一の**マイグレーション（Postgres の 0000。`drizzle/` のフォルダ名）。
 * 移行は 0000 の直後の DB にだけ流す。⚠ 切り替えの前に後続のマイグレーションを足したら、
 * この移行が新しい表・列を扱えるかを見直してからここを更新する。
 */
export const EXPECTED_MIGRATION = '20261204160500_postgres'
