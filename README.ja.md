# Phinbel

Phinbel は、Cloudflare Workers 向けのビルド時に npm パッケージの互換実装を選ぶツールです。アプリから直接読み込むパッケージと、ライブラリーが内部で読み込む間接依存の両方を処理します。

名前は Arkor のマスコット Oddphin に由来する製品プレフィックス Phin と Babel を組み合わせました。

[English](README.md) · [Workers 向けの対応範囲・制約・配布手順](docs/workers.ja.md)

## 試す

Node.js 24.10 以降を使います。[Workers 向けガイド](docs/workers.ja.md) の追加機能を使うには、下記のソースからパッケージを作成してください。npm の公開版は、同じバージョン番号でも変更前の内容の場合があります。[npm の公開版](https://www.npmjs.com/package/phinbel)を使う場合は、アプリ側で次のコマンドを実行します。

```sh
pnpm add -D phinbel
```

オプションの依存関係を有効にしてインストールしてください。Next.js、`cloudflare.config.ts` の静的解析、Worker 向けの一部のソース書き換えには、ビルド環境の OS と CPU に対応した Oxc パーサーを使います。Oxc のネイティブバインディングは Worker のバンドルには含まれません。

手元のソースからビルドするには、pnpm 12.18.0 を使い、リポジトリーのルートで次のコマンドを実行します。`pnpm pack` は自動で `pnpm run build` を実行し、アーカイブを作成します。

```sh
pnpm install --frozen-lockfile
pnpm pack --out phinbel-local.tgz
```

利用するアプリで、`/path/to/phinbel` を Phinbel のリポジトリーのルートへのパスに置き換えて、次のコマンドを実行してください。

```sh
pnpm add -D --ignore-scripts "/path/to/phinbel/phinbel-local.tgz"
```

このコマンドではインストール時のスクリプトを実行しません。esbuild は対応するプラットフォームのバイナリーをオプションの依存パッケージから読み込めます。

どちらの方法でインストールしても、次のように Worker を検査してビルドできます。

```sh
pnpm exec phinbel check src/worker.ts --json
pnpm exec phinbel build src/worker.ts -o dist/worker.mjs --strict
```

`check` はアプリを実行せずに、置換後の依存関係をメモリー上で解析します。`build` は ES モジュールを生成します。どちらも作業ディレクトリーの設定を自動で読み込みます。`--strict` を指定すると設定ファイルのモードより優先されます。CLI は `events` などの組み込みモジュール名について、インストール済みの互換パッケージと `browser` 設定を先に確認します。有効な組み込みルールの対象外となる明示的な `node:` の読み込みは実行環境に委ねます。デプロイは行いません。

Node.js 互換性がないことを自動判定できない場合は `nodeCompat: false` を指定します。使えない Node.js 組み込みモジュールの静的な ES インポートは CLI がビルド時にエラーにします。`require()` や動的な `import()` は呼び出したときに失敗するため、依存ライブラリーがエラーを捕捉して JavaScript 実装に切り替えられます。

ビルドに失敗した場合、CLI は必要に応じてメモリー上で再解析し、依存先への最短経路を調べます。`build --strict` で拒否されたモジュールの先にある依存関係も報告します。元のエラーと警告を保持し、失敗したバンドルは書き出しません。

## Worker の自動判定

`nodeCompat` を省略すると、CLI はプロジェクト直下を次の順で確認します。親ディレクトリーは探索せず、判定のために Cloudflare の設定やスクリプトを実行することもありません。

1. `wrangler.json`、`wrangler.jsonc`、`wrangler.toml` のいずれか 1 つ。トップレベルと名前付き環境に共通する機能を使います。
2. `cloudflare.config.ts` の `worker.compatibilityDate` と `worker.compatibilityFlags`。`defineConfig` や `defineWorker` を使う場合も、静的に読み取れる値が対象です。
3. `package.json` の `scripts` に直接書かれたコマンド。例えば `wrangler deploy --compatibility-date 2025-10-01 --compatibility-flags nodejs_compat` です。
4. `worker-configuration.d.ts` または `.cloudflare/types/index.d.ts` に workerd が生成したヘッダー。互換日付やフラグを変更したら型を再生成してください。

Wrangler の互換日付がない場合は、フラグだけで確定する機能を判定します。例えば `nodejs_compat` で Node.js モジュールは使えますが、グローバルの `Buffer` は日付と v2 のフラグに依存します。Wrangler コマンドに `--compatibility-date` を追加すると、日付に依存する機能も判定できます。

たとえば、次の `cloudflare.config.ts` があれば、Wrangler や Phinbel の設定ファイルを追加せずに互換機能を判定できます。

```ts
// cloudflare.config.ts
import { defineConfig } from 'cf/config';

import * as entrypoint from './src/worker.ts' with { type: 'cf-worker' };

export default defineConfig({
  worker: {
    name: 'example',
    entrypoint,
    compatibilityDate: '2025-10-01',
    compatibilityFlags: ['nodejs_compat'],
  },
});
```

`defineWorker(...)` を名前付きでエクスポートし、`worker` から参照する形式にも対応します。戻り値が 1 つの関数でも、互換日付とフラグが定数なら読み取れます。実行モードによってフラグが変わる場合、CLI は判定を保留します。

Vite、esbuild、webpack、Rspack、Rsbuild では `workerd` 条件のビルドが対象です。Cloudflare Vite は `cloudflare.config.ts` を優先し、環境ごとの組み込みモジュールも確認します。補助 Worker や、ネイティブ zlib の利用可否が不明なメイン Worker には、JavaScript 版の zlib を使います。Rollup と Rolldown は `root` または作業ディレクトリーを使います。

esbuild プラグインは自動判定時にメモリー上でメタファイルを生成し、ツリーシェイク後も残る外部の `node:` 読み込みを確認します。ビルド設定で `metafile` を指定する必要はありません。

`format: 'esm'` と `splitting: true` で分割しても、CommonJS アダプターや同梱の JS 実装の動的インポートでは、`default` に加えて確認済みの名前付きエクスポートを使えます。たとえば `const { compress } = await import('@mongodb-js/zstd')` と書けます。`ssh2` などファイル変換の対象となる CommonJS パッケージのルートにも適用します。明示的な上書き、除外指定、未登録版には esbuild の挙動がそのまま適用されます。

判定に必要な値が動的な場合や設定が曖昧な場合は、古い型情報を根拠にしません。互換性が不明なままグローバルの `Buffer` や Node.js 組み込みモジュールが必要な場合、CLI は `--strict` でも警告にとどめます。確実に指定するには `phinbel.json` に `{"nodeCompat":false}`（互換なし）または `{"nodeCompat":true}`（互換あり）を記述してください。明示した値が最優先です。Cloudflare 側の設定は変わりません。

## 置換先の依存関係を追加する

たとえば、間接依存も含めて `bcrypt` を `bcryptjs` に置換する場合は、使用する API の互換性を確認した上で、`phinbel.config.ts` に次の設定を書きます。

```ts
import { defineConfig } from 'phinbel';

export default defineConfig({ overrides: { bcrypt: 'bcryptjs' } });
```

```sh
pnpm exec phinbel add --dry-run --json
pnpm exec phinbel add
```

`add` はエントリーファイルを必要とせず、`audit` モードでも `exclude` を除くすべての `overrides` を調べます。`@scope/shim/worker` からは `@scope/shim` を抽出します。ローカルの JS・TS アダプターは実行せず、静的に特定できるインポートをたどります。ディレクトリーを指定した場合は、Workers 向けの `import` と `require` の両方のエントリーを調べます。実行時に名前が決まる依存関係は対象外です。組み込みルールの置換先は元のパッケージまたは Phinbel に含まれるため、追加は不要です。

まず `--dry-run` でパッケージ名を確認してください。`--json` では追加予定の `packages`、実際に追加した `added`、追加を省いた `skipped`、エラーの `errors` を確認できます。`--dry-run` なしの `add` だけがパッケージマネージャーを呼び出し、`root`（既定は作業ディレクトリー）の `package.json` の `dependencies` とロックファイルを更新します。`devDependencies` にだけある場合はバージョン指定を保って移動し、既存の通常依存、任意依存、ピア依存は維持します。

別の設定ファイルは `--config path/to/file.ts` で指定できます。パッケージマネージャーは対象ディレクトリーから親に向かって `packageManager`、ロックファイル、`pnpm-workspace.yaml` を探して判定し、見つからない場合は pnpm を使います。`--package-manager` で `pnpm`、`npm`、`yarn`、`bun` のいずれかを明示できます。新規パッケージのバージョンはパッケージマネージャーが選択します。インストール時のライフサイクルスクリプトは無効にします。

## 置換の範囲

アプリのインポートはそのままに、`phinbel()` または `phinbel build` を使えます。設定ファイル、`overrides`、`phinbel add` は不要です。元のパッケージに**同梱**された実装、Phinbel の依存としてインストールされる**互換パッケージ**、API の差異を吸収する**アダプター**から自動で選びます。たとえば `@node-rs/crc32` のアダプターは `crc-32` の符号付きの値を符号なしのチェックサムに変換し、前回の結果を初期値として受け取れます。

表は動作を確認した最初と最後のバージョンを示します。読み込み元ごとに、実際に解決されたパッケージ名、**正確なバージョン**、対象ファイルを[登録内容](src/rules.ts)と照合します。未登録の版、無関係なサブパス、バンドラーがすでに選んだ置換先はそのまま使います。個別のバージョンとエントリーは次のコマンドで確認できます。

```sh
node --input-type=module -e "import { rules } from 'phinbel/core'; console.table(rules.filter(r => r.name === 'nanoid'))"
```

| パッケージ                    | 確認した版の範囲        | 方式           | 置換先または API                 |
| ----------------------------- | ----------------------- | -------------- | -------------------------------- |
| `crc-native`                  | 1.0.0–1.1.9             | 互換パッケージ | `crc-universal/fallback.js`      |
| `@node-rs/crc32`              | 0.1.1–1.10.8            | アダプター     | `crc32, crc32c`                  |
| `buffer-crc32`                | 0.2.11–1.0.0            | アダプター     | `crc32`, `signed`, `unsigned`    |
| `@mongodb-js/zstd`            | 1.0.0–8.0.0             | アダプター     | `compress`, `decompress`         |
| `sse4_crc32`                  | 1.0.0–7.0.0             | アダプター     | `calculate, CRC32 / fromStream`  |
| `utf-8-validate`              | 1.0.0–1.2.2             | アダプター     | `Validation.isValidUTF8`         |
| `safe-buffer`                 | 5.0.0–5.2.1             | アダプター     | `Buffer.from`, `Buffer.alloc`    |
| `buffer-from`                 | 1.0.0–1.1.2             | アダプター     | `bufferFrom`                     |
| `atob`                        | 2.0.0–2.1.2             | アダプター     | `atob`                           |
| `btoa`                        | 1.1.1–1.2.1             | アダプター     | `btoa`                           |
| `base64url`                   | 2.0.0–3.0.1             | アダプター     | `base64url()`, `toBuffer`        |
| `base64-url`                  | 2.0.0–3.0.1             | アダプター     | `encode`, `decode`, `escape`     |
| `@aws-sdk/util-buffer-from`   | 0.1.0-preview.1–3.374.0 | アダプター     | `fromArrayBuffer`, `fromString`  |
| `@aws-sdk/util-utf8-node`     | 0.1.0-preview.1–3.259.0 | アダプター     | `UTF-8`                          |
| `@aws-sdk/util-base64-node`   | 0.1.0-preview.1–3.209.0 | アダプター     | `Base64`                         |
| `@aws-sdk/util-utf8`          | 3.215.0–3.374.0         | アダプター     | `UTF-8`                          |
| `@aws-sdk/util-base64`        | 3.202.0–3.374.0         | アダプター     | `Base64`                         |
| `@smithy/util-buffer-from`    | 1.0.0–4.5.2             | アダプター     | `fromArrayBuffer`, `fromString`  |
| `@smithy/uuid`                | 1.0.0–1.4.2             | アダプター     | `v4()`                           |
| `@smithy/util-utf8`           | 1.0.0–4.5.2             | アダプター     | `UTF-8`                          |
| `@smithy/util-base64`         | 1.0.0–4.6.2             | アダプター     | `Base64`                         |
| `fast-crc32c`                 | 0.1.0–2.0.0             | 同梱           | `crc32c.js / impls/js_crc32c.js` |
| `@chainsafe/fast-crc32c`      | 3.0.0–4.2.0             | 同梱           | `impls/js_crc32c.js`             |
| `@owncoral/fast-crc32c`       | 2.0.0                   | 同梱           | `impls/js_crc32c.js`             |
| `bufferutil`                  | 1.0.0–4.3.0             | 同梱           | `fallback.js`                    |
| `@audc/bufferutil`            | 4.1.0-ac.1–4.1.0-ac.2   | 同梱           | `fallback.js`                    |
| `utf-8-validate`              | 2.0.0–6.2.0             | 同梱           | `fallback.js`                    |
| `crc-universal`               | 1.0.0–1.0.5             | 同梱           | `browser.js / fallback.js`       |
| `crc32-universal`             | 1.0.1                   | 同梱           | `crc32.js`                       |
| `keccak`                      | 1.0.0–3.0.4             | 同梱           | `js.js`                          |
| `bigint-buffer`               | 0.1.0–1.1.5             | アダプター     | `Buffer`                         |
| `@trufflesuite/bigint-buffer` | 1.1.6–1.1.10            | アダプター     | `Buffer`                         |
| `@vekexasia/bigint-buffer2`   | 1.0.0–1.1.1             | アダプター     | `Uint8Array`                     |
| `uuid`                        | 1.4.0–3.4.0             | アダプター     | `uuid()`, `v1`, `v4`             |
| `uuid`                        | 7.0.0-beta.0–14.0.3     | 同梱           | `Web Crypto`                     |
| `ulid`                        | 3.0.0–3.0.2             | 同梱           | `dist/browser`                   |
| `ulidx`                       | 2.0.0–2.4.1             | 同梱           | `dist/browser`                   |
| `uncrypto`                    | 0.1.2–0.1.3             | 同梱           | `Web Crypto`                     |
| `randombytes`                 | 1.0.0–2.1.0             | アダプター     | `randomBytes(size[, callback])`  |
| `randomfill`                  | 1.0.0–1.0.4             | アダプター     | `randomFill`, `randomFillSync`   |
| `random-bytes`                | 1.0.0                   | アダプター     | `randomBytes()`, `.sync`         |
| `uid-safe`                    | 2.0.0–2.1.5             | アダプター     | `uid()`, `.sync`                 |
| `secure-random`               | 1.0.0–1.1.2             | アダプター     | `Array`, `Uint8Array`, `Buffer`  |
| `@lukeed/csprng`              | 1.0.0–1.1.0             | アダプター     | `random(size)` → `Buffer`        |
| `get-random-values`           | 1.0.0–5.0.1             | アダプター     | `crypto.getRandomValues`         |
| `nanoid`                      | 0.1.0–2.1.11            | アダプター     | `nanoid(size)`                   |
| `nanoid`                      | 3.0.0–5.1.7             | アダプター     | 入口別の生成関数                 |
| `nanoid`                      | 3.1.17–6.0.2            | 同梱           | `Web Crypto`                     |

- `@lukeed/csprng` の Node.js 向けエントリーと `bigint-buffer` および Truffle 版は、実行環境に `Buffer` がなければアダプター内の互換実装を使って `Buffer` を返します。`@lukeed/csprng` のブラウザー向けエントリーはそのまま使います。
- `buffer-from` は指定された範囲をコピーします。AWS SDK と Smithy の `fromArrayBuffer` は同じメモリーを参照するビューを返します。`base64url` は関数として呼び出せます。`base64-url` 3 系の `decodeStrict` はパディングや末尾の未使用ビットがゼロでない入力を拒否します。
- `randombytes` はコールバックを省略すると同期的に `Buffer` を返します。`random-bytes` と `uid-safe` はコールバックを省略すると Promise を返し、同期処理には `.sync()` が使えます。`randomfill` は指定された範囲だけに書き込みます。大きな要求は Web Crypto の上限に合わせて分割します。
- `@mongodb-js/zstd` は `nodejs_compat` なしで動作し、`compress` と `decompress` は `Promise<Buffer>` を返します。JavaScript 版は Worker のスレッド上で入力全体を処理します。入力と展開後のサイズを制限してください。圧縮後のバイト列やエラーの詳細はネイティブ版と異なる場合があります。
- `uuid` 1〜3 系では `uuid()`、`uuid('binary')`、出力先の配列と書き込み位置の指定に対応します。1〜2 系では `parse` と `unparse` も使えます。`uuid/v4` などのサブパスは置換の対象外です。
- `buffer-crc32` 1.0.0-RC1〜RC5 と RC7〜RC9 は、CommonJS と ES モジュールの両方で 1.0.0 と同じ実装を使っています。グローバルの `Buffer` がなくても動作します。
- 固定幅の BigInt 変換では下位バイトを残します。`bigint-buffer` と Truffle 版は絶対値、`@vekexasia/bigint-buffer2` は2の補数を使います。
- `sse4_crc32` はソフトウェアで計算します。1〜5 系は逐次更新用の `CRC32` クラス、6〜7 系は `fromStream` に対応します。Worker 向けの ESM バンドルでは、`node:stream` が外部モジュールに指定されている場合も `Writable` を静的にインポートします。ネイティブのストリームを読み込めない出力では、書き込み先に同梱の `Writable` を使います。入力ストリーム用の Node 互換機能は有効にしてください。6〜7 系の `calculate()` は引数なしで 0 を返します。初期値は省略するか数値を渡してください。明示的に `undefined` や `null` を渡すと `TypeError` になります。
- AWS SDK と Smithy のアダプターは Base64 のパディング検査や文字列入力の扱いをバージョンに合わせます。UTF-8 の先頭の BOM はブラウザー向けでは取り除き、Node.js 向けでは残します。どちらを使うかはバンドラーの `browser` マッピングとエクスポート条件に従います。esbuild のブラウザー向け既定設定で同じパッケージに `import` と `require()` を併用すると、両方が CommonJS のデコーダーを使うことがあります。Phinbel はインストール先ごとにこの選択を維持します。Smithy 4.3 以降では、依存先の `@smithy/core` が 3.27.0 以上なら `toUint8Array` は入力の `Uint8Array` をそのまま返します。 検査の厳しい版では、ブラウザー向けの元実装が受理する `YQ==Zg==` などの不正なパディングも拒否します。文字列入力に未対応の版にはバイト列を渡してください。
- `nanoid` 0〜2 系は関数を直接呼び出す CommonJS API、既定の長さ、URL 用の文字集合を維持します。5.1.7 までの `customRandom` は選択されたエントリーに合わせて乱数の要求量を決めます。たとえば10文字の文字集合から10桁生成するとき、Node.js 向けは24バイト、ブラウザー向けは25バイトを要求します。3.3 未満では生成関数の作成時に長さが決まります。Web Crypto の `getRandomValues` は1回につき 65,536 バイトまでです。
- `fast-crc32c` の3パッケージ、`bufferutil` 1〜2 系、`utf-8-validate` 2〜3 系、`keccak` はグローバルの `Buffer` を使うため、`nodejs_compat` を有効にしてください。`keccak` は `readable-stream` が使う Node.js 組み込みモジュール、`sse4_crc32` 6〜7 系は `node:stream` も必要です。互換性日付を 2025-10-01 として検証しています。v1 のみの Worker では `node:stream` を使えますが、グローバルの `Buffer` はありません。詳しくは [Worker の自動判定](#worker-の自動判定)を参照してください。

### Worker 内でライブラリーを実行する

`bcrypt` 6.0.0 は JavaScript 実装、`better-sqlite3` 12.11.1 と 13.2.0 はメモリー上またはリクエスト内の一時ファイルを使う SQLite に対応します。`sharp` 0.35.6 は PNG、JPEG、静止画 WebP、画素データの一部の操作を扱えます。この 3 パッケージのほかのバージョンは引き続き要確認として報告します。未登録パッケージはそのまま通します。

[Workers 向けガイド](docs/workers.ja.md) に、コンパイラー、Wasm、タスク、ファイル、画像、文書、動画などの対応範囲と Wrangler の設定例をまとめました。`phinbel check --json` でどの依存元に何が適用されたかを確認し、実際に利用する API をリクエスト内でテストしてください。

- CLI は **複数のファイルを生成する** ことがあります。空の出力ディレクトリーを使い、生成した `.wasm` をエントリーの隣に置いたままコンパイル済み Wasm として配布します。
- テンプレート、モジュール、ジョブ、コマンドには信頼できるコードだけを使ってください。同じ Worker の権限と CPU で動作します。OS のシェル、別プロセス、独立したスレッド、永続ローカルディスクは利用できません。
- `pidusage` は非対応として報告します。ホストのプロセス統計は取得できません。Sentry のプロファイリングはサンプリングを無効にした初期化に対応します。

### 旧版のエントリー解決

バンドラーがパッケージのルートを解決できない場合、Phinbel は読み込み元に対応するインストール先と公開版のメタデータを照合します。次の版でエントリーの解決を補います。

- `bigint-buffer` 0.1.0〜0.1.3 はブラウザー用のマッピングに誤りがあります。0.1.1 には共通の `build/src/index.js` だけが含まれています。
- `nanoid` 3.1.14 は `exports` に条件名とサブパスが混在するため、ブラウザー向けの入口を確認します。
- `@mongodb-js/zstd` 2.0.0-alpha.0 は指定されたメインファイルがないため、`lib/index.js` を確認します。プレリリース版は 2.0.0-alpha.0〜3、3.0.0-alpha、8.0.0-alpha も検証済みです。
- `@aws-sdk/util-utf8-node`、`@aws-sdk/util-base64-node`、`@aws-sdk/util-buffer-from` 1.0.0-gamma.2〜4 は ESM ファイルが欠落しています。
- `node-liblzma` 2.0.0、2.0.3 は `require()` 用のエントリーがありません。0.4.1-rc6〜rc8、0.4.2〜0.4.5、0.4.5-1、1.0.1、1.0.2、1.1.4、1.1.5 の配布物には、生成後の JavaScript が含まれていません。インストール後も入口のファイルがない場合に限り、パッケージ名での読み込みに同梱の XZ 互換 API を使います。生成済みのラッパーとサブパスは維持します。パッケージ自体のインストールは必要です。ネイティブビルドに失敗する場合、Worker 専用のプロジェクトではインストールスクリプトを無効にして導入できます。

解決を補うのは対応するルールが有効な場合に限ります。除外指定、明示的な上書き、バンドラーが解決できたファイルの優先順位は変わりません。`audit` では解決できないままにします。

Vite SSR や Rollup で `workerd` 条件だけでは `crypto-random-string@5.0.0` を解決できない場合、Phinbel はその版に同梱された `browser.js` を使い、非同期 API を維持します。他のパッケージの解決条件は変更しません。Rollup では、Phinbel が該当する版のエントリーを復元できた場合に限り、その解決時に `node-resolve` が出す `exports` の警告を取り除きます。未解決の読み込みや他のプラグインの警告は残ります。

次の Smithy 3パッケージの 1.0.0 は依存指定に `workspace:^` が残っており、Phinbel の実行前にインストールが止まる場合があります。1.0.1 以降を推奨します。1.0.0 が必要な場合は、`pnpm-workspace.yaml` で該当する依存先だけを固定できます。

```yaml
overrides:
  '@smithy/util-base64@1.0.0>@smithy/util-buffer-from': '1.0.1'
  '@smithy/util-utf8@1.0.0>@smithy/util-buffer-from': '1.0.1'
  '@smithy/util-buffer-from@1.0.0>@smithy/is-array-buffer': '1.0.1'
```

### Worker で使える Node.js 組み込みモジュール

この節のアダプターは Phinbel 0.2.0 以降で使えます。

アプリや依存パッケージのインポートはそのまま使えます。CLI とプラグインは `node:` 付きの名前と省略した名前の両方を認識し、CommonJS の `require()` と文字列リテラルの動的な `import()` にも対応します。`phinbel add` や `overrides` は不要です。`registry.builtins` では以下のモジュールを `node:` 付きの名前で個別に選べます。

| モジュール               | Worker で使える機能                                                                                                                                                                                                                                                                                         |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node:buffer`            | `Buffer.copyBytesFrom(view, offset, length)` は指定したビューの範囲を要素単位でコピーします。`Buffer.stringLength(bytes, encoding)` はデコード後の UTF-16 コード単位数を返します。`isLatin1(string)` はすべてのコード単位が U+00FF 以下か判定します。 `Blob.textStream()` は UTF-8 テキストを順に返します。 |
| `node:fs`                | 一時ファイルの排他的作成、Blob のスナップショット、`Utf8Stream` による書き込み。                                                                                                                                                                                                                            |
| `node:fs/promises`       | 非同期の `mkstemp` と行単位の `FileHandle.readLines()`。`fs.promises` からも利用できます。                                                                                                                                                                                                                  |
| `node:stream/web`        | Worker の Web ストリームと `ReadableStreamTee(stream, cloneForBranch2)`。                                                                                                                                                                                                                                   |
| `node:util`              | トークンと否定形の真偽値オプションに対応した `parseArgs`、`isPartialDeepStrictEqual`、`markPromiseAsHandled`、`debounce`、`throttle`。後者の 2 つはキャンセルや待機中の呼び出しの確認に対応します。                                                                                                         |
| `node:module`            | 組み込みモジュールの一覧と判定、`Module` のメタデータ、組み込みモジュールの `createRequire().resolve()`、`findPackageJSON`、`SourceMap` の `findEntry()` と `findOrigin()`、strip モードの `stripTypeScriptTypes`。                                                                                         |
| `node:readline`          | `createInterface`、行イベント、非同期反復、プロンプト、コールバック方式の質問、一時停止と再開、履歴、主なキー入力、ANSI カーソル操作。                                                                                                                                                                      |
| `node:readline/promises` | Promise 方式の質問と、`commit()` と `rollback()` が使える `Readline` のカーソル操作。`readline.promises` からも利用できます。                                                                                                                                                                               |

次の例ではリクエストボディーをストリームで読みながら行数を数えます。Worker 向けのアダプターは Web ストリームと、文字列やバイト列を返す反復可能オブジェクトも受け付けます。

```js
import { createInterface } from 'node:readline';

export default {
  async fetch(request) {
    if (!request.body) return new Response('Missing body', { status: 400 });
    const lines = createInterface({ input: request.body, crlfDelay: Infinity });
    let count = 0;
    for await (const line of lines) count++;
    return Response.json({ count });
  },
};
```

- Buffer と readline の両モジュールは Node.js 互換性のない Worker でも使えます。追加の静的メソッドを使う場合はモジュールから `Buffer` をインポートしてください。グローバルは書き換えません。実行環境の Buffer とイベント機能を優先し、必要な場合に同梱の実装を使います。文字コード変換と Blob URL の解決は実行環境の対応に依存します。Worker にはシステム端末がないため、端末編集とキー操作の対応は代表的な入力に限られます。
- `node:util` と `node:module` の追加機能には `nodejs_compat` が必要です。既存の実装を維持し、workerd で呼び出すと例外になる `parseArgs` などを補います。`nodeCompat: false` の場合、これらと `node:fs`、`node:fs/promises` はバンドラーの解決に委ねます。Upwind で Next.js の Edge ルートをビルドするときは、`nodeCompat: true` の場合に限りこれら 4 つのアダプターを有効にします。名前付きインポートを使えば、引数や TypeScript のパーサーなど使わないコードをバンドルから除けます。
- `createRequire` は読み込みを workerd に委ねます。動的な要求は実行環境のモジュールを参照します。`findPackageJSON` は Worker の仮想ファイルシステム内に存在するファイルや `node_modules` を探索します。バンドル時に各パッケージのマニフェストが自動で配置されることはありません。ソースマップは渡したデータから検索できます。実行環境が読み込んだソースマップの一覧、任意のディスク上のモジュールの読み込み、Node.js のローダーフックは利用できません。
- 型除去にはプロジェクトで使用している Babel パーサーを使い、除去可能な型注釈の位置を維持します。`enum` やコンストラクターのパラメータープロパティーなど、実行時の変換が必要な構文はエラーになります。構文の解釈や診断は Node.js と異なる場合があります。入力したコードは実行しません。

### 一時ファイル、Blob のテキスト読み取り、Web ストリーム

ファイル操作には [Worker の仮想ファイルシステム](https://developers.cloudflare.com/workers/runtime-apis/nodejs/fs/) を使います。`nodejs_compat` と互換日付 `2025-09-15` 以降の組み合わせで利用できます。それより前の日付の場合は、Node.js 互換性に加えて `enable_nodejs_fs_module` を有効にしてください。CLI と `workerd` 条件付きの esbuild は自動判定した Worker の互換日付と `disable_nodejs_fs_module` などのフラグを確認します。Phinbel は Worker の設定を変更せず、`glob` や `mkdtempDisposable` などは実行環境の機能をそのまま使います。

次の例は `/tmp` に一時ファイルを作り、1 行ずつ読み取って `["one","two"]` を返します。書き込み後に先頭から読むため、`start: 0` を指定します。

```js
import { mkstemp, unlink } from 'node:fs/promises';

export default {
  async fetch() {
    const { path, handle } = await mkstemp('/tmp/lines-');
    try {
      await handle.writeFile('one\r\ntwo\n');
      const lines = [];
      for await (const line of handle.readLines({ start: 0, autoClose: false })) {
        lines.push(line);
      }
      return Response.json(lines);
    } finally {
      await handle.close();
      await unlink(path);
    }
  },
};
```

- `fs.mkstemp(prefix[, options], callback)` のコールバックと `fs.mkstempSync()` の戻り値は `{ path, fd }` です。`fs.promises.mkstemp()` と `node:fs/promises` では `{ path, handle }` を取得できます。文字列、Buffer、ファイル URL の接頭辞にランダムな 6 文字を加え、読み書き用のファイルを排他的に新規作成します。モードは `0600` を指定しますが、Worker の一時領域はリクエストごとに分離され、POSIX の権限ビットは適用されません。使用後はファイルを閉じて削除してください。
- `FileHandle.readLines(options)` は実行環境の読み取りストリームを使った `readline.Interface` を返します。`encoding`、`start`、`end`（指定位置を含む）、`highWaterMark`、`signal` を利用できます。既定では読み取りの完了時にファイルを閉じます。開いたままにする場合は `autoClose: false` を指定します。
- `node:buffer` からインポートした `Blob`、`File` とそのスライスに対して `blob.textStream()` を呼ぶと、UTF-8 テキストの読み取りストリームを取得できます。グローバルのコンストラクターやプロトタイプは書き換えません。`fs.openAsBlob()` は成功時に Promise を返します。ファイルが存在しない場合やオプションが不正な場合は同期的に例外が発生するため、呼び出し自体を `try`/`catch` で囲んでください。`fs.openAsBlobSync()` は直接 Blob を返します。Worker ではどちらも開いた時点のスナップショットになり、その後ファイルを変更しても Blob は無効になりません。
- `fs.Utf8Stream` は文字列やバイト列をまとめてパスまたはファイル記述子に書き込みます。`flush()`、`flushSync()`、`reopen()`、`end()`、`destroy()` を利用できます。非同期の書き込み中に `flushSync()` を呼ぶと、後からキューに入ったデータだけが書き込まれ、順序が入れ替わることがあります。保留中の書き込みも待つには `flush(callback)` を使ってください。リクエストを終了する前に `end()` を呼び、`close` イベントを待ってください。フラッシュ後も Worker の一時ファイルは永続化されません。
- `ReadableStreamTee(stream, true)` は 2 本目のストリーム用にチャンクを複製します。フラグを省略すると実行環境の `tee()` を使います。Web ストリームと Blob の追加機能は Node.js 互換性のない Worker でも利用できます。

### ZIP アーカイブと圧縮

Worker とその依存パッケージで `node:zlib`、`node:zlib/iter`、`node:stream/iter` を利用できます。`node:` を省いた `zlib`、`zlib/iter`、`stream/iter` も対象です。静的な `import`、文字列リテラルによる動的な `import()`、CommonJS の `require()` に対応し、追加のインストールは不要です。

```js
import { bytes, text } from 'node:stream/iter';
import { createZipArchive, ZipBuffer, ZipEntry } from 'node:zlib';

const data = new TextEncoder().encode('hello');
const entry = await ZipEntry.create('note.txt', data);
const archive = await bytes(createZipArchive([entry]));
const note = new ZipBuffer(archive).get('note.txt');
const message = await text(note.contentIterator({ maxSize: 1024 }));
```

[Node.js の実験的な ZIP API](https://nodejs.org/docs/latest-v26.x/api/zlib.html#class-zlibzipbuffer) で、単一ディスクの ZIP と ZIP64 を読み書きできます。無圧縮、raw DEFLATE、Zstandard、ディレクトリー、シンボリックリンク、コメント、Unix パーミッションに対応します。メモリー上での編集には `ZipBuffer` を使います。`createZipArchiveSync()` はチャンクのイテレーターを返します。`createZipArchive()` は読み取りストリームを返し、`ZipEntry.createStream()` で作った使い切りのエントリーも受け取れます。圧縮関数の `unzip()` は gzip と zlib 形式のストリームを展開します。

- `ZipFile` と `zipFiles()` は実行環境の `node:fs` を使います。ファイルシステムを利用できる互換日付で `nodejs_compat` を有効にしてください。`2025-10-01` で動作を確認しています。Worker では `/tmp` 以下に書き込めます。ファイルの直接編集は途中で失敗すると元に戻せません。別のファイルに書き出す場合は `compact()` を使います。メモリー上の ZIP 操作には互換フラグは不要です。
- エントリー名は Node.js と同じ順序で判定します。有効な Info-ZIP Unicode Path を優先し、UTF-8 フラグがある場合とバイト列が有効な UTF-8 の場合は UTF-8、それ以外は CP437 として読みます。元のバイト列は `nameBuffer` で取得できます。
- `content()` と `contentSync()` は既定で CRC-32 を検証します。外部から受け取った ZIP には `maxSize` で展開後のサイズ上限を指定してください。バッファーの上限の初期値は 256 MiB です。`getMaxZipContentSize()` と `setMaxZipContentSize()` で扱う既定値は同一の isolate 内で共有されます。イテレーターの上限は個別に指定し、最後まで読み込んで検証結果を確認してください。エントリー名やリンク先をパスとして使う前に検証してください。暗号化されたエントリーの展開や分割アーカイブには対応していません。

#### 実行環境の選択

- ネイティブ zlib が有効な場合は workerd の圧縮処理、ストリーム、Buffer、ファイルシステムを利用し、不足する ZIP、CRC-32C、イテレーターの API を補います。
- [Worker の自動判定](#worker-の自動判定)では zlib の有無を個別に確認します。ネイティブ zlib には Node.js 互換性に加え、`2024-09-23` 以降の互換日付か `nodejs_zlib` が必要です。`no_nodejs_zlib` が指定されている場合は JavaScript 実装を使います。`2026-08-04` 以降は workerd の両方の Node.js 互換モードが既定で有効です。それぞれの無効化フラグを考慮します。
- `nodeCompat: false` の場合や Node.js 互換性を確認できない場合は、Worker 向けに同梱の JavaScript 実装を使います。Upwind では既定で Edge ルートに適用し、通常の Node.js ルートでは組み込み実装を維持します。明示的な外部化、既存の互換実装、プロジェクトのエイリアスを優先します。除外する名前は `exclude: ['node:zlib', 'zlib']` のように個別に指定します。
- どちらの実装も gzip、DEFLATE（zlib 形式と raw 形式）、形式を自動判別する `unzip`、Brotli、Zstandard で同期 API、コールバック、Transform ストリームを使えます。`crc32`、`crc32c`、`codes`、`constants` も提供します。名前付きインポートを使うと、バンドラーが使わないコーデックを除外できます。
- JS 版の Brotli は最初のストリーム末尾で停止します。Zstandard はスキップ可能なフレームを含め、連続するフレームを処理します。`info: true` で `engine.bytesWritten` を参照でき、`rejectGarbageAfterEnd: true` で末尾の余分なデータを拒否できます。`maxOutputLength` は一括処理用です。ストリームでは読み出す側で出力量を制限してください。
- JavaScript 版は Worker のスレッド上で処理します。Brotli と Zstandard の展開、Zstandard の圧縮では入力全体をメモリーに保持します。Zstandard の圧縮で明示的にフラッシュすると、単一フレーム内に非圧縮ブロックを書き出します。このとき、出力済みの入力を保持するのはチェックサムを指定した場合だけです。入力サイズを制限し、一括処理では `maxOutputLength` を指定してください。圧縮後のバイト列は Node.js と異なる場合があります。高度な圧縮パラメーター、ネイティブのフラッシュ動作、処理途中の `params()` による変更が必要な場合は実行環境の公開 API を使います。この場合も Workers では Node.js 内部のハンドルを利用できません。

#### イテレーターで扱うストリーム

```js
import { from, pull, text } from 'node:stream/iter';
import { compressGzip, decompressGzip } from 'node:zlib/iter';

const input = from(['hello', ' world']);
const message = await text(pull(input, compressGzip(), decompressGzip()));
```

- `node:zlib/iter` は gzip、DEFLATE、Brotli、Zstandard の圧縮と展開を行う同期・非同期の変換処理を提供します。同期版は入力全体を読み込んでから出力します。
- `node:stream/iter` は [new-streams](https://www.npmjs.com/package/new-streams) を利用し、バイト列の入出力、`pull` による変換、`push`、双方向通信、複数の読み手への配信、従来のストリームとの相互変換に対応します。読み込み上限は `limit`、非同期処理のキャンセルは `signal` で指定できます。実験的な API のため、バッチの区切りや処理のタイミングは Node.js と異なる場合があります。`push`、`duplex`、`broadcast`、`share` のバッファーは `budget` でバイト数を指定できます。1 回の書き込みでこの目安を超える場合があります。`unbounded` は待機中の非同期書き込みの件数制限を外します。バッファーが満杯なら同期書き込みは `false` を返します。
- レジストリーでは `{ builtins: ['node:zlib', 'node:stream/iter'] }` のようにモジュールごとに選択できます。CLI と `onFinding` は `version: 'builtin'` と置換先の `replacement` を返し、`resolved` は省略します。

### パッケージ内のファイル変換

`phinbel()` または CLI を使えば、次のパッケージにも追加設定なしで対応します。バンドラーが読み込んだ検証済みのファイルだけをメモリー上で書き換えます。インストール済みのファイルや、他のパッケージからの `child_process`、`cpu-features`、`node-gyp-build` の読み込みには影響しません。

| パッケージ             | 検証したバージョン | 処理内容                                                                                                         |
| ---------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `safer-buffer`         | 2.0.0〜2.1.2       | 制限付きの Buffer API を維持し、Node.js の内部 API から文字列長の上限を取得する処理を省きます。                  |
| `ulid`                 | 2.0.0〜2.4.0       | `window` のない Worker では Web Crypto で乱数を取得します。3 系の置換先は上の表に記載しています。                |
| `crypto-random-string` | 1.0.0〜5.0.0       | Node.js 向けの乱数取得に Web Crypto を使い、5.0.0 のブラウザー向けでも非同期 API が Promise を返すようにします。 |
| `bcryptjs`             | 3.0.0〜3.0.3       | ESM 版と UMD 版から Node.js の `crypto` の読み込みを取り除き、同梱の Web Crypto 処理を使います。                 |
| `ssh2`                 | 0.2.1〜2.0.0       | CPU 検出と任意のネイティブアドオンを省き、JavaScript 実装と Poly1305 のアダプターを使います。                    |
| `ssh2-streams`         | 0.0.1〜0.4.10      | ファイル操作の定数を公開 API から取得し、実行時のコード生成を避けます。                                          |
| `ssh2-sftp-client`     | 13.0.1             | ビルド時にパッケージのバージョンを読み取ります。                                                                 |
| `node-liblzma`         | 0.4.1-rc4〜5.2.0   | 同梱の XZ コーデックを使い、既知のラッパーが欠落しているときは旧版の API も提供します。                          |
| `@upstash/qstash`      | 2.11.0〜2.13.0     | 共有 ESM チャンクを含め、ローカル開発サーバー用の `import($("fs"))` などの動的な読み込みを取り除きます。         |

- `safe-buffer` と `safer-buffer` は実行環境の `Buffer` を優先し、使えない場合はアダプター内の互換実装を使います。互換実装と Phinbel が行う文字列変換は Node.js 26.15 に合わせています。16進数は2桁ずつ読み、不完全な組や不正な文字で停止します。緩い検証で Base64 と Base64url をデコードするときは非 ASCII 文字を無視します。実行環境の `Buffer` を直接使う場合、不正入力の処理はその環境に従います。`base64url` の大文字・小文字を区別せず、出力時はパディングを省きます。UTF-8 の先頭の BOM を保持し、途中で切れた文字を Node.js と同様に置換します。`safer-buffer` のルートは `SlowBuffer`、`allocUnsafe`、`allocUnsafeSlow` を公開しません。`buffer` と `node:buffer` の直接読み込みには別の組み込みルールが適用されます。
- `ulid`、`crypto-random-string`、`bcryptjs` は `nodejs_compat` なしで使えます。`bcrypt` を `bcryptjs` に切り替える場合は、利用する API の互換性を確認したうえで `overrides` を指定してください。
- **SSH** には `nodejs_compat` が必要です。`ssh2-sftp-client` 13.0.1 は `const Client = require('ssh2-sftp-client')` で読み込んで `new Client()` で構築できます。ESM のデフォルトエクスポートも使えます。SSH の変更は `node-ssh` が内部で使う `ssh2` にも適用します。`ssh2` 1.0.0〜2.0.0 が圧縮パケットを処理するときに呼び出す zlib の内部 API も置換します。ローカルの Worker でメモリー上のストリームを使い、即時圧縮の `zlib` と認証後に圧縮を始める `zlib@openssh.com` の両方で SFTP 接続を検証しています。認証後のキープアライブには `node:timers` を使います。実際に利用できる接続先と暗号方式は Workers の TCP と暗号 API によります。Windows のエージェント用の実行ファイルは起動できません。
- **XZ** は XZ/LZMA2 のバッファー処理、コールバック、ストリームに対応します。インストール済みの Node.js 向けラッパーは `Buffer` と Node.js のストリームを使うため `nodejs_compat` が必要です。上記の12リリースで JavaScript ラッパーが欠けている場合は、同梱のバッファーとストリームを使う互換 API に置き換えるため、互換フラグなしでも動作します。3.0.0 以降のブラウザー向け、`/inline`、`/wasm` では互換フラグなしで Promise と Web Streams が使えます。ブラウザー向けの同期 API は元の仕様どおり例外になります。入力全体をメモリーに保持し、処理の終了時に出力するため、データ量を制限してください。展開時の `memlimit` は辞書と出力サイズの両方に適用します。ネイティブの並列処理、独自のフィルター列、WASM のポインターや独自ローダーは使えません。
- **QStash** はメッセージの送信、検証、Worker からの開発サーバーの疎通確認を維持します。開発サーバーのバイナリーは Worker から起動できないため、別途起動してください。

`phinbel/core` と `phinbel` は、エントリー置換用の `rules` とファイル変換用の `sourceRules` を公開します。独自に組み込む場合は、読み込んだファイルを `createResolver().transform(absoluteFile, code)` に渡します。変更があるときは変換後のソース、ないときは `undefined` を返します。ファイル変換時の CLI と `onFinding` の報告は `action: "replace"` で、`importer` と `resolved` は同じファイルになり、`replacement` は付きません。変換を無効にするにはパッケージ名を `exclude` に指定します。登録済みの npm 公開版は `pnpm run test:releases` で検証できます。

## 設定ファイルを使う場合

組み込みルールだけを使う場合は設定不要です。置換先や除外対象を変更する場合は、プロジェクト直下に `phinbel.config.ts` を置くと CLI、各バンドラー、Upwind で設定を共有できます。

```ts
import { defineConfig } from 'phinbel';

export default defineConfig({
  exclude: ['bufferutil'],
  overrides: { 'legacy-library': './src/worker-adapter.js' },
});
```

[unconfig](https://github.com/antfu-collective/unconfig) で `phinbel.config.ts`、`.mts`、`.cts`、`.js`、`.mjs`、`.cjs`、`.json`、従来の `phinbel.json` の順に探し、最初の1ファイルを読み込みます。JS・TS の設定は `--dry-run` でも実行するため、信頼できるファイルを使い、同期的な設定オブジェクトをエクスポートしてください。`defineConfig` は省略でき、`phinbel/config` からも読み込めます。

検索先は CLI の作業ディレクトリー、Vite のルート、webpack・Rspack の `context`、esbuild の `absWorkingDir`、Next.js のアプリディレクトリーです。ほかのホストでは作業ディレクトリーを使います。設定ファイル内の相対 `root` はそのファイルの場所を基準に解決します。CLI の `--config`、バンドラーの `configFile` でファイルを指定できます。`configFile: false` で自動読み込みを無効にできます。プラグイン引数を優先し、`overrides` はキーごとに上書きし、配列は入れ替えます。

`safe` は検証済みルールと明示的な置換を適用します。`strict` は既知の非互換が残ると失敗します。`audit` は置換前の依存関係を調査します。`exclude`、`overrides`、選択したレジストリーの順で優先します。ファイルパスに `#` が含まれていても置換できます。置換先にリソースクエリやフラグメントは指定できません。別パッケージへの置換は API の互換性を確認の上で指定してください。

CLI では Workers 向けのエントリーを持たないパッケージも `overrides` で置換できます。元のファイルを特定できない場合は、JSON の `resolved` が省略され、`version` が `unknown` になります。esbuild、webpack、Rspack では、同じファイルから同じパッケージを `import` と `require` の両方で読み込んでも、それぞれの条件に合わせて置換先を選択します。置換先に `main` と `module` のみが定義されているときは、`require` で `main`、`import` で `module` を優先します。読み込み方法が分からない場合は `import`、`require` の順に試します。

## Compatibility Registry の切り替え

設定を省略すると、CLI・各バンドラー・Upwind は組み込みの `defaultRegistry` を使います。独自のルールを共有する場合は `phinbel.config.ts` に `registry` を設定します。プラグインに `phinbel({ registry })` と直接渡すこともできます。次の例では架空のパッケージを使っています。

```ts
// phinbel.config.ts
import { defineConfig } from 'phinbel/config';
import { defineRegistry } from 'phinbel/registry';

export default defineConfig({
  registry: defineRegistry({
    rules: [
      {
        name: 'portable-driver',
        version: '1.0.0',
        entry: 'dist/native.cjs',
        replacement: 'dist/worker.mjs',
        reason: 'Use the portable driver instead of the native binding.',
      },
    ],
    unsupported: { 'native-only': 'Requires a native addon.' },
  }),
});
```

独自のレジストリーを指定すると、組み込みのレジストリー全体が入れ替わり、省略した項目は空になります。組み込みルールを残して追加する場合は `phinbel/registry` から `defaultRegistry` をインポートし、`defineRegistry({ ...defaultRegistry, rules: [...defaultRegistry.rules, myRule] })` と書きます。共有パッケージからオブジェクトを読み込む方法や、同じ構造の JSON も使えます。`defineRegistry` はデータを検証し、変更できないコピーを返します。型は `CompatibilityRegistry` と `CompatibilityRule` を公開しています。

- パッケージ名、バージョン、エントリーは完全一致で指定します。両方のパスは同じパッケージ内の相対パスで、区切りは `/` です。`./`、`..`、glob、クエリは使えません。グローバルの `Buffer` が必要な場合は `needsBuffer: true` を指定します。独自のルールは対象の Worker で動作を確認してください。
- `builtins` では `["ssh2", "@upstash/qstash", "node:zlib"]` のように名前でソース変換や組み込みモジュールのアダプターを選べます。すべて残す場合は上の例のように `...defaultRegistry` を指定します。同梱の互換パッケージやアダプターのルールは、内容を変えずに JSON で受け渡すこともできます。
- `unsupported` には、すべてのバージョンを非対応とするパッケージ名と理由を指定します。名前・バージョン・エントリーが同じルールの重複や、同じバージョンで置換を連鎖させるルール、同一パッケージを `rules` と `unsupported` の両方に登録するとエラーになります。
- `registry: false` で自動置換と非対応パッケージの検出を無効化できます。`exclude` と `overrides` は引き続き有効です。別のパッケージを使う場合は `overrides` を指定して `phinbel add` で追加します。レジストリーが選ぶのはインストール済みのファイルだけです。

`check`、`build`、`add` の実行時だけ切り替える場合は、設定ファイルより優先される `--registry` を使います。レジストリーのオブジェクトを直接記述した JSON ファイルを作業ディレクトリー基準で指定します。`default` は組み込みに戻し、`none` は無効にします。npm の接続先には影響しません。

```sh
pnpm exec phinbel check --registry ./workers.json --strict
pnpm exec phinbel build src/worker.ts -o dist/worker.mjs --registry default
pnpm exec phinbel check --registry none --json
```

## バンドラー

Worker 向けのビルドに `phinbel()` を追加します。バンドラーごとにインポート先を変えるだけで、オプションなしで使えます。

```ts
// vite.config.ts
import { cloudflare } from '@cloudflare/vite-plugin';
import phinbel from 'phinbel/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [phinbel(), cloudflare()],
});
```

`phinbel/vite`、`phinbel/rollup`、`phinbel/rolldown`、`phinbel/esbuild`、`phinbel/webpack`、`phinbel/rspack`、`phinbel/rsbuild` からデフォルトまたは名前付きの `phinbel` を読み込めます。従来の `phinbel.vite()` なども引き続き使えます。Rollup では node-resolve と commonjs の前に置きます。Vite ではビルド時のサーバー環境に適用し、必要に応じて `environments` で対象を絞れます。

ネイティブの `node:` モジュールを読み込む場合は、ES モジュール形式で出力してください。Rollup と Rolldown では `output.format: 'es'` を使います。どちらも読み込み先の解決後に出力形式を決めるため、互換実装だけを使う IIFE では `nodeCompat: false` を指定してください。esbuild と Vite で IIFE 出力だと分かる場合は、Node 互換を明示的に有効にしても互換実装を選びます。webpack、Rspack、Rsbuild では、プロジェクトの設定から v1 の Worker と判定できる場合、`nodeCompat: true` を指定しても互換実装を選びます。v1 では `process.getBuiltinModule` が使えないためです。

## Next.js と Upwind

`phinbel/upwind` の `phinbel()` は `UpwindPlugin` を返します。既存のアダプターの `plugins` に追加するか、Next.js アプリに次のファイルを作成してください。ビルド完了処理と成果物の生成は Upwind が担当します。

[Upwind 0.11.0](https://github.com/arkorlab/upwind/releases/tag/v0.11.0) 以降の 0.x 系と、Next.js 16.2 以降の 16.x 系に対応しています。Next.js アプリに [Phinbel をインストール](#試す)してから、次のアダプターを追加します。他のバンドラーだけで使う場合は Upwind のインストールは不要です。

```sh
pnpm add -D @stayingupwind/adapter@0.11.0
```

公開前のビルドを使っていた場合は、先に `pnpm-workspace.yaml` の `overrides` から `@stayingupwind/core` と `@stayingupwind/runtime` のローカル指定を削除してください。上のコマンドでアダプターの参照もローカルの tarball から公開版に切り替わります。`plugins: [phinbel()]` の設定はそのまま使えます。

```js
// adapter.mjs
import { createAdapter } from '@stayingupwind/adapter';
import phinbel from 'phinbel/upwind';

export default createAdapter({ plugins: [phinbel()] });
```

Next.js の `adapterPath` にこのファイルを指定し、`pnpm exec next build` または `pnpm exec next build --webpack` を実行します。

```js
// next.config.mjs
import { createRequire } from 'node:module';

export default {
  adapterPath: createRequire(import.meta.url).resolve('./adapter.mjs'),
};
```

**移行方法**　`withPhinbel(upwind, options)` または `phinbel(options)(upwind)` を使っていた場合は、`plugins` 配列に `phinbel(options)` を追加します。`phinbel/upwind/adapter` は廃止しました。ほかのアダプター設定は `createAdapter` にそのまま渡せます。

Upwind は登録順にプラグインを実行します。Phinbel が依存先を切り替えるのは Cloudflare 向けの本番サーバービルドだけです。開発時、ブラウザー向け、Node 向けのビルドには適用しません。既定では Upwind の `projectDir` を基準に `phinbel.config.ts` と置換先を解決します。例えば `pnpm exec next build apps/web` では `apps/web` が基準です。設定ファイルは省略でき、`phinbel({ mode: 'strict' })` などの引数が優先されます。

Turbopack では `bigint-buffer` と `@trufflesuite/bigint-buffer` を `transpilePackages` に自動追加せずに処理します。一部の版が継承する TypeScript 設定ファイルはパッケージに含まれません。プロジェクト側の明示的な指定は維持されるため、`gts/tsconfig-google.json` が見つからない場合はこの2パッケージをリストから外してください。

Turbopack は React Server と Edge ランタイム用のエントリーも判定し、元のモジュール形式に合わせて ESM または CommonJS で置換先を読み込みます。上書きの対象は Turbopack が解決できる JavaScript または TypeScript のパッケージルートで、JSX と TSX にも対応します。明示的な置換は Upwind の既定の外部化設定に優先します。アプリや先に実行するプラグインが `serverExternalPackages` に指定したパッケージを置換する場合は、その指定を外してください。外部化された親パッケージは必要に応じて `transpilePackages` に追加してください。

Turbopack と webpack は、先頭に `'use client'` があるパッケージのエントリーを置換せず、React がクライアントコンポーネントとして認識できるようにします。App Router でクライアントコンポーネントをサーバー描画するときも、その依存関係をブラウザー側と同じに保ちます。同じライブラリーをサーバーコンポーネントから読み込む場合は置換します。webpack は SSR レイヤー、Turbopack は Next.js が提供する `server-only` の解決結果を使って判定するため、`server-only` の別名設定を変更しないでください。Pages Router のページで共有されるコードはこの判定の対象外です。

Cache Components が有効なときは、Turbopack が `next-js` 条件で選んだエントリーも置換の対象になります。拡張子が省略されたエントリーには、Next.js の既定の順序かプロジェクトの `turbopack.resolveExtensions` を使います。置換先は引き続き Workers 向けの条件と拡張子の順序で解決します。

**Next.js 16.5.3 で Edge ランタイムを明示する場合**は Turbopack を使ってください。Upwind 0.11.0 と組み合わせて、App Router のルートハンドラーと Pages Router の API ルートの両方をローカルの Worker で実行できました。webpack では Phinbel を使わない構成でも次の2件が再現しました。

- ルートハンドラーだけの App Router 構成では、Next.js 単体でもクライアント参照マニフェストが見つからず、Edge ルートのデータ収集に失敗することがあります。
- Pages Router の Edge API ルートでは、ビルドに成功しても生成された Worker が HTTP 500 を返すことがあります。Upwind と固定の応答を返すだけのハンドラーでも再現しました。

標準のサーバールートはどちらのバンドラーでも動作を確認しています。

[詳しい設定と制約](README.md) · [バンドラー別のテスト](test/bundlers.test.mjs) · [貢献ガイド](CONTRIBUTING.md) · [脆弱性の報告](SECURITY.md)

## リリース

署名付きタグから GitHub Actions がテストとパッケージ作成を行い、承認後に npm へ公開します。0.2.0 以降は npm Trusted Publishing を使います。毎回、公開物と GitHub Actions の来歴証明（provenance）を照合してから、GitHub Release の下書きを作成します。[リリース手順](CONTRIBUTING.md#releasing-phinbel)を参照してください。

## ライセンス

Copyright 2026 Arkor and Contributors.

[MIT ライセンス](LICENSE-MIT) と [Apache ライセンス 2.0](LICENSE-APACHE) のいずれかを選択できます。著作権と商標については [NOTICE](NOTICE) を参照してください。

<sub>開発元 <a href="https://www.arkor.dev/">Arkor</a> およびコントリビューター</sub>
