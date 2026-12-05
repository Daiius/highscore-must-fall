// 本番イメージ用のバンドル設定（migrate / seed）。
//
// マイグレーションと seed は **server と同じイメージに同梱する**。理由はポートを開けずに
// 済むことではなく、**適用する SQL / カタログとコードのバージョンが構造的に一致する**こと。
// 外部から流す方式は「手元にある SQL を、本番で動いているイメージへ流す」ことになり、
// 両者がずれても何も警告されない。同じイメージの中身ならずれが原理的に起きない。
//
// エントリは 4 つ。どれも packages/server/Dockerfile.prod が runtime へ COPY する:
//
//   provision.ts … DATABASE とロールの用意（superuser で流す。冪等。prd/09 §2.1）
//   migrate.ts   … マイグレーションの適用（drizzle-orm の migrator）
//   src/seed.ts  … 初期カタログの投入（冪等な upsert）
//   migrate-from-mysql.ts … MySQL からのデータ移行（一度きり。prd/09 §6。後片付けの PR で外す）
//
// server 側のバンドル（packages/server/esbuild.config.ts）とは別物で、同じ設定を共有しない。
// **どちらも `pnpm -r build`（ルートの build）で回る**ので、検証チェーンの変更は要らない。
//
// 出力の拡張子は `.js` のまま。runtime イメージ（distroless）は `{"type":"module"}` の
// package.json を持つため、ESM と認識される（build ステージで作って COPY する。
// packages/server/Dockerfile.prod）。

import { build } from 'esbuild'

await build({
  // ⚠ **エントリは名前付きで渡す。** 配列で渡すと出力先が入力の共通ベースからの相対になり、
  // migrate.ts と src/seed.ts が別階層にあるため dist/src/seed.js に落ちる。
  entryPoints: {
    provision: './provision.ts',
    migrate: './migrate.ts',
    seed: './src/seed.ts',
    'migrate-from-mysql': './migrate-from-mysql.ts',
  },
  outdir: './dist',
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  minify: true,
  sourcemap: false,
  // ESM 出力に require / __dirname / __filename を用意する。
  // バンドルに含まれる CJS 依存（pg 等）が実行時にこれらを参照するため必須。
  banner: {
    js: [
      "import { createRequire } from 'module'",
      "import { fileURLToPath } from 'url'",
      "import { dirname } from 'path'",
      'const require = createRequire(import.meta.url)',
      'const __filename = fileURLToPath(import.meta.url)',
      'const __dirname = dirname(__filename)',
    ].join('\n'),
  },
})

console.log(
  '[esbuild] dist/provision.js, dist/migrate.js, dist/seed.js, dist/migrate-from-mysql.js を生成しました',
)
