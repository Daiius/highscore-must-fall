// データ移行（prd/09-postgres.md §6）の Postgres 側を、実 Postgres に当てて確かめる（`pnpm test:db`）。
// MySQL は使わない。移行元は行を直接与える（`MigrationSource` を満たす小さな偽物）。
//
// 各テストは管理ロールの 1 本の接続でトランザクションを張り、最後に ROLLBACK する（ほかのテストに残さない）。
// 移行のエントリと同じく、移行先が空であることを前提にするので、最初に全表を消す（これも ROLLBACK で戻る）。

import { connectionConfig } from 'database/connection'
import {
  assertTargetPristine,
  canCommit,
  type MigrationSource,
  migrateInto,
  TargetNotReadyError,
} from 'database/mysql-migration'
import pg from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const ALL_TABLES = [
  'analysis_job',
  'run_image',
  'reward_entry',
  'upgrade_entry',
  'run_payload',
  'catalog_alias',
  'upgrade_catalog',
  'reward_catalog',
  'run',
  'session',
  'account',
  'verification',
  'users',
]

let client: pg.Client

beforeEach(async () => {
  client = new pg.Client(connectionConfig('admin'))
  await client.connect()
  await client.query('begin')
  await client.query(`truncate ${ALL_TABLES.map((t) => `"${t}"`).join(', ')}`)
})

afterEach(async () => {
  await client.query('rollback')
  await client.end()
})

type Rows = Record<string, Record<string, unknown>[]>

/** MySQL の表名ごとの行から移行元を作る。挙げていない列は null で埋める（MySQL の SELECT は全列を返すので） */
const fakeSource = (rows: Rows): MigrationSource => ({
  async count(query) {
    return rows[query.table]?.length ?? 0
  },
  async *rows(query) {
    const list = rows[query.table] ?? []
    if (list.length === 0) return
    yield list.map((r) => Object.fromEntries(query.columns.map((c) => [c, r[c] ?? null])))
  },
})

const USER_ID = 'u-1'
const RUN_ID = 'r-1'

/** 正しい一式（認証の表は 9 時間早い値で入っている。prd/09 §6.3） */
const validRows = (): Rows => ({
  user: [
    {
      id: USER_ID,
      name: 'owner',
      email: 'owner@example.invalid',
      email_verified: 1,
      role: 'admin',
      created_at: '2026-07-01 00:00:00.000',
      updated_at: '2026-07-01 00:00:00.000',
    },
  ],
  account: [
    {
      id: 'a-1',
      account_id: 'g-1',
      provider_id: 'google',
      user_id: USER_ID,
      access_token_expires_at: '2026-07-01 01:00:00.000',
      created_at: '2026-07-01 00:00:00.000',
      updated_at: '2026-07-01 00:00:00.000',
    },
  ],
  run: [
    {
      id: RUN_ID,
      owner_id: USER_ID,
      game: 'UTOPIA MUST FALL',
      played_at: '2026-07-01 12:00:00',
      status: 'confirmed',
      source: 'paste',
      schema_version: '1',
      final_score: 100,
      reroll_count: 0,
      created_at: '2026-07-01 12:00:00',
      updated_at: '2026-07-01 12:00:00',
    },
  ],
  upgrade_catalog: [
    {
      id: 'c-1',
      canonical_key: 'ARC FLAIL',
      display_name: 'ARC FLAIL',
      kind: 'contract',
      verified: 1,
      first_seen_run_id: RUN_ID,
      created_at: '2026-07-01 12:00:00',
    },
  ],
  run_payload: [{ run_id: RUN_ID, owner_id: USER_ID, raw_payload: '{"game":"UTOPIA MUST FALL"}' }],
  upgrade_entry: [
    {
      id: 'e-1',
      owner_id: USER_ID,
      run_id: RUN_ID,
      week_index: 1,
      order_in_week: 1,
      entry_type: 'upgrade',
      upgrade_catalog_id: 'c-1',
      upgrade_order: 1,
    },
  ],
})

describe('移行先の確認（prd/09 §6.1）', () => {
  it('0000 だけ適用済みで空なら通り、行があれば止める', async () => {
    await assertTargetPristine(client)
    await client.query(`insert into users (id, name, email) values ('x', 'x', 'x@example.invalid')`)
    await expect(assertTargetPristine(client)).rejects.toThrow(TargetNotReadyError)
  })
})

