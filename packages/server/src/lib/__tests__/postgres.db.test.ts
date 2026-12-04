// 実 Postgres に当てるテスト（`pnpm test:db`。prd/09-postgres.md §8.2）。
// MySQL から移したときに振る舞いが変わりうる所を、DB の上で確かめる:
//   - 意味の制約・enum の CHECK（§3.1・§4.2）/ updated_at のトリガー（§3.4）/ 集計の戻り値（§3.6）
//   - READ COMMITTED と gap lock の無さの下での並行の書き込み（§5.1）
//
// ⚠ 並行のテストは、ロックや ON CONFLICT が無くても偶然に通ることがある。1 回だけでなく ROUNDS 回重ねる
// （girls-side では 1 周だけだとロックが無くても通った）。

import { randomUUID } from 'node:crypto'
import {
  analysisJob,
  catalogAlias,
  db,
  pgErrorCode,
  rewardCatalog,
  run,
  upgradeCatalog,
  upgradeEntry,
  user,
  verification,
} from 'database'
import { and, eq, sql } from 'drizzle-orm'
import { type RunRecord, RunRecordSchema } from 'shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { claimNextJob, failJob } from '../analysis-jobs'
import { getAnalysisSummary } from '../analysis-queries'
import { mergeCatalogEntry } from '../catalog-admin'
import { deleteRun } from '../run-queries'
import { saveRun, updateRunStatus } from '../runs'

const ROUNDS = 10

async function resetDb() {
  // 子の表は users → run の cascade で消える。カタログは entry から restrict されるので run の後に消す。
  await db.delete(user)
  await db.delete(verification)
  await db.delete(catalogAlias)
  await db.delete(upgradeCatalog)
  await db.delete(rewardCatalog)
}

async function makeUser(): Promise<string> {
  const id = randomUUID()
  await db.insert(user).values({ id, name: 'test', email: `${id}@example.invalid` })
  return id
}

/**
 * 小さな run の正規形（seed の名前 2 つ・リロール 1 つ・reward 1 行）。
 * `extraUpgradeName` を渡すと、2 週目の 2 番目（`upgrade_order` = 3）にその名前を足す。
 */
function recordWith(extraUpgradeName?: string): RunRecord {
  return RunRecordSchema.parse({
    game: 'UTOPIA MUST FALL',
    result: {
      days_survived: 10,
      final_score: 143161,
      aliens_defeated: 1336,
      nukes_launched: 3,
      apocalypse_bonus: 250,
    },
    upgrade_history: [
      { entry_type: 'upgrade', week_index: 1, order_in_week: 1, name: 'NUCLEAR WEAPONS LAB' },
      { entry_type: 'reroll', week_index: 1, order_in_week: 2, flavor_text: 'WELCOMING CEREMONY' },
      { entry_type: 'upgrade', week_index: 2, order_in_week: 1, name: 'ARC FLAIL' },
      ...(extraUpgradeName
        ? [{ entry_type: 'upgrade', week_index: 2, order_in_week: 2, name: extraUpgradeName }]
        : []),
    ],
    reward_ledger: [{ name: 'BOHEMIAN', count: 1, points: 250 }],
  })
}

/** `recordWith` が足した名前の行の位置。 */
const EXTRA_POSITION = { weekIndex: 2, orderInWeek: 2 } as const

/** Promise を実行し、失敗したら SQLSTATE を返す（成功なら undefined）。 */
async function sqlstateOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p
    return undefined
  } catch (error) {
    return pgErrorCode(error) ?? 'no-sqlstate'
  }
}

beforeEach(resetDb)

