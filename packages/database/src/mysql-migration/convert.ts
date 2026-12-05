// MySQL の行を Postgres へ渡す値に変換する（prd/09-postgres.md §6.3）。**純粋な関数だけを置く**（DB に触らない）。
//
// 入力は MySQL の読み取り（`mysql-source.ts`）が返す形:
// - 日時（`TIMESTAMP` / `DATETIME`）は **文字列のまま**（`dateStrings`）。セッションは UTC に固定してある
// - `json` は **文字列のまま**（`jsonStrings`）。`boolean`（`tinyint(1)`）は 0 / 1、整数は number
//
// ⚠ 後片付けの PR（prd/09 §9 の 5）で、このディレクトリごと消す。

export type ColumnKind = 'timestamptz' | 'boolean' | 'integer' | 'text' | 'jsonb'

/**
 * 日時の列が MySQL に**どう入ったか**（prd/09 §6.3）。UTC のセッションで読んだ文字列の解釈が列ごとに違う。
 *
 * - `utc` … `DATETIME` にアプリが UTC の壁時計で書いた値と、`TIMESTAMP` に DB の既定値で入った値。読んだまま UTC
 * - `utc-plus-9h` … `TIMESTAMP` にアプリが書いた値（認証の表）。mysql2（`timezone: 'Z'`）が送った UTC の壁時計を、
 *   JST のセッションが JST の時刻と解釈して持っているので、**9 時間早い**。読んだ値に 9 時間足す
 */
export type DatetimeSource = 'utc' | 'utc-plus-9h'

const JST_OFFSET_MS = 9 * 60 * 60 * 1000

/** Postgres の列の SQL 型（drizzle の `getSQLType()`）から変換の種類を決める */
export const kindOfSqlType = (sqlType: string): ColumnKind => {
  if (/^timestamp( ?\(\d\))? with time zone$/.test(sqlType)) return 'timestamptz'
  if (sqlType === 'boolean') return 'boolean'
  if (sqlType === 'integer') return 'integer'
  if (sqlType === 'jsonb') return 'jsonb'
  if (sqlType === 'text' || /^varchar\(\d+\)$/.test(sqlType)) return 'text'
  // 知らない型を黙って素通しにしない（schema に型を足したら、ここで変換を決める）
  throw new Error(`データ移行が知らない列の型です: ${sqlType}`)
}

/** 変換できない値。違反の一覧に `conversion` として載る */
export class ConversionError extends Error {}

const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/

/**
 * MySQL の日時の文字列（`YYYY-MM-DD HH:MM:SS[.ffffff]`）を **UTC の壁時計として** `Date` にする。
 *
 * 🔴 **UTC と読んでよいのは、読み取りの接続のセッションを UTC に固定してあるときだけ**（prd/09 §6.3）。
 * `TIMESTAMP` はセッションの時刻帯で文字列になる。
 */
export const mysqlUtcToDate = (value: string): Date => {
  const m = DATETIME_RE.exec(value)
  if (!m) throw new ConversionError(`日時の形が違う: ${JSON.stringify(value)}`)
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ]
  const frac = m[7] ?? ''
  // Date はミリ秒までしか持てない。それより細かい値があれば黙って切り捨てずに止める
  if (/[1-9]/.test(frac.slice(3))) {
    throw new ConversionError(`ミリ秒より細かい日時は運べない: ${value}`)
  }
  const ms = Number(frac.padEnd(3, '0').slice(0, 3))
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s, ms))
  // ゼロ日付（0000-00-00）や 2 月 30 日のような値は Date.UTC が繰り上げてしまうので、往復で弾く
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== mo - 1 ||
    date.getUTCDate() !== d ||
    date.getUTCHours() !== h ||
    date.getUTCMinutes() !== mi ||
    date.getUTCSeconds() !== s
  ) {
    throw new ConversionError(`存在しない日時: ${value}`)
  }
  return date
}

/** 日時の列を、どう入ったか（`DatetimeSource`）に従って読む */
export const readDatetime = (value: string, source: DatetimeSource): Date => {
  const date = mysqlUtcToDate(value)
  return source === 'utc-plus-9h' ? new Date(date.getTime() + JST_OFFSET_MS) : date
}

const typeName = (value: unknown): string => {
  if (value === null) return 'null'
  if (value instanceof Date) return 'Date'
  if (Buffer.isBuffer(value)) return 'Buffer'
  return typeof value
}

