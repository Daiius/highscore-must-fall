# 09. Postgres への移行

本章は、DB を MySQL から **Postgres 18** へ移す設計を定める。
**状態**（2026-12-05）: ✅ **本番を Postgres に切り替えた**（移行本体 #60・データ移行エントリ #61。記録は §10.2）。
後片付け（§9 の 5）のうちリポジトリ側は 2026-12-06 に済ませた（データ移行エントリ・`mysql2`・dev の `db-mysql` を外した）。
本番の env の `DB_HOST` / `MYSQL_*` と MySQL の DB は所有者が片付ける（dump は残す）。§6 以降は移行の記録として残す。

所有者の別のプロジェクト 2 つ（seseraki・girls-side-analysis）で、同じ構成（drizzle-orm 1.0 RC・better-auth・node-postgres・Postgres 18）を
すでに移している。そこで確かめた事実と踏んだ罠を前提にする。ただし**このリポジトリの形に当てはまるかは、実 DB のテストで確かめ直す**（§8）。

---

## 1. 目的とスコープ

### 目的

- 所有者の Postgres に寄せ、**本番の DB の種類を減らす**（本番の Postgres はほかのプロジェクトがすでに使っている）
- **DB の側で整合を守る。** 型（`timestamptz`）と CHECK 制約で、アプリの書き忘れや不正な値を DB が弾く（§4）
- 日時の扱いの罠を消す。**このリポジトリの MySQL には、アプリが書いた `TIMESTAMP` が 9 時間早く保存されている**（§6.3）。
  アプリの往復では正しく見えるので害は出ていないが、DB の上で `now()` と比べると 9 時間ずれる
- 途中で失敗したマイグレーションが半分だけ当たる状態を無くす（MySQL の DDL は 1 文ごとに暗黙のコミット。Postgres は DDL もトランザクションに入る）

### 方針

- 🔒 **挙動を変えない差し替えに徹する。** 切り替え後に何か起きたら、原因を「DB の差し替え」に絞れるようにする。
  例外は §4.2 の意味の制約だけで、本番データが満たすことを dry-run で確かめてから入れる
- 🔒 **MySQL には一切書かない。** 切り替えに失敗したら、前のイメージに戻すだけで元どおり動く（§7.3）

### スコープ外

- **RLS**（`owner_id` による分離を DB の側でも強制する）。移行の後に別の PR で検討する（§11）。移行ではロールを 2 つに分けるところまで
- 本番の MySQL のインスタンスそのものの廃止（ほかのプロジェクトがまだ使っている）

## 2. 構成

| 項目 | 内容 |
|---|---|
| 版 | **Postgres 18**（dev・CI・本番とも同じ。公式イメージ） |
| 本番の配置 | **所有者の VPS ですでに動いている Postgres のインスタンスに同居する**（別の DATABASE・別のロール）。具体は公開リポジトリに書かない |
| ドライバ | **node-postgres（`pg`）** + `drizzle-orm/node-postgres` |
| ロール | **管理ロール**（DDL。`migrate.js`・`seed.js`・データ移行だけが使う）と **server ロール**（DML のみ。常駐の server）の 2 つ |
| locale | DATABASE を **`C.UTF-8`（builtin のロケールプロバイダ）**で作る（§3.5） |

- worker は HTTP の API を通すだけで DB に触らないので、**worker は変わらない**
- 画像（R2）は `run_image.storage_key` で指しているだけなので、**移さない・変わらない**

### 2.1 同居の作法（girls-side と同じ）

- **ロール名はインスタンス全体で共有される**ので、接頭辞を付けてほかのプロジェクトのロールと分ける（例: `hsf_admin` / `hsf_server`。具体は所有者が決める）
- 🔒 **`REVOKE CONNECT ON DATABASE … FROM PUBLIC`** を流し、自分のロールにだけ `CONNECT` を付ける（既定では全ロールがどの DATABASE にも接続できる）
- DATABASE とロールの作成には superuser が要る。**冪等な TS のエントリ `provision`**（`--check` で現状を表示するだけ）にし、
  **dev（`pnpm db:provision`）・テスト（`globalSetup`）・本番（イメージ同梱の `provision.js`）で同じコードを通す**
  - 既にあるものは作り直さない。パスワードは env の値に合わせ直す。DATABASE の locale が違えば警告だけ出す
  - 既にあるロールが superuser なら止まる（属性を付け直すと superuser を外してしまうため）
- server ロールには表を作る権限を渡さない。管理ロールが今後作る表への DML 権限は **default privileges** で先に宣言する
- **接続数**: インスタンスの `max_connections` をほかのプロジェクトと分け合う。server のプールの上限を小さく明示する（node-postgres の既定は 10）。
  **既定 5、`PG_POOL_MAX` で変えられる**

### 2.2 環境変数