describe('書き込み（prd/09 §6.3・§6.4）', () => {
  it('全件が入り、件数が合い、日時は列ごとの読み方で入る', async () => {
    const report = await migrateInto(client, fakeSource(validRows()))
    expect(report.violations).toEqual([])
    expect(report.mismatches).toEqual([])
    expect(report.timeAnomalies).toEqual([])
    expect(canCommit(report)).toBe(true)

    const { rows: u } = await client.query(
      'select created_at, email_verified from users where id = $1',
      [USER_ID],
    )
    // 認証の表は 9 時間足す
    expect(u[0].created_at.toISOString()).toBe('2026-07-01T09:00:00.000Z')
    expect(u[0].email_verified).toBe(true)
    const { rows: a } = await client.query('select access_token_expires_at from account')
    expect(a[0].access_token_expires_at.toISOString()).toBe('2026-07-01T10:00:00.000Z')
    // ほかは読んだまま
    const { rows: r } = await client.query('select played_at, created_at from run')
    expect(r[0].played_at.toISOString()).toBe('2026-07-01T12:00:00.000Z')
    expect(r[0].created_at.toISOString()).toBe('2026-07-01T12:00:00.000Z')
    // jsonb はオブジェクトとして入る（CHECK の jsonb_typeof = 'object' も通っている）
    const { rows: p } = await client.query('select raw_payload from run_payload')
    expect(p[0].raw_payload).toEqual({ game: 'UTOPIA MUST FALL' })
  })

  it('違反は途中で止まらず全部並べ、確定させない', async () => {
    const rows = validRows()
    rows.run?.push({
      ...rows.run[0],
      id: 'r-bad',
      final_score: -1, // run_metrics_nonneg_check
    })
    rows.upgrade_entry?.push(
      { ...rows.upgrade_entry[0], id: 'e-orphan', run_id: 'r-missing' }, // FK
      { ...rows.upgrade_entry[0], id: 'e-week0', week_index: 0 }, // upgrade_entry_positions_check
    )
    rows.reward_catalog = [{ id: 'rc-1', canonical_key: 'X', display_name: 'X', verified: 2 }] // 変換できない

    const report = await migrateInto(client, fakeSource(rows), { batchRows: 2 })
    expect(report.violations.map((v) => [v.table, v.key, v.constraint, v.code])).toEqual([
      ['run', 'id=r-bad', 'run_metrics_nonneg_check', '23514'],
      ['reward_catalog', 'id=rc-1', 'conversion', undefined],
      ['upgrade_entry', 'id=e-orphan', 'upgrade_entry_run_owner_fkey', '23503'],
      ['upgrade_entry', 'id=e-week0', 'upgrade_entry_positions_check', '23514'],
    ])
    // 違反の無い行は入っている（束が失敗しても 1 行ずつ入れ直す）
    expect(report.targetCounts.upgrade_entry).toBe(1)
    expect(canCommit(report)).toBe(false)
  })

  it('秘密を持つ表の違反には detail（値そのもの）を出さない', async () => {
    const rows = validRows()
    rows.user?.push({ ...rows.user[0], id: 'u-dup' }) // email の UNIQUE
    rows.run?.push({ ...rows.run[0], id: 'r-dup', owner_id: 'u-dup' }) // 親が落ちた FK（detail を出してよい表）

    const report = await migrateInto(client, fakeSource(rows))
    const users = report.violations.find((v) => v.table === 'users')
    expect(users?.code).toBe('23505')
    expect(users?.message).not.toContain('owner@example.invalid')
    const run = report.violations.find((v) => v.table === 'run')
    expect(run?.message).toContain('u-dup') // detail（Key (owner_id)=(u-dup)）が付く
  })

  it('run が持ち主のユーザーより前に作られていれば、日時の読み方の誤りを疑って確定させない', async () => {
    const rows = validRows()
    // users.created_at は 9 時間足して 2026-07-01T09:00Z。run をそれより前に置く
    if (rows.run?.[0]) rows.run[0].created_at = '2026-07-01 08:00:00'
    const report = await migrateInto(client, fakeSource(rows))
    expect(report.violations).toEqual([])
    expect(report.timeAnomalies).toHaveLength(1)
    expect(canCommit(report)).toBe(false)
  })
})
