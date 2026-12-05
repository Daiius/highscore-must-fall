// データ移行の **Postgres 側**（prd/09-postgres.md §6）。MySQL には依存しない ── 入力は `MigrationSource`
// （本番は `mysql-source.ts`、実 DB テストは行を直接与える）。
//
// 🔒 **トランザクションは呼び出し側が持つ**（`BEGIN` してから `migrateInto` を呼び、結果を見て
// `COMMIT` / `ROLLBACK` する）。ここは途中で `SAVEPOINT` を使うだけで、確定も取り消しもしない。
//
// 制約違反は**違反した行で止まらず全部列挙する**（§6.4）。まとめて INSERT し、失敗した束だけ
// `SAVEPOINT` まで戻して 1 行ずつ入れ直す（違反の無い大部分は速く、違反した行は行ごとに理由が取れる）。
//
// ⚠ 後片付けの PR（prd/09 §9 の 5）で、このディレクトリごと消す。

import type pg from 'pg'
import { ConversionError, type CountMismatch, compareCounts, convertRow, rowKey } from './convert'
import { EXPECTED_MIGRATION, MIGRATED_TABLES, type PlannedTable, SKIPPED_TABLES } from './plan'

/** 移行元から読む範囲 */
export type SourceQuery = {
  /** MySQL の表名 */
  table: string
  columns: readonly string[]
}

/** 移行元。MySQL の読み取りと、テストの行の注入が同じ形を満たす */
export type MigrationSource = {
  /** 件数（行を読むのと同じ時点のもの） */
  count(query: SourceQuery): Promise<number>
  /** 行を束で返す。列は `columns` の名前をキーに持つ */
  rows(query: SourceQuery): AsyncIterable<Record<string, unknown>[]>
}

export type Violation = {
  table: string
  /** 行を示す PK（`id=abc` など） */
  key: string
  /** 制約名。変換できなかった値は `conversion` */
  constraint: string
  /** SQLSTATE（23503 = FK・23514 = CHECK・23505 = UNIQUE・23502 = NOT NULL） */
  code?: string
  message: string
}

/** 日時の読み方の誤り（§6.3）を疑わせる行。違反と同じく、あれば確定しない */
export type TimeAnomaly = {
  check: string
  count: number
}

export type MigrationReport = {
  /** 移行元の表ごとの件数（Postgres の表名をキーにする） */
  sourceCounts: Record<string, number>
  /** 書き込み後の移行先の表ごとの件数 */
  targetCounts: Record<string, number>
  violations: Violation[]
  mismatches: CountMismatch[]
  timeAnomalies: TimeAnomaly[]
  /** 日時の列ごとの最小・最大（人の目で確かめる。§6.3） */
  datetimeRanges: { column: string; min: Date | null; max: Date | null }[]
}

/** 移行先が条件を満たさない（中止する）。何も書いていない */
export class TargetNotReadyError extends Error {}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

/** pg のエラー（drizzle を通さないので素のまま来る） */
type PgError = {
  code?: string
  constraint?: string
  message: string
  detail?: string
}

const asViolation = (table: PlannedTable, key: string, err: unknown): Violation => {
  if (err instanceof ConversionError) {
    return { table: table.name, key, constraint: 'conversion', message: err.message }
  }
  const e = err as PgError
  // 🔒 detail は違反した値そのものを含む（UNIQUE なら `Key (email)=(…)`）。秘密を持つ表では出さない
  const detail = e.detail && !table.hasSecrets ? `（${e.detail}）` : ''
  return {
    table: table.name,
    key,
    constraint: e.constraint ?? '(なし)',
    code: e.code,
    message: `${e.message}${detail}`,
  }
}

const countOf = async (client: pg.ClientBase, table: string): Promise<number> => {
  const { rows } = await client.query<{ n: number }>(
    `select count(*)::int as n from ${quote(table)}`,
  )
  return rows[0]?.n ?? 0
}

/**
 * 移行先が「適用済みのマイグレーションが 0000 の 1 本だけ・全表が空」であることを確かめる（§6.1）。
 * 二重実行と、接続先の取り違え（使い始めた DB に流す等）を止める。満たさなければ投げる。
 *
 * ⚠ seed の後に流すと、カタログの表が空でないので止まる。順序は「migrate → この移行 → seed」（§7.2）。
 */