🔒 **MySQL の頃の変数（`DB_HOST` / `MYSQL_*`）と名前が衝突しないようにする。** 切り替えの前に本番の env へ**両方を並べて置ける**ようにするため（§7）。
並べておけば、追従で新しいイメージが入っても、切り戻しで古いイメージに戻っても、どちらも自分の変数を読んで動く。

| 変数 | 用途 |
|---|---|
| `PG_HOST` / `PG_PORT` / `PG_DATABASE` | 接続先（port 既定 5432） |
| `PG_USER` / `PG_PASSWORD` | server ロール（常駐の server） |
| `PG_ADMIN_USER` / `PG_ADMIN_PASSWORD` | 管理ロール（`migrate.js`・`seed.js`・データ移行。**常駐の server の env には置かない**） |
| `PG_POOL_MAX` | server のプールの上限（既定 5） |
| `MYSQL_HOST` ほか | データ移行の読み取り元（§6。後片付けで外した） |

- libpq の標準の `PGHOST` などは使わない。node-postgres と psql が**暗黙に読む**ので、設定し忘れても別の値で繋がってしまう
- ⚠ 今の `packages/database/src/index.ts` は未設定の変数を `?? 'localhost'` などの既定値で黙って埋める。Postgres 版では**本番で必須の変数が無ければ起動で落とす**

## 3. 型と名前の対応

| MySQL（今） | Postgres | 補足 |
|---|---|---|
| `timestamp`（`fsp: 3` を含む） | **`timestamptz(3)`** | 接続の時刻帯に依存しない。`Date` で往復する。精度は JS の `Date` に合わせて**全列ミリ秒にそろえた**（MySQL では認証の表だけがミリ秒で、ほかは秒） |
| `datetime`（`run.played_at`・`analysis_job.leased_until`） | **`timestamptz(3)`** | 今は UTC の壁時計で入っている（`timezone: 'Z'`）。移行では UTC として読む（§6.3） |
| `json`（`run_payload.raw_payload`） | **`jsonb`** | MySQL の `JSON` もキーの順序を保たない（正規化して持つ）ので、`jsonb` で失うものは無い |
| `mysqlEnum` ×8 | **`text` + CHECK** | §3.1 |
| `varchar(n)` / `text` / `int` / `boolean` | 同じ型 | 長さも変えない（`varchar(191)` は MySQL の索引長の名残だが、差分を小さく保つ） |

- 列名はすでに snake_case なので、列名は変わらない
- 自動採番の列は無い（PK はすべて `varchar(36)` の UUID か better-auth の ID）。identity 列・`OVERRIDING SYSTEM VALUE`・採番の合わせ直しは要らない

### 3.1 enum は `text` + CHECK

- `pgEnum` は値の削除・並べ替えができず、追加にもトランザクションの制約がある。CHECK の差し替えならトランザクションで流せる
- ⚠ **Drizzle の `text({ enum })` は TS の型を付けるだけで、CHECK を作らない**（seseraki の試作で確認）。
  値の一覧を 2 か所に書かないよう、**一覧から列の型と CHECK を両方作る補助関数**を `schema.ts` に置く
- 対象: `user.role`・`run.status`・`run.source`・`upgrade_entry.entry_type`・`upgrade_catalog.kind`・`catalog_alias.catalog_kind`・`run_image.section`・`analysis_job.status`

### 3.2 表名 `user` → `users`

- `user` は Postgres の予約語なので **`users`** にする。better-auth には `user: { modelName: 'users' }` で伝える（seseraki・girls-side と同じ）
- **TS 側の名前（`user`）は変えない**。ほかの表名は変えない（`session`・`account`・`verification` は予約語でない）
- ⚠ **インデックス名・制約名はスキーマの中で一意**（MySQL は表ごと）。今の名前はすべて表名で始まっているので衝突しないことを、0000 の生成で確かめる

### 3.3 better-auth の ID

- seseraki では pg 方言の better-auth が `generateId: 'uuid'` の ID を JS 側で振らず、DB の既定値に任せた。girls-side（`generateId` 未設定）では JS 側で振っていた。
  このリポジトリは `generateId` を設定していない（girls-side と同じ）
- **ID 列に `default gen_random_uuid()::text` を付ける**（DB に任せる構成になったときの保険。使われなければ害は無い）
- 移行本体の PR で、dev の Google ログイン（dev に OAuth のクレデンシャルがあれば）で `users`・`account`・`session` の行が作られることを確かめる。通せなければ切り替えの確認（§7.2 の 8）で通す

### 3.4 `updated_at` の自動更新

- MySQL の DDL に `ON UPDATE CURRENT_TIMESTAMP` があるのは **`run.updated_at` と `analysis_job.updated_at` の 2 つ**（`onUpdateNow()`）。
  `analysis_job.updated_at` は画面に出している（`run-queries.ts`）
