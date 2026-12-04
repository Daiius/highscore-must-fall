import { getTableName, is, Table } from 'drizzle-orm'
import { pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'
import {
  ConversionError,
  compareCounts,
  convertRow,
  convertValue,
  isUtcSessionZone,
  kindOfSqlType,
  readDatetime,
} from '../mysql-migration/convert'
import { MIGRATED_TABLES, plan, SKIPPED_TABLES } from '../mysql-migration/plan'
import * as schema from '../schema'

describe('日時の読み方（prd/09 §6.3）', () => {
  it('utc は読んだまま、utc-plus-9h は 9 時間足す', () => {
    expect(readDatetime('2026-01-02 03:04:05.678', 'utc').toISOString()).toBe(
      '2026-01-02T03:04:05.678Z',
    )
    // 認証の表: アプリが 2026-01-02T12:04:05Z を書くと、JST のセッションが 03:04:05Z として持っている
    expect(readDatetime('2026-01-02 03:04:05', 'utc-plus-9h').toISOString()).toBe(
      '2026-01-02T12:04:05.000Z',
    )
  })

  it('存在しない日時・ゼロ日付・ミリ秒より細かい値を弾く', () => {
    expect(() => readDatetime('0000-00-00 00:00:00', 'utc')).toThrow(ConversionError)
    expect(() => readDatetime('2026-02-30 00:00:00', 'utc')).toThrow(ConversionError)
    expect(() => readDatetime('2026-01-01 00:00:00.123456', 'utc')).toThrow(/ミリ秒/)
    // 0 埋めの細かい桁は運べる
    expect(readDatetime('2026-01-01 00:00:00.123000', 'utc').getUTCMilliseconds()).toBe(123)
  })

  it('Date で来た日時は受けない（mysql2 の日時変換を通っている）', () => {
    expect(() => convertValue({ kind: 'timestamptz', datetime: 'utc' }, new Date())).toThrow(
      /dateStrings/,
    )
  })
})

describe('値の変換', () => {
  it('boolean は 0 / 1、integer は 32 bit、jsonb は文字列のまま渡す', () => {
    expect(convertValue({ kind: 'boolean' }, 1)).toBe(true)
    expect(convertValue({ kind: 'boolean' }, 0)).toBe(false)
    expect(() => convertValue({ kind: 'boolean' }, 2)).toThrow(ConversionError)
    expect(convertValue({ kind: 'integer' }, 2_147_483_647)).toBe(2_147_483_647)
    expect(() => convertValue({ kind: 'integer' }, 2_147_483_648)).toThrow(ConversionError)
    expect(convertValue({ kind: 'jsonb' }, '{"a":1}')).toBe('{"a":1}')
    expect(() => convertValue({ kind: 'jsonb' }, '{')).toThrow(ConversionError)
    expect(() => convertValue({ kind: 'jsonb' }, { a: 1 })).toThrow(/jsonStrings/)
    expect(convertValue({ kind: 'text' }, null)).toBeNull()
  })

  it('どの列で失敗したかを付けて投げる', () => {
    expect(() => convertRow([{ name: 'verified', kind: 'boolean' }], { verified: 'yes' })).toThrow(
      /^verified: /,
    )
    expect(() => convertRow([{ name: 'x', kind: 'text' }], {})).toThrow(/列 x/)
  })

  it('知らない列の型は素通しにしない', () => {
    expect(kindOfSqlType('timestamp (3) with time zone')).toBe('timestamptz')
    expect(() => kindOfSqlType('bigint')).toThrow(/知らない列の型/)
  })

  it('件数の照合と、セッションの時刻帯の判定', () => {
    expect(compareCounts({ a: 1, b: 2 }, { a: 1, b: 3 })).toEqual([
      { table: 'b', source: 2, target: 3 },
    ])
    expect(isUtcSessionZone('+00:00')).toBe(true)
    expect(isUtcSessionZone('SYSTEM')).toBe(false)
  })
})

describe('移行の計画（prd/09 §6.2・§6.3）', () => {
  it('日時の列の読み方の宣言が漏れていれば投げる', () => {
    const t = pgTable('t', {
      id: text('id').primaryKey(),
      at: timestamp('at', { withTimezone: true, precision: 3 }),
    })
    expect(() => plan(t, 't', ['id'])).toThrow(/at の読み方/)
    expect(() => plan(t, 't', ['id'], { datetime: { id: 'utc' } })).toThrow(/日時の列ではない/)
    expect(plan(t, 't', ['id'], { datetime: { at: 'utc' } }).columns[1]?.datetime).toBe('utc')
  })

  it('schema の全表が「移す」か「移さない」のどちらかに入っている（表を足したときの漏れの検出）', () => {
    const planned = new Set([...MIGRATED_TABLES.map((t) => t.name), ...SKIPPED_TABLES])
    const all = Object.values(schema)
      .filter((v) => is(v, Table))
      .map((t) => getTableName(t))
    expect(all.length).toBeGreaterThan(10)
    for (const name of all) expect(planned, name).toContain(name)
  })

  it('認証の表の日時はすべて 9 時間足す。ほかは読んだまま', () => {
    for (const table of MIGRATED_TABLES) {
      const auth = table.name === 'users' || table.name === 'account'
      for (const c of table.columns.filter((c) => c.kind === 'timestamptz')) {
        expect(c.datetime, `${table.name}.${c.name}`).toBe(auth ? 'utc-plus-9h' : 'utc')
      }
    }
  })
})