describe('制約（prd/09 §3.1・§4.2）', () => {
  it('enum の列に一覧に無い値を入れると CHECK で弾く（23514）', async () => {
    const ownerId = await makeUser()
    const base = {
      id: randomUUID(),
      ownerId,
      playedAt: new Date(),
      source: 'paste' as const,
      schemaVersion: '1',
    }
    // TS の型をすり抜けた値（生 SQL・将来の取りこぼし）を DB が止めること。
    expect(await sqlstateOf(db.insert(run).values({ ...base, status: 'bogus' as 'draft' }))).toBe(
      '23514',
    )
    expect(
      await sqlstateOf(
        db
          .update(user)
          .set({ role: 'root' as 'admin' })
          .where(eq(user.id, ownerId)),
      ),
    ).toBe('23514')
  })

  it('意味の制約: 負のスコア・空の正規名を弾く（23514）', async () => {
    const ownerId = await makeUser()
    expect(
      await sqlstateOf(
        db.insert(run).values({
          id: randomUUID(),
          ownerId,
          playedAt: new Date(),
          source: 'paste',
          schemaVersion: '1',
          finalScore: -1,
        }),
      ),
    ).toBe('23514')
    expect(
      await sqlstateOf(
        db.insert(upgradeCatalog).values({ id: randomUUID(), canonicalKey: '', displayName: '' }),
      ),
    ).toBe('23514')
  })

  it('全テーブルの enum 列に CHECK が張られている（掛け忘れの検出）', async () => {
    const rows = await db.execute<{ conname: string }>(
      sql`select conname from pg_constraint where contype = 'c' and connamespace = 'public'::regnamespace`,
    )
    const names = new Set(rows.rows.map((r) => r.conname))
    for (const name of [
      'users_role_check',
      'run_status_check',
      'run_source_check',
      'upgrade_entry_entry_type_check',
      'upgrade_catalog_kind_check',
      'catalog_alias_catalog_kind_check',
      'run_image_section_check',
      'analysis_job_status_check',
    ]) {
      expect(names, name).toContain(name)
    }
  })
})

describe('updated_at のトリガー（prd/09 §3.4）', () => {
  it('値が変わったときだけ進み、明示的に書いた値は尊重する', async () => {
    const ownerId = await makeUser()
    const { runId } = await saveRun({
      record: recordWith(),
      ownerId,
      status: 'draft',
      source: 'paste',
    })
    const old = new Date('2000-01-01T00:00:00Z')
    // 明示的に書いた値は尊重する（トリガーが上書きしない）。
    await db.update(run).set({ updatedAt: old }).where(eq(run.id, runId))
    const read = async () =>
      (await db.select({ u: run.updatedAt }).from(run).where(eq(run.id, runId)))[0]?.u
    expect((await read())?.toISOString()).toBe(old.toISOString())

    // 値の変わらない UPDATE では進まない（MySQL の ON UPDATE CURRENT_TIMESTAMP と同じ）。
    await db.update(run).set({ status: 'draft' }).where(eq(run.id, runId))
    expect((await read())?.toISOString()).toBe(old.toISOString())

    // 値が変われば進む。
    await updateRunStatus(ownerId, runId, 'confirmed')
    expect((await read())?.getTime()).toBeGreaterThan(old.getTime())
  })
})

describe('戻り値（prd/09 §3.6・§5）', () => {
  it('集計（count / max / round(avg)）は number で返る', async () => {
    const ownerId = await makeUser()
    for (let i = 0; i < 3; i++) {
      await saveRun({ record: recordWith(), ownerId, status: 'confirmed', source: 'paste' })
    }
    const { stats } = await getAnalysisSummary(ownerId)
    expect(stats).toEqual({ count: 3, best: 143161, avg: 143161 })
    expect(typeof stats.avg).toBe('number')
  })

  it('played_at は Date で往復する（timestamptz）', async () => {
    const ownerId = await makeUser()
    const playedAt = new Date('2026-01-02T03:04:05.678Z')
    const { runId } = await saveRun({
      record: recordWith(),
      ownerId,
      status: 'draft',
      source: 'paste',
      playedAt,
    })
    const [row] = await db.select({ p: run.playedAt }).from(run).where(eq(run.id, runId))
    expect(row?.p.toISOString()).toBe(playedAt.toISOString())
  })

  it('削除の件数（rowCount）: 2 回目の削除は false', async () => {
    const ownerId = await makeUser()
    const { runId } = await saveRun({
      record: recordWith(),
      ownerId,
      status: 'draft',
      source: 'paste',
    })
    expect(await deleteRun(ownerId, runId)).toBe(true)
    expect(await deleteRun(ownerId, runId)).toBe(false)
  })
})

