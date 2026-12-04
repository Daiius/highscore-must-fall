import { defineConfig } from 'vitest/config'

// 実 Postgres に当てるテスト（`pnpm test:db`。prd/09-postgres.md §8.2）。
// 開発 DB を汚さないため、専用の DATABASE（`<PG_DATABASE>_test`）を globalSetup が作り直し、
// 本番と同じ provision・migrator で用意する。テスト本体は server ロール（DML のみ）で動く。
const testDatabase = `${process.env.PG_DATABASE ?? 'highscore_must_fall'}_test`

export default defineConfig({
  test: {
    // database の db シングルトン（import 時に PG_DATABASE を読む）をテスト DB に向ける。
    env: { PG_DATABASE: testDatabase },
    globalSetup: ['./test/global-setup.ts'],
    include: ['src/**/*.db.test.ts'],
    // 単一の DB を共有するので、ファイル間・テスト間を並行にしない（並行性のテストは中で 2 接続を張る）。
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 30_000,
  },
})