- 🔒 **この 2 つは DB のトリガーで更新する**（seseraki と同じ）。Drizzle の `$onUpdate` はアプリの時計で、Drizzle を通らない更新（psql での手当て）では抜ける
  - 振る舞いは MySQL に合わせる: **行の値が変わったときだけ**更新し、UPDATE が `updated_at` を明示的に書いたときはその値を尊重する
  - 🔴 **drizzle-kit はトリガーを生成しない。** マイグレーション SQL に手で書く。**`updated_at` を持つ表を足したらトリガーも足す**
- 認証の表の `updated_at`（`$onUpdate` だけ。DDL には無い）は今のまま（better-auth が自分で書く）

### 3.5 照合順序と locale

- 今の MySQL は `utf8mb4_0900_ai_ci`（大文字小文字・アクセントを区別しない）。Postgres は区別する
- **頼っているクエリは無い**: カタログ名・別名は保存の前に `shared` の正規化（ASCII に畳む・大文字化）を通っているので、等価判定は正規形どうしの完全一致で今と同じになる
- 影響を受けるのは **`display_name` の並べ替え**（`catalog-queries.ts`）だけ。DATABASE を `C.UTF-8` で作り、**コードポイント順**に固定する。
  記号や空白を含む名前の並びが今と変わりうるが、表示順だけの差で、OS の glibc の版で順序が変わる余地は消える

### 3.6 集計の戻り値

⚠ **node-postgres は `bigint` と `numeric` を文字列で返す。** drizzle の `count()` は数値に直すが、`sql` の断片の集計は直さない。

- `analysis-queries.ts` の `round(avg(final_score))` は `numeric` を返すので **`.mapWith(Number)` が要る**（`sql<number>` は型を付けるだけ）
- `max(final_score)` は `integer` のまま返るが、そろえて `.mapWith(Number)` を通す
- 取りこぼしは実 DB のテスト（§8.2）で捕まえる

### 3.7 `shared` の上限

`shared` の `StoredDatetimeSchema`（西暦 1000〜9999）・INT の上限・TEXT の 65535 バイトは、MySQL の型に合わせて決めた値。
Postgres の型はどれもこれより広いので、**値は変えない**（契約を変えない。§1 の方針）。コメントの「MySQL の」だけを直す。

## 4. 制約

### 4.1 移す制約

既存の PK・UNIQUE・FK（`(run_id, owner_id)` の複合 FK・`ON DELETE CASCADE` / `RESTRICT` / `SET NULL`）・NOT NULL・既定値・
CHECK（`upgrade_entry_type_target_chk`・`catalog_alias_kind_target_chk`）。

- `upgrade_entry (run_id, upgrade_order)` の UNIQUE は、reroll 行の NULL を重複として扱わないことに頼っている。Postgres の既定（`NULLS DISTINCT`）も同じ

### 4.2 足す制約（意味の制約）

🔒 **移行に含める。** データ移行の dry-run（§6.4）で**本番データが満たすことを確かめてから**確定する。
満たさない行があれば、制約を緩めるか、データを直すかをその場で決める。

入れた制約（コードとコメントが前提にしている不変条件。名前は `schema.ts` の CHECK の名前）:

| 表 | 制約 | 前提にしている箇所 |
|---|---|---|
| `run` | `days_survived` ほかのコア指標 `>= 0`（null 可）・`reroll_count >= 0` | スコア・日数・回数 |
| `run_payload` | `raw_payload` が JSON のオブジェクト（`jsonb_typeof = 'object'`） | 型 `RunRecord` |
| `upgrade_entry` | `week_index >= 1`・`order_in_week >= 1`・`upgrade_order >= 1`（null 可） | `shared` の `positiveInt`・通し番号は 1 から |
| `reward_entry` | `count >= 0`・`points >= 0` | `shared` の `nonNegativeInt` |
| `upgrade_catalog` / `reward_catalog` | `canonical_key <> ''`・`display_name <> ''` | 正規化の結果は空にならない |
| `catalog_alias` | `alias_key <> ''` | 同上 |
| `run_image` | `byte_size > 0`・`width` / `height > 0`（null 可） | アップロードの検証 |
| `analysis_job` | `attempt_count >= 0` | claim で 1 ずつ増える |

- null を許す列（`run` のコア指標・`upgrade_order`・`width` / `height`）は、CHECK が null を通す（SQL の三値論理）ので、条件をそのまま書いている
- ⚠ 確かめずに入れない候補: `analysis_job` の `status = 'running'` と `leased_until is not null` の対応（完了・失敗の各経路での戻し方を見てから）

## 5. コードの変更点（移行本体）