export const assertTargetPristine = async (client: pg.ClientBase): Promise<void> => {
  const { rows: reg } = await client.query<{ migrations: string | null }>(
    `select to_regclass('drizzle.__drizzle_migrations')::text as migrations`,
  )
  if (!reg[0]?.migrations) {
    throw new TargetNotReadyError(
      'マイグレーションが当たっていない（drizzle.__drizzle_migrations が無い）。先に migrate.js を流す',
    )
  }
  // 「0000 の直後」であること。件数と識別子の両方で見る ── 後続のマイグレーションが当たった DB は、
  // 足された表やスキーマの変更をこの移行が知らないので始めない
  const { rows: applied } = await client.query<{ name: string | null }>(
    'select name from drizzle.__drizzle_migrations order by id',
  )
  const names = applied.map((r) => r.name)
  if (names.length !== 1 || names[0] !== EXPECTED_MIGRATION) {
    throw new TargetNotReadyError(
      names.length === 0
        ? 'マイグレーションが 1 本も適用されていない。先に migrate.js を流す'
        : `移行先のマイグレーションが 0000（${EXPECTED_MIGRATION}）の 1 本だけではない: ${names.map((n) => JSON.stringify(n)).join(', ')}`,
    )
  }

  const problems: string[] = []
  for (const table of [...MIGRATED_TABLES.map((t) => t.name), ...SKIPPED_TABLES]) {
    const n = await countOf(client, table)
    if (n !== 0) problems.push(`${table} が空ではない（${n} 行）`)
  }
  if (problems.length > 0) {
    throw new TargetNotReadyError(
      `移行先が空の DB（0000 適用直後）ではない。seed の後に流したか、二重実行か接続先の取り違えを疑う:\n  - ${problems.join('\n  - ')}`,
    )
  }
}

let savepointSeq = 0

/**
 * `fn` を SAVEPOINT の中で流す。失敗したらそこまで戻して例外を返す（トランザクションは生きたまま）。
 * 成功なら null。
 */
const trySavepoint = async (
  client: pg.ClientBase,
  fn: () => Promise<unknown>,
): Promise<unknown> => {
  const name = `mig_${++savepointSeq}`
  await client.query(`savepoint ${name}`)
  try {
    await fn()
    await client.query(`release savepoint ${name}`)
    return null
  } catch (err) {
    await client.query(`rollback to savepoint ${name}`)
    await client.query(`release savepoint ${name}`)
    return err
  }
}

const insertSql = (table: PlannedTable, rowCount: number): string => {
  const cols = table.columns.map((c) => quote(c.name)).join(', ')
  const width = table.columns.length
  const tuples = Array.from(
    { length: rowCount },
    (_, r) => `(${table.columns.map((_, c) => `$${r * width + c + 1}`).join(', ')})`,
  ).join(', ')
  return `insert into ${quote(table.name)} (${cols}) values ${tuples}`
}

export const queryFor = (table: PlannedTable): SourceQuery => ({
  table: table.source,
  columns: table.columns.map((c) => c.name),
})

/**
 * 日時の読み方の誤り（§6.3）を疑わせる行を数える。
 * どの run も持ち主のユーザーより後に作られる（ログインしてから投入する）。認証の表の 9 時間の扱いを
 * 取り違えると崩れうる。`run.created_at` は秒の精度なので 1 秒の幅を許す。
 */
const findTimeAnomalies = async (client: pg.ClientBase): Promise<TimeAnomaly[]> => {
  const { rows } = await client.query<{ n: number }>(
    `select count(*)::int as n from run r join users u on u.id = r.owner_id
      where r.created_at < u.created_at - interval '1 second'`,
  )
  const n = rows[0]?.n ?? 0
  return n > 0 ? [{ check: 'run.created_at が持ち主の users.created_at より前', count: n }] : []
}

const datetimeRangesOf = async (client: pg.ClientBase) => {
  const ranges: MigrationReport['datetimeRanges'] = []
  for (const table of MIGRATED_TABLES) {
    for (const col of table.columns.filter((c) => c.kind === 'timestamptz')) {
      const { rows } = await client.query<{ min: Date | null; max: Date | null }>(
        `select min(${quote(col.name)}) as min, max(${quote(col.name)}) as max from ${quote(table.name)}`,
      )
      ranges.push({
        column: `${table.name}.${col.name}（${col.datetime}）`,
        min: rows[0]?.min ?? null,
        max: rows[0]?.max ?? null,
      })
    }
  }
  return ranges
}

export type MigrateOptions = {
  /** 1 回の INSERT に載せる行数の上限（パラメータ数の上限 65535 にも収める） */
  batchRows?: number
  /** 表ごとの進み具合を知らせる */
  onProgress?: (table: string, written: number) => void
}

/**
 * 移行元の全行を移行先へ入れ、件数を照合する。**確定はしない**（呼び出し側の役目）。
 * 呼ぶ前に `assertTargetPristine` を通しておく。
 */
