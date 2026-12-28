# Phinbel

Phinbel は、Cloudflare Workers 向けのビルド時に npm パッケージの互換実装を選ぶツールです。アプリから直接読み込むパッケージと、ライブラリーが内部で読み込む間接依存の両方を処理します。

名前は Arkor のマスコット Oddphin に由来する製品プレフィックス Phin と Babel を組み合わせました。

## 試す

Node.js 24.10 以降でこのリポジトリーを開き、次のコマンドを実行します。

```sh
npm ci --ignore-scripts
npm pack
```

npm 公開前は、利用するアプリ側で `npm install -D /path/to/phinbel-0.1.0.tgz` を実行してください。

```sh
npx phinbel check src/worker.ts --json
npx phinbel build src/worker.ts -o dist/worker.mjs --strict
```

`check` はアプリを実行せずに、置換後の依存関係をメモリー上で解析します。`build` は ES モジュールを生成します。どちらも作業ディレクトリーの設定を自動で読み込みます。`--strict` を指定すると設定ファイルのモードより優先されます。CLI は `events` などの組み込みモジュール名について、インストール済みの互換パッケージと `browser` 設定を先に確認します。既定では明示的な `node:` の読み込みを実行環境に委ねます。デプロイは行いません。

Node.js 互換性のない Worker には `nodeCompat: false` を指定します。使えない Node.js 組み込みモジュールの静的な ES インポートは CLI がビルド時にエラーにします。`require()` や動的な `import()` は呼び出したときに失敗するため、依存ライブラリーがエラーを捕捉して JavaScript 実装に切り替えられます。

ビルドの失敗で依存経路を取得できなかった場合、CLI は必要に応じてメモリー上で再解析します。エラーと警告には初回の結果を使います。

## 置換先の依存関係を追加する

たとえば、間接依存も含めて `bcrypt` を `bcryptjs` に置換する場合は、使用する API の互換性を確認した上で、`phinbel.config.ts` に次の設定を書きます。

```ts
import { defineConfig } from 'phinbel';

export default defineConfig({ overrides: { bcrypt: 'bcryptjs' } });
```

```sh
npx phinbel add --dry-run --json
npx phinbel add
```

`add` はエントリーファイルを必要とせず、`audit` モードでも `exclude` を除くすべての `overrides` を調べます。`@scope/shim/worker` からは `@scope/shim` を抽出します。ローカルの JS・TS アダプターは実行せず、静的に特定できるインポートをたどります。ディレクトリーを指定した場合は、Workers 向けの `import` と `require` の両方のエントリーを調べます。実行時に名前が決まる依存関係は対象外です。組み込みルールは元のパッケージに同梱された実装を使うため、追加は不要です。

まず `--dry-run` でパッケージ名を確認してください。`--json` では追加予定の `packages`、実際に追加した `added`、追加を省いた `skipped`、エラーの `errors` を確認できます。`--dry-run` なしの `add` だけがパッケージマネージャーを呼び出し、`root`（既定は作業ディレクトリー）の `package.json` の `dependencies` とロックファイルを更新します。`devDependencies` にだけある場合はバージョン指定を保って移動し、既存の通常依存、任意依存、ピア依存は維持します。

別の設定ファイルは `--config path/to/file.ts` で指定できます。パッケージマネージャーは対象ディレクトリーから親に向かって `packageManager` とロックファイルを探して判定し、見つからない場合は npm を使います。`--package-manager` で `npm`、`pnpm`、`yarn`、`bun` のいずれかを明示できます。新規パッケージのバージョンはパッケージマネージャーが選択します。インストール時のライフサイクルスクリプトは無効にします。

## 置換の範囲

バンドラーが実際に解決したパッケージの名前、バージョン、エントリーを照合します。同じ名前の異なるバージョンが混在しても個別に判定します。

| 対象                              | エントリー          | 同梱の JavaScript 実装 |
| --------------------------------- | ------------------- | ---------------------- |
| `fast-crc32c@2.0.0`               | `loader.js`         | `impls/js_crc32c.js`   |
| `@chainsafe/fast-crc32c@4.2.0`    | `loader.js`         | `impls/js_crc32c.js`   |
| `bufferutil@4.3.0`                | `index.js`          | `fallback.js`          |
| `@audc/bufferutil@4.1.0-ac.2`     | `index.js`          | `fallback.js`          |
| `utf-8-validate@6.2.0`            | `index.js`          | `fallback.js`          |
| `crc-universal@1.0.5`             | `index.js`          | `fallback.js`          |
| `crc32-universal@1.0.1`           | `index.js`          | `crc32.js`             |
| `keccak@3.0.4`                    | `index.js`          | `js.js`                |
| `@vekexasia/bigint-buffer2@1.1.1` | `dist/node.cjs.js`  | `dist/browser.cjs.js`  |
| `@vekexasia/bigint-buffer2@1.1.1` | `dist/node.esm.mjs` | `dist/browser.esm.mjs` |

`@vekexasia/bigint-buffer2` では CommonJS と ESM のそれぞれに対応する実装を選びます。`browser` 設定や条件付きエクスポートによってバンドラーがすでに表の JavaScript 実装を選んでいる場合は、そのまま使います。