| 箇所 | 変更 |
|---|---|
| `database/src/schema.ts` | `pg-core` へ移植。表名（§3.2）・型（§3）・enum の補助関数（§3.1）・CHECK（§4.2）・ID の既定値（§3.3） |
| `database/src/index.ts` | node-postgres の `Pool`（上限を明示）。接続は `PG_*`（§2.2）。`timezone: 'Z'` の注記は不要になる |
| `database/src/shutdown.ts` | `pool.end()` は Promise を返す（mysql2 の callback API の包みが要らなくなる） |
| `database/migrate.ts` | `drizzle-orm/node-postgres/migrator`、管理ロールで繋ぐ |
| `database/src/seed.ts` | `onDuplicateKeyUpdate` → `onConflictDoUpdate`（`target` は `canonical_key`）。管理ロールで繋ぐ |
| `database/drizzle.config.ts` | dialect を `postgresql` に |
| `database/provision.ts`（新規） | §2.1 |
| `server/src/lib/auth.ts` | `provider: 'pg'`、`user` の `modelName: 'users'` |
| `server/src/lib/runs.ts` | カタログの insert-or-get を `onConflictDoNothing`（または `DoUpdate` + `returning`）に。`run_payload` の upsert を `onConflictDoUpdate` に。`withDeadlockRetry` を §5.1 のとおりに |
| `server/src/lib/analysis-jobs.ts` | `affectedRows` → `rowCount`。`run_payload` の upsert を `onConflictDoUpdate` に |
| `server/src/lib/catalog-admin.ts` | `affectedRows()` を `rowCount` に。別名の upsert を `onConflictDoUpdate`（`target` は `(catalog_kind, alias_key)`） |
| `server/src/lib/run-queries.ts` | delete の `affectedRows` → `rowCount` |
| `server/src/lib/analysis-queries.ts` | §3.6 |
| `server/src/routes/runs.ts`・`shared/src/schema.ts` | コメントの「MySQL の」（§3.7） |
| `esbuild.config.ts`（database・server） | 外す依存を `mysql2` から `pg` に。database は `provision` のエントリを足す |
| `server/Dockerfile.prod` | `provision.js` を同梱する（`migrate.js`・`seed.js` と同じ形） |
| `compose.yaml`・`.env.database.example` | §8.1 |
| `.github/workflows/ci.yml` | `services: postgres:18` と `test:db`（§8.2） |
| 削除 | `drizzle/` の MySQL の 2 世代（git の履歴に残る） |

### 5.1 ロックと分離レベル

既定の分離レベルが変わる: InnoDB は **REPEATABLE READ**、Postgres は **READ COMMITTED**。Postgres には gap lock も無い。

- 今のコードは、競合する読み取りを**すべてロック読み取り（`FOR UPDATE`）**で書いている（`runs.ts` のカタログ解決・`catalog-admin.ts` のマージと孤児削除・
  `analysis-jobs.ts` の claim と完了）。ロック読み取りはどちらの DB でも「最新のコミット済みの版」を読むので、**前提はそのまま成り立つ見込み**
  - コメントが「REPEATABLE READ の非ロック読みはスナップショットを見るので」と理由を書いている箇所は、Postgres の言葉で書き直す
  - Postgres の READ COMMITTED では、`FOR UPDATE` で待った行が相手のコミットで消えていれば**その行は返らない**（空になる）。
    カタログ解決は「既知 → 別名 → 自動登録」の順で次の文に進むので、マージで消えた名前は次の別名の探索で統合先に名寄せされる
- `claimNextJob` の `FOR UPDATE SKIP LOCKED` は Postgres でも同じに動く
- **gap lock に頼っている箇所は見当たらない**が、断定はしない。実 DB を 2 接続で並行に叩くテスト（§8.2）で確かめる:
  同じ未知の名前を含む run の同時保存・マージとカタログ解決の同時実行・同じジョブの同時 claim
- **再試行するエラー**: `withDeadlockRetry` の `errno` 1213（デッドロック）・1205（ロック待ちのタイムアウト）を、
  SQLSTATE **`40P01`（デッドロック）** に置き換える（ロック待ちのタイムアウトは `lock_timeout` を設定しない限り起きない）。
  ⚠ drizzle はドライバのエラーを包むので、**`cause` を辿って** `code` を見る（girls-side で記録した作法）

## 6. データ移行

### 6.1 方式

🔒 **自前の TS スクリプトを本番イメージに同梱するエントリ**（`/app/migrate-from-mysql.js`）にする（seseraki・girls-side と同じ）。
VPS の上で MySQL から読み、Postgres へ書く。そのイメージだけ MySQL のドライバを一時的に持つ（§9 の後片付けで外した。コードは git の履歴に残る）。

- 汎用の移行ツール（pgloader）は使わない。**日時の解釈を列ごとに自分のコードで握る**ため（§6.3。このリポジトリでは列によって読み方が違う）と、
  件数の照合・制約の検査を同じ工程に入れるため