export const migrateInto = async (
  client: pg.ClientBase,
  source: MigrationSource,
  options: MigrateOptions = {},
): Promise<MigrationReport> => {
  const sourceCounts: Record<string, number> = {}
  for (const table of MIGRATED_TABLES) {
    sourceCounts[table.name] = await source.count(queryFor(table))
  }
  const violations: Violation[] = []

  for (const table of MIGRATED_TABLES) {
    const batchRows = Math.max(
      1,
      Math.min(options.batchRows ?? 500, Math.floor(60000 / table.columns.length)),
    )
    let written = 0

    const flush = async (batch: { key: string; values: unknown[] }[]) => {
      if (batch.length === 0) return
      const err = await trySavepoint(client, () =>
        client.query(
          insertSql(table, batch.length),
          batch.flatMap((b) => b.values),
        ),
      )
      if (!err) {
        written += batch.length
        return
      }
      // 束のどこかが違反した。1 行ずつ入れ直して、違反した行をすべて拾う
      for (const row of batch) {
        const rowErr = await trySavepoint(client, () =>
          client.query(insertSql(table, 1), row.values),
        )
        if (rowErr) violations.push(asViolation(table, row.key, rowErr))
        else written++
      }
    }

    for await (const chunk of source.rows(queryFor(table))) {
      let pending: { key: string; values: unknown[] }[] = []
      for (const raw of chunk) {
        const key = rowKey(table.keys, raw)
        let values: unknown[]
        try {
          values = convertRow(table.columns, raw)
        } catch (err) {
          if (!(err instanceof ConversionError)) throw err
          violations.push(asViolation(table, key, err))
          continue
        }
        pending.push({ key, values })
        if (pending.length >= batchRows) {
          await flush(pending)
          pending = []
        }
      }
      await flush(pending)
      options.onProgress?.(table.name, written)
    }
  }

  const targetCounts: Record<string, number> = {}
  for (const { name } of MIGRATED_TABLES) targetCounts[name] = await countOf(client, name)

  return {
    sourceCounts,
    targetCounts,
    violations,
    mismatches: compareCounts(sourceCounts, targetCounts),
    timeAnomalies: await findTimeAnomalies(client),
    datetimeRanges: await datetimeRangesOf(client),
  }
}

/** 確定してよいか（違反が 0 件・件数が全表で一致・日時の整合が取れている） */
export const canCommit = (report: MigrationReport): boolean =>
  report.violations.length === 0 &&
  report.mismatches.length === 0 &&
  report.timeAnomalies.length === 0

/** 結果を人が読む形にする（エントリの出力。違反は全件出す） */
export const formatReport = (report: MigrationReport): string => {
  const lines: string[] = []
  lines.push('表ごとの件数（移行元 → 移行先）:')
  for (const [table, s] of Object.entries(report.sourceCounts)) {
    const t = report.targetCounts[table]
    lines.push(
      `  ${s === t ? ' ' : '✗'} ${table.padEnd(20)} ${String(s).padStart(8)} → ${String(t).padStart(8)}`,
    )
  }
  lines.push('日時の列の範囲（UTC。認証の表は 9 時間足した後。prd/09 §6.3）:')
  for (const r of report.datetimeRanges) {
    lines.push(
      `    ${r.column.padEnd(52)} ${r.min?.toISOString() ?? '-'} … ${r.max?.toISOString() ?? '-'}`,
    )
  }
  if (report.violations.length === 0) {
    lines.push('制約違反: なし')
  } else {
    // 制約ごとの件数を先に（親の行が落ちると子の FK 違反が連なるので、まず何が根かを見る）
    const byConstraint = new Map<string, number>()
    for (const v of report.violations) {
      const k = `${v.table} / ${v.constraint}`
      byConstraint.set(k, (byConstraint.get(k) ?? 0) + 1)
    }
    lines.push(`制約違反: ${report.violations.length} 行`)
    for (const [k, n] of byConstraint) lines.push(`    ${k}: ${n} 行`)
    lines.push('違反した行（全件）:')
    for (const v of report.violations) {
      lines.push(
        `    ${v.table} [${v.key}] ${v.constraint}${v.code ? ` (${v.code})` : ''}: ${v.message}`,
      )
    }
  }
  if (report.mismatches.length > 0) {
    lines.push(
      `件数の不一致: ${report.mismatches.map((m) => `${m.table}（${m.source} → ${m.target}）`).join(', ')}`,
    )
  }
  for (const a of report.timeAnomalies) lines.push(`日時の整合: ✗ ${a.check}: ${a.count} 行`)
  return lines.join('\n')
}
