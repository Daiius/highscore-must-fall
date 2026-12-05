import { defineConfig } from 'drizzle-kit'

// マイグレーション生成の設定（Postgres。prd/09-postgres.md）。schema は ./src/schema.ts、成果物は ./drizzle。
// 生成（`pnpm --filter database generate`）はオフラインで動く。適用は drizzle-kit ではなく migrate.ts（管理ロール）。
// 🔴 drizzle-kit はトリガーを生成しない。`updated_at` のトリガーは migration.sql に手で書く（prd/09 §3.4）。

// .env.database があれば読む（compose/CI では env 注入のため任意）。
try {
  process.loadEnvFile('.env.database')
} catch {
  // env は既に注入済みの想定。
}

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './drizzle',
  // studio など DB に繋ぐ CLI は管理ロールで繋ぐ。
  dbCredentials: {
    host: process.env.PG_HOST ?? '127.0.0.1',
    port: process.env.PG_PORT ? Number(process.env.PG_PORT) : 5432,
    user: process.env.PG_ADMIN_USER,
    password: process.env.PG_ADMIN_PASSWORD,
    database: process.env.PG_DATABASE ?? '',
    ssl: false,
  },
})