- 実装は girls-side の `server-ts/src/mysql-migration/`（`plan.ts`・`convert.ts`・`mysql-source.ts`・`write.ts`）を土台に移植する。置き場所は `packages/database`
  （`migrate-from-mysql.ts` をパッケージルート直下、本体を `src/mysql-migration/`）
- 🔒 **MySQL には書かない。** 読み取りは `START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY`（全表を同じ時点で読む）
- 接続: Postgres は**管理ロール**、MySQL は `MYSQL_*`（§2.2）
- 移行先が「**適用済みのマイグレーションが 0000 の 1 本だけ・全表が空**」でなければ**何もせずに中止する**（二重実行・取り違えの防止）。
  ⚠ そのため **seed は移行の後に流す**（移したカタログに対して冪等に当たり、`verified` を降格させない）

### 6.2 何を移すか

| 扱い | 表 |
|---|---|
| **移す** | `users`（MySQL の `user`）・`account`・`run`・`run_payload`・`upgrade_catalog`・`reward_catalog`・`catalog_alias`・`upgrade_entry`・`reward_entry`・`run_image`・`analysis_job` |
| **移さない** | `session`（切り替え後に一度ログインし直すだけ。利用者は今のところ所有者 1 人）・`verification`（OAuth の往復の途中の状態だけ） |

- 順序は FK に従う: `users` → `account`・`run` → `upgrade_catalog`・`reward_catalog`（`first_seen_run_id` が `run` を指す）→ `catalog_alias` →
  `run_payload`・`upgrade_entry`・`reward_entry`・`run_image`・`analysis_job`
- 規模は小さい（2026-12 時点で数十 run・全表で 2 千行弱）。所要時間は girls-side（約 67 万行で 40 秒）より十分短い見込み

### 6.3 変換（🔴 日時は列ごとに読み方が違う）

**このリポジトリの MySQL には、正しい値と 9 時間早い値が列ごとに混ざっている**（2026-12-05 に確認）:

- server の mysql2 は `timezone: 'Z'` で `Date` を **UTC の壁時計の文字列**にして送る。一方、接続のセッションの時刻帯は本番の MySQL の既定（`SYSTEM` = JST）のまま
- `DATETIME` は時刻帯を持たないので、UTC の壁時計がそのまま入る（正しい）
- `TIMESTAMP` は**受け取った文字列をセッションの時刻帯（JST）の時刻と解釈して** UTC に直して持つ。アプリが書いた値は **9 時間早い時点**として入っている。
  読むときも同じ JST のセッションで同じ変換を逆にかけるので、**アプリの往復では正しく見える**
- `TIMESTAMP` でも、DB の既定値（`DEFAULT CURRENT_TIMESTAMP`・`ON UPDATE`）で入った値は正しい
- 確かめ方: 使い捨ての MySQL（`TZ=Asia/Tokyo`）に mysql2（`timezone: 'Z'`）で同じ時刻を `TIMESTAMP` と `DATETIME` に書き、
  セッションを UTC にして読むと、`TIMESTAMP` だけが 9 時間早く出た。本番でも、DB の既定値で入る `run.created_at` と、
  アプリが UTC で書く `run.played_at`（既定は投入時刻）がセッション UTC で読んで一致することを確かめた

列ごとの読み方（MySQL の読み取り接続のセッションは UTC に固定し、`dateStrings` で文字列のまま読む）:

| 列 | どう入ったか | 読み方 |
|---|---|---|
| `run.played_at`・`analysis_job.leased_until`（`DATETIME`） | アプリ（UTC の壁時計） | **UTC として解釈** |
| `run.created_at` / `updated_at`・`run_image.created_at`・`*_catalog.created_at`・`analysis_job.created_at` / `updated_at`（`TIMESTAMP`） | DB の既定値 | **UTC として解釈** |
| 認証の表（`user`・`account`）の `TIMESTAMP` すべて | アプリ（better-auth） | **UTC として解釈したうえで 9 時間足す**（= JST のセッションで読んだ値を UTC として解釈するのと同じ） |

- 🔒 「どう入ったか」は**列ごとに `plan.ts` に宣言**し、宣言の無い日時の列があれば止める（表を足したときに黙って片方の読み方に落ちないように）
- 🔴 **MySQL の読み取り接続は、最初の SELECT より前にセッションを UTC（`time_zone = '+00:00'`）に固定する。** 固定した後に `@@session.time_zone` を読み返し、
  UTC でなければ**何も書かずに中止する**（seseraki・girls-side と同じ）
- 9 時間を足す列の検査: 移行は「どの run も持ち主の `users.created_at` より後に作られている」ことを確かめ、崩れていれば確定しない（1 秒の幅を許す。`run.created_at` は秒の精度）。
  あわせて日時の列ごとの最小・最大を出力するので、人の目でも見る。そのうえで移行の後、`users.created_at` が最初の `run.created_at` より前にあること・`account.updated_at` が直近のログインの時刻（所有者が覚えている範囲）と合うことを見る
