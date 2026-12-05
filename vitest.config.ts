import { configDefaults, defineConfig } from 'vitest/config'

// ルートの `pnpm test`（DB を使わない単体テスト）。
// 実 Postgres に当てるテスト（`*.db.test.ts`）は `pnpm test:db`（packages/server/vitest.db.config.ts）で別に流す（prd/09 §8.2）。
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, '**/*.db.test.ts'],
  },
})