`fast-crc32c`、`@chainsafe/fast-crc32c`、`keccak` にはグローバルの `Buffer` が必要です。`keccak` では、`readable-stream` が使う Node.js 組み込みモジュールもバンドラーで解決できるようにしてください。これらのパッケージは互換性日付を 2025-10-01 とし、`nodejs_compat` を有効にしてテストしています。Node.js 互換機能を使わない場合は `nodeCompat: false` を指定します。バンドラーが JavaScript 実装を直接選んだ場合も、Phinbel は `Buffer` が必要なことを報告します。Workers 側の設定は変更しません。

`bcrypt`、`better-sqlite3`、`sharp` は要確認として報告します。未登録のパッケージはそのまま通します。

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

`safe` は検証済みルールと明示的な置換を適用します。`strict` は既知の非互換が残ると失敗します。`audit` は置換前の依存関係を調査します。`exclude`、`overrides`、組み込みルールの順で優先します。ファイルパスに `#` が含まれていても置換できます。置換先にリソースクエリやフラグメントは指定できません。別パッケージへの置換は API の互換性を確認の上で指定してください。

CLI では Workers 向けのエントリーを持たないパッケージも `overrides` で置換できます。元のファイルを特定できない場合は、JSON の `resolved` が省略され、`version` が `unknown` になります。esbuild、webpack、Rspack では、同じファイルから同じパッケージを `import` と `require` の両方で読み込んでも、それぞれの条件に合わせて置換先を選択します。置換先に `main` と `module` のみが定義されているときは、`require` で `main`、`import` で `module` を優先します。読み込み方法が分からない場合は `import`、`require` の順に試します。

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

## Next.js と Upwind

Phinbel は Upwind の依存解決だけを拡張し、ビルド完了処理と成果物の生成は Upwind に委ねます。Next.js 16 のアプリに `@stayingupwind/adapter@0.10.0` をインストールしてください。Upwind のプラグイン API が提供されるまでは、同梱のアダプター経由で接続できます。

```js
// next.config.mjs
import { createRequire } from 'node:module';

export default {
  adapterPath: createRequire(import.meta.url).resolve('phinbel/upwind/adapter'),
};
```

**移行時の変更点**　従来 `adapterPath` に指定していた `phinbel/upwind` はプラグインの入口になりました。上記の `phinbel/upwind/adapter` に変更してください。Upwind インスタンスをカスタマイズする場合は、`adapterPath` に自分の `adapter.mjs` を指定し、次のように適用します。

```js
// adapter.mjs
import upwind from '@stayingupwind/adapter';
import phinbel from 'phinbel/upwind';

export default phinbel()(upwind);
```

`withPhinbel(upwind, options)` も引き続き使えます。ワークスペースから `next build apps/web` を実行した場合は、`apps/web` から設定を読み込み、既定では同じ場所を基準に置換先を解決します。

Cloudflare 向けの本番サーバービルドで Next.js Adapter API の `modifyConfig` を拡張し、成果物の生成は Upwind に委ねます。Turbopack は React Server と Edge ランタイム用のエントリーも判定し、元のモジュール形式に合わせて ESM または CommonJS で置換先を読み込みます。上書きの対象は Turbopack が解決できる JavaScript または TypeScript のパッケージルートで、JSX と TSX にも対応します。明示的な置換は Upwind の既定の外部化設定に優先します。アプリ側で `serverExternalPackages` に指定したパッケージを置換する場合は、その指定を外してください。外部化された親パッケージは必要に応じて `transpilePackages` に追加してください。

Turbopack と webpack は、先頭に `'use client'` があるパッケージのエントリーを置換せず、React がクライアントコンポーネントとして認識できるようにします。App Router でクライアントコンポーネントをサーバー描画するときも、その依存関係をブラウザー側と同じに保ちます。同じライブラリーをサーバーコンポーネントから読み込む場合は置換します。webpack は SSR レイヤー、Turbopack は Next.js が提供する `server-only` の解決結果を使って判定するため、`server-only` の別名設定を変更しないでください。Pages Router のページで共有されるコードはこの判定の対象外です。

Cache Components が有効なときは、Turbopack が `next-js` 条件で選んだエントリーも置換の対象になります。拡張子が省略されたエントリーには、Next.js の既定の順序かプロジェクトの `turbopack.resolveExtensions` を使います。置換先は引き続き Workers 向けの条件と拡張子の順序で解決します。

Next.js 16.5.3 の Edge ランタイムでは、Turbopack の App Router と webpack の Pages Router API ルートで置換を検証しています。ルートハンドラーだけの App Router 構成で `next build --webpack` を使うと、クライアント参照マニフェストが見つからず Edge ルートのビルドに失敗することがあります。Next.js 単体でも再現したため、この構成では Turbopack を使ってください。

[詳しい設定と制約](README.md) · [バンドラー別のテスト](test/bundlers.test.mjs) · [貢献ガイド](CONTRIBUTING.md) · [脆弱性の報告](SECURITY.md)

## ライセンス

Copyright 2026 Arkor and Contributors.

[MIT ライセンス](LICENSE-MIT) と [Apache ライセンス 2.0](LICENSE-APACHE) のいずれかを選択できます。著作権と商標については [NOTICE](NOTICE) を参照してください。

<sub>開発元 <a href="https://www.arkor.dev/">Arkor</a> およびコントリビューター</sub>