- ⚠ 前提は「本番の MySQL のセッションの時刻帯が、書かれた期間ずっと JST だった」こと。移行の dry-run の前に `@@global.time_zone` を記録しておく
- そのほか: `json` → `jsonb`（mysql2 の `jsonStrings` で文字列のまま受け、JSON として読めることだけを確かめて渡す）・enum → `text`・`tinyint(1)` → `boolean`
- 🔒 **全体を 1 つのトランザクションで入れる。** 途中で失敗したら Postgres は空のまま

### 6.4 検査（既定 dry-run）

- **既定は dry-run**: 同じトランザクションで全部入れてみて、最後に ROLLBACK する。検査は **DB の制約そのもの**（§4 の制約・FK・UNIQUE・NOT NULL）で行い、
  規則をスクリプト側に書き写さない。`MIGRATE_APPLY=1` で COMMIT
- **違反は違反した行で止まらず全件を列挙する**（表・行の PK・制約名・SQLSTATE）。まとめて INSERT し、失敗した束だけ SAVEPOINT まで戻して 1 行ずつ入れ直す
- 書き込みの後（COMMIT の前）に**表ごとの件数を MySQL と照合する**。違反か不一致があれば apply でも ROLLBACK して非 0 で終わる
- 🔒 違反の一覧が行を示すのは PK だけ。`users`・`account` は Postgres のエラーの `detail`（値そのものを含む）も出さない（メールアドレス・トークンを端末やログに残さない）
- 練習は dev で行う（dev の MySQL → dev の Postgres）。本番のデータでも、切り替えの前に dry-run を流して違反が無いことを確かめる（§7.1）
- ⚠ 一時コンテナを `--rm` で流すと、終わったときに出力が消える（girls-side で踏んだ）。名前を付けて流し、ログを読んでから消す

## 7. 切り替え

⚠ **server は main にマージすると数分で本番に出る**（[02](./02-architecture.md) §9.4・タグの追従）。
**移行本体の PR のマージがそのまま本番の切り替えになる**ので、移行本体（§9 の 2）とデータ移行エントリ（§9 の 3）は**どちらも切り替えまでマージしない**。
データ移行は **PR の枝のイメージ**（workflow の手動起動で、`latest` を動かさずに作る `sha-<40 桁>`）で流す。

- これは AGENTS.md の「マイグレーションは足すだけにし、先に本番へ流してからマージする」の**例外**になる（DB そのものを差し替えるため、足すだけの形にできない）。
  代わりに、旧 server は MySQL・新 server は Postgres を読むので、**どちらのイメージもそのまま動く**（§2.2 の変数を並べて置く）
- web は変わらない（API の形を変えないため）。web の追従は止めなくてよい

🔒 段取りは**所有者と決めてから**行う（エージェントは VPS に書き込まない・マージしない）。

### 7.1 事前（server を止めずにできること）

1. 同居先の Postgres に、DATABASE とロールを作る（枝のイメージの `provision.js`。superuser は DB のコンテナの中からの接続に限った経路で流し、パスワードを env に置かない）
2. 枝のイメージの `migrate.js` で、空の DATABASE に 0000 を当てる（管理ロール）
3. 枝のイメージの `migrate-from-mysql.js` を **dry-run** で本番の MySQL に当てる。違反 0 件・件数の照合が通ることを確かめる（違反があればここで §4.2 を決め直す）
4. 本番の env に `PG_*` を**足す**（`DB_HOST` / `MYSQL_*` は残す。§2.2）。管理ロールの資格情報は、常駐の server とは別の env に置く

### 7.2 切り替え（書き込みを止める時間は数分の見込み）

girls-side の記録（§7.4）にならい、**追従を版の固定（pin）で止めてから先にマージ**する。止める時間からビルドの待ちを外せる。

1. 追従を今の版に固定し、旧イメージに手元のタグを付ける（切り戻し用）
2. **`analysis_job` に `running` が無いことを確かめる**（worker の処理中の結果が、止めている間に失われないように）
3. 移行本体とデータ移行エントリをマージする。CI がイメージを作り `latest` が動くが、固定しているので入れ替わらない
4. 本番の server を止め、MySQL の DB を `mysqldump` でファイルに残す
5. `migrate-from-mysql.js` を dry-run → `MIGRATE_APPLY=1` で流す
6. `seed.js` を流す（冪等。§6.1）
7. 固定を外し、新しいイメージで起動する（固定を外すのは起動の**直前**。旧版に固定したまま新版を起動すると、追従が旧版へ戻しに来る）
8. `GET /api/version` の `commit` を確かめ、ログイン・run の一覧と詳細・分析・カタログ管理を画面で確かめる。
   worker に再解析を 1 件流し、`analysis_job` と `run_payload` が書かれることを確かめる