export type ColumnSpec = {
  name: string
  kind: ColumnKind
  /** `kind` が `timestamptz` の列だけが持つ（plan.ts が宣言の漏れを止める） */
  datetime?: DatetimeSource
}

/**
 * 1 つの値を変換する。`null` はどの種類でも `null`（NOT NULL の検査は Postgres に任せる）。
 * 返す値は node-postgres にそのまま渡せる形（`Date` / string / number / boolean）。
 */
export const convertValue = (column: Omit<ColumnSpec, 'name'>, value: unknown): unknown => {
  if (value === null || value === undefined) return null
  switch (column.kind) {
    case 'timestamptz':
      // 🔴 Date で来たら、どこかで mysql2 の日時変換（接続の時刻帯で解釈する）を通っている。受けない
      if (typeof value !== 'string') {
        throw new ConversionError(
          `日時は文字列で受ける（dateStrings）はずが ${typeName(value)} だった`,
        )
      }
      if (!column.datetime) throw new Error('日時の列に読み方（DatetimeSource）が無い')
      return readDatetime(value, column.datetime)
    case 'boolean':
      if (value === 0 || value === 1) return value === 1
      if (typeof value === 'boolean') return value
      throw new ConversionError(`真偽値（0 / 1）ではない: ${String(value)}`)
    case 'integer': {
      const n =
        typeof value === 'number'
          ? value
          : typeof value === 'string' || typeof value === 'bigint'
            ? Number(value)
            : Number.NaN
      // Postgres の integer は 32 bit。MySQL の INT と同じ範囲だが、外れていれば行ごとに理由を出す
      if (!Number.isSafeInteger(n) || n < -2_147_483_648 || n > 2_147_483_647) {
        throw new ConversionError(`32 bit 整数の範囲にない: ${String(value)}`)
      }
      return n
    }
    case 'text':
      if (typeof value === 'string') return value
      throw new ConversionError(`文字列ではない: ${typeName(value)}`)
    case 'jsonb': {
      // 文字列のまま受けて（jsonStrings）、そのまま渡す（Postgres が jsonb として解釈する）。
      // ここでは JSON として読めることだけを確かめ、壊れた値を行ごとの違反として出す
      if (typeof value !== 'string') {
        throw new ConversionError(
          `JSON は文字列で受ける（jsonStrings）はずが ${typeName(value)} だった`,
        )
      }
      try {
        JSON.parse(value)
      } catch {
        throw new ConversionError('JSON として読めない')
      }
      return value
    }
  }
}

/** 行を列の順の値の配列にする。どの列で失敗したかを付けて投げ直す */
export const convertRow = (
  columns: readonly ColumnSpec[],
  row: Record<string, unknown>,
): unknown[] =>
  columns.map(({ name, ...column }) => {
    if (!(name in row)) throw new ConversionError(`列 ${name} が読み取り結果に無い`)
    try {
      return convertValue(column, row[name])
    } catch (err) {
      if (err instanceof ConversionError) throw new ConversionError(`${name}: ${err.message}`)
      throw err
    }
  })

/** 違反の一覧で行を示す文字列（例 `id=abc`） */
export const rowKey = (keys: readonly string[], row: Record<string, unknown>): string =>
  keys.map((k) => `${k}=${String(row[k])}`).join(',')

export type CountMismatch = {
  table: string
  source: number
  target: number
}

/** 表ごとの件数を照合する。移行元にある表の件数が移行先と合わなければ並べて返す */
export const compareCounts = (
  source: Readonly<Record<string, number>>,
  target: Readonly<Record<string, number>>,
): CountMismatch[] => {
  const mismatches: CountMismatch[] = []
  for (const [table, s] of Object.entries(source)) {
    const t = target[table]
    if (t !== s) mismatches.push({ table, source: s, target: t ?? Number.NaN })
  }
  return mismatches
}

/**
 * `SELECT @@session.time_zone` の値が UTC か。
 * `SET time_zone = '+00:00'` の後に読み返すと `+00:00` が返る。名前付きの UTC も受ける。
 */
export const isUtcSessionZone = (zone: unknown): boolean =>
  typeof zone === 'string' && ['+00:00', '-00:00', 'UTC', 'Etc/UTC'].includes(zone)