describe('並行の書き込み（prd/09 §5.1）', () => {
  it('同じ未知の名前を含む run を同時に保存しても、全部成功してカタログは 1 行', async () => {
    const ownerId = await makeUser()
    for (let round = 0; round < ROUNDS; round++) {
      const name = `CONCURRENT NAME ${round}`
      const results = await Promise.allSettled(
        Array.from({ length: 4 }, () =>
          saveRun({ record: recordWith(name), ownerId, status: 'draft', source: 'paste' }),
        ),
      )
      expect(results.map((r) => r.status)).toEqual(Array(4).fill('fulfilled'))
      const rows = await db
        .select({ id: upgradeCatalog.id })
        .from(upgradeCatalog)
        .where(eq(upgradeCatalog.canonicalKey, name))
      expect(rows).toHaveLength(1)
    }
  })

  it('マージと、統合される名前を含む保存が同時に走っても、どちらも成功して統合先に寄る', async () => {
    const ownerId = await makeUser()
    for (let round = 0; round < ROUNDS; round++) {
      const misread = `MISREAD ${round}`
      // 誤読名を自動登録させ、統合先（seed にない別の正しい名前）も作っておく。
      await saveRun({ record: recordWith(misread), ownerId, status: 'draft', source: 'paste' })
      await saveRun({
        record: recordWith(`CORRECT ${round}`),
        ownerId,
        status: 'draft',
        source: 'paste',
      })
      const idOf = async (key: string) =>
        (
          await db
            .select({ id: upgradeCatalog.id })
            .from(upgradeCatalog)
            .where(eq(upgradeCatalog.canonicalKey, key))
        )[0]?.id
      const sourceId = await idOf(misread)
      const targetId = await idOf(`CORRECT ${round}`)
      if (!sourceId || !targetId) throw new Error('setup failed')

      const [merged, saved] = await Promise.all([
        mergeCatalogEntry('upgrade', sourceId, targetId),
        saveRun({ record: recordWith(misread), ownerId, status: 'draft', source: 'paste' }),
      ])
      expect(merged.ok).toBe(true)

      // 保存がマージより先でも後でも、誤読名の行は残らず、保存した run の行は統合先を指す。
      expect(await idOf(misread)).toBeUndefined()
      const entries = await db
        .select({ catalogId: upgradeEntry.upgradeCatalogId })
        .from(upgradeEntry)
        .where(
          and(
            eq(upgradeEntry.runId, saved.runId),
            eq(upgradeEntry.weekIndex, EXTRA_POSITION.weekIndex),
            eq(upgradeEntry.orderInWeek, EXTRA_POSITION.orderInWeek),
          ),
        )
      expect(entries).toEqual([{ catalogId: targetId }])
    }
  })

  it('queued のジョブ 1 件を同時に claim すると、取れるのは 1 つだけ', async () => {
    const ownerId = await makeUser()
    for (let round = 0; round < ROUNDS; round++) {
      const runId = randomUUID()
      await db.insert(run).values({
        id: runId,
        ownerId,
        playedAt: new Date(),
        source: 'screenshot_auto',
        schemaVersion: '1',
      })
      await db.insert(analysisJob).values({ runId, ownerId })

      const claims = await Promise.all(Array.from({ length: 4 }, () => claimNextJob()))
      const got = claims.filter((c) => c !== null)
      expect(got).toHaveLength(1)
      expect(got[0]?.runId).toBe(runId)

      // 後始末を兼ねて、fail の件数（rowCount）も確かめる。
      expect(await failJob(runId, 'test', got[0]?.attemptCount ?? 0)).toBe(true)
      expect(await failJob(runId, 'test', got[0]?.attemptCount ?? 0)).toBe(false)
    }
  })
})