### 7.3 戻し方

- 🔒 MySQL には書かないので、**前のイメージに戻せば元どおり動く**。env の `DB_HOST` / `MYSQL_*` を残している間は、自動の切り戻しでもそのまま動く。
  ただし戻せるのは、その env と MySQL の DB が残っている間だけ（後片付けで所有者が消すまで。消した後は dump から MySQL を作り直さないと戻せない）
- ⚠ **戻すと、切り替え後に Postgres へ書かれたデータは失われる**。戻すなら早いうちに判断する
- 戻したあとにやり直すときは、Postgres の DATABASE を作り直して 7.1 の 2 から流す（§6.1 の「空でなければ中止」に当たるため）。
  移行エントリは後片付けで外したので、切り替えたときのイメージ `ghcr.io/daiius/highscore-must-fall-server:sha-75b369136a3a72988d098b0be923669864ceae7b` の `/app/migrate-from-mysql.js` を使う（MySQL の DB と `MYSQL_*` が残っていることが前提）
- **1 週間ほど普段どおり動いて問題がなければ、MySQL の DB を消す**（dump は手元に残す）

## 8. dev とテスト

### 8.1 dev

- compose の `db` を Postgres 18（`postgres:18-alpine`・新しい volume `pg-data`）にする。初回は `pnpm db:provision` → `pnpm db:migrate` → `pnpm db:seed`
- MySQL の頃の volume（`db-data`）は消さずに残す。データ移行の練習（§9 の 3）の間だけ、旧 MySQL を `db-mysql`（その volume・server は使わない・profile `mysql` なので `pnpm dev` では起動しない）として並べた。後片付け（§9 の 5）で外した（手元の volume `db-data` は compose から外れただけなので、要らなければ `docker volume rm` で消す）
- dev のデータは**本番と同じ移行スクリプト**で dev の MySQL から移す（本番の練習を兼ねる。dev の MySQL も `TZ=Asia/Tokyo` なので §6.3 の混在も同じ形で再現する）
- DB をホストに publish しない、という今の方針は Postgres でも保つ
- 本番の手順（[`.claude-personal/`] の運用メモ・`db-seed.sh` などのトンネル経由の手順）は、移行に合わせて所有者の手元で書き換える

### 8.2 実 DB のテスト

🔒 **実際の Postgres に当てるテストの土台をこの移行で入れる**（今は DB を使うテストが無い）。sqlite や pglite で代替しない。

- `pnpm test:db`（`*.db.test.ts`。通常の `pnpm test` は DB 無しのまま。ルートの `vitest.config.ts` が除く）。CI は `services: postgres:18`
  - 置き場所は server（`packages/server/vitest.db.config.ts`・`test/global-setup.ts`・`src/lib/__tests__/postgres.db.test.ts`）。テストしたいクエリが server にあるため。
    provision と接続設定は `database/provision`・`database/connection` のサブパスから読む（`database` 本体の import はプールを作る）
  - dev では server コンテナの中で流す（`.env.database` に superuser・管理ロール・server ロールの資格情報がそろっている）
- `globalSetup` は superuser でテスト用の DATABASE を作り直し、**`drizzle-kit push` ではなく `migrate.js` と同じ migrator で 0000 を当てる**（本番に流す SQL そのものを検査するため）
- テストは **server ロール**（DML のみ）で動く。provision も本番と同じコードを通すので、権限の付け忘れもテストで落ちる
- 移行で足すテスト:
  - 意味の制約（§4.2）と enum の CHECK（§3.1）が不正な値を弾くこと（SQLSTATE 23514）
  - `updated_at` のトリガー（§3.4）
  - 集計の戻り値が number であること（§3.6）
  - 並行の書き込み（§5.1）。**ロックを外す変異を当てて落ちることを見る**（girls-side では 1 周だけだとロックが無くても通ったので、10 周重ねた）
    - ✅ 2026-12-05: 同じ未知の名前の同時保存・マージと保存の同時実行・ジョブの同時 claim の 3 つ。それぞれ
      「カタログの `onConflictDoNothing` を外す」「既知名の探索の `FOR UPDATE` を外す」「claim の `FOR UPDATE SKIP LOCKED` を外す」変異で、狙ったテストだけが落ちることを確かめた
  - データ移行の書き込み・違反の列挙・件数の照合・日時の列ごとの解釈（§6。MySQL 無しに行を注入する）

### 8.3 データ移行の練習（2026-12-05・dev）

dev の旧 MySQL（`db-mysql`・volume `db-data`。`@@global.time_zone` = `SYSTEM`・`@@system_time_zone` = `JST`。本番と同じ）から、使い捨ての DATABASE へ
provision → migrate → 移行の dry-run → apply → 二重実行 → seed の順に流した。

- dry-run と apply: 違反 0 件・全表の件数が一致（users 1・account 1・run 2・upgrade_catalog 69・reward_catalog 30・run_payload 2・upgrade_entry 4・reward_entry 2）
- 9 時間の扱い: 足した後の `users.created_at`（11:19:07Z）は、DB の既定値で入った seed のカタログの `created_at`（11:18:58Z）の 9 秒後で、
  「seed を流してからログインした」順序と合う（足さなければ seed より前の 02:19Z になる）。`run.played_at`（アプリが書いた DATETIME）と
  `run.created_at`（DB の既定値）も一致した
- 2 回目は「移行先が空ではない」で何も書かずに止まった。seed は移した後のカタログに冪等に当たり、MySQL に無かった名前だけを足した
- 本番イメージに入るバンドル（`dist/migrate-from-mysql.js`・mysql2 を同梱）でも dry-run が通った

## 9. PR の分け方

1. **PRD**（本章と、関連する章・AGENTS.md・`.claude/rules/database.md` の索引と記述）
2. **移行本体**: schema・クエリ・ロックと再試行・provision・dev の compose・CI・実 DB テストの土台・0000（トリガーを手で足す）・MySQL の 2 世代の削除。**切り替えまでマージしない**（§7）
3. **データ移行エントリ**（§6）。2 の上に積む。dev で練習する。**切り替えまでマージしない**
4. 本番の切り替え（§7。PR ではなく作業）。ここで 2 と 3 をマージする
5. **後片付け**（予定は切り替えの 1 週間後だった。リポジトリ側は所有者の判断で 2026-12-06 に前倒しで済ませた。やり直しの手順は §7.3）: 移行エントリと MySQL のドライバ（`mysql2`）・dev の `db-mysql`・本番の env の `DB_HOST` / `MYSQL_*` を外す。
   ほかの章（[02](./02-architecture.md)・[03](./03-data-model.md) など）の MySQL の記述は 2 で書き換える。
   AGENTS.md と `.claude/rules/database.md` に足した「足すだけ・先に流す」の例外（本章 §7 への参照）もここで消す（本番の DB が MySQL のあいだだけ正しいため）

## 10. 未決

- 同居先の `max_connections`（今は 100）の配分（`PG_POOL_MAX` は既定の 5 で切り替えた。同居するプロジェクトが増えたら見直す）
- §4.2 の「確かめずに入れない候補」

### 10.1 移行本体で決めたこと（2026-12-05）

- 日時の精度は全列 `timestamptz(3)`（§3）
- seed は管理ロールで流す（migrate と同じ使い捨てコンテナの env で動くように）
- `database` を import するだけの単体テストは、DB の env が無くても落ちない（`VITEST` のときだけ接続設定の検査を緩める。接続は最初のクエリまで張られない）
- dev の `db:push`（drizzle-kit push）は外した。トリガーを作らないので、dev も `db:migrate` に一本化する（seseraki と同じ）
- `shared` の日時の範囲のエラーメッセージから「MySQL DATETIME」の語を外した（値は変えない。§3.7）

### 10.2 切り替えの記録（2026-12-05）

- ロール名・DATABASE 名は同居先の規則に合わせた: `highscore_must_fall` / `highscore_must_fall_admin` / `highscore_must_fall_server`（所有者の判断）。
  `PG_POOL_MAX` は既定の 5。env は `.env.highscore-must-fall-server` に `PG_*` を足し、管理ロールは `.env.highscore-must-fall-admin` に置いた
- 所有者が本番の env を書き、それ以外（provision・migrate・dry-run・切り替え）はエージェントが ssh で流した。#60・#61 はこの切り替えでマージした
- ⚠ `vps-swap.sh` は入れ替えの前に今のコンテナの確認を通すので、server を止めた後には使えない。切り替えでは、タグを付ける → 固定を外す →
  `docker compose up` を手で流した
- ⚠ 確認の出力に env のパスワードが出てしまい、所有者が Postgres のパスワードをローテーションした。env を確かめるときは、値を出さずに長さだけを出す
- 後: 本番の server は `75b3691`。所有者がログインできることを確かめた

## 11. 移行の後（検討）

- **RLS**: すべてのユーザーデータが `owner_id` を持ち、子の表も `(run_id, owner_id)` の複合 FK で揃っているので、seseraki と同じ形
  （`owner_id = current_setting('app.user_id', true)`・未設定は 0 件）がそのまま当てはまる。
  ただし worker の API（全員ぶんのジョブを扱う）とカタログ（グローバル）の経路が要るので、BYPASSRLS の別ロールと別プールの設計が要る（seseraki prd/15 §2.1・§11）
