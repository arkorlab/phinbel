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

`check` はアプリを実行せずに、置換後の依存関係をメモリー上で解析します。`build` は ES モジュールを生成します。どちらも作業ディレクトリーの `phinbel.json` を読み込みます。`--strict` を指定すると設定ファイルのモードより優先されます。CLI は `events` などの組み込みモジュール名について、インストール済みの互換パッケージと `browser` 設定を先に確認します。既定では明示的な `node:` の読み込みを実行環境に委ねます。デプロイは行いません。

Node.js 互換性のない Worker には `nodeCompat: false` を指定します。使えない Node.js 組み込みモジュールの静的な ES インポートは CLI がビルド時にエラーにします。`require()` や動的な `import()` は呼び出したときに失敗するため、依存ライブラリーがエラーを捕捉して JavaScript 実装に切り替えられます。

ビルドの失敗で依存経路を取得できなかった場合、CLI は必要に応じてメモリー上で再解析します。エラーと警告には初回の結果を使います。

## 置換先の依存関係を追加する

たとえば、間接依存も含めて `bcrypt` を `bcryptjs` に置換する場合は、使用する API の互換性を確認した上で、`phinbel.json` に次の設定を書きます。

```json
{ "overrides": { "bcrypt": "bcryptjs" } }
```

```sh
npx phinbel add --dry-run --json
npx phinbel add
```

`add` はエントリーファイルを必要とせず、`audit` モードでも `exclude` を除くすべての `overrides` を調べます。`@scope/shim/worker` からは `@scope/shim` を抽出します。ローカルの JS・TS アダプターは実行せず、静的に特定できるインポートをたどります。ディレクトリーを指定した場合は、Workers 向けの `import` と `require` の両方のエントリーを調べます。実行時に名前が決まる依存関係は対象外です。組み込みルールは元のパッケージに同梱された実装を使うため、追加は不要です。

まず `--dry-run` でパッケージ名を確認してください。`--json` では追加予定の `packages`、実際に追加した `added`、追加を省いた `skipped`、エラーの `errors` を確認できます。`--dry-run` なしの `add` だけがパッケージマネージャーを呼び出し、`root`（既定は作業ディレクトリー）の `package.json` の `dependencies` とロックファイルを更新します。`devDependencies` にだけある場合はバージョン指定を保って移動し、既存の通常依存、任意依存、ピア依存は維持します。

別の設定ファイルは `--config path.json` で指定できます。パッケージマネージャーは対象ディレクトリーから親に向かって `packageManager` とロックファイルを探して判定し、見つからない場合は npm を使います。`--package-manager` で `npm`、`pnpm`、`yarn`、`bun` のいずれかを明示できます。新規パッケージのバージョンはパッケージマネージャーが選択します。インストール時のライフサイクルスクリプトは無効にします。

## 置換の範囲

| 対象                 | 選択する実装              |
| -------------------- | ------------------------- |
| fast-crc32c@2.0.0    | 同梱の impls/js_crc32c.js |
| bufferutil@4.3.0     | 同梱の fallback.js        |
| utf-8-validate@6.2.0 | 同梱の fallback.js        |

バンドラーが実際に解決したパッケージの名前、バージョン、エントリーを照合します。同じ名前の異なるバージョンが混在しても個別に判定します。fast-crc32c にはグローバルの Buffer が必要です。`nodeCompat` は実行環境の互換設定を伝えるための値です。Workers 側の設定は変更しません。

`bcrypt`、`better-sqlite3`、`sharp` は要確認として報告します。未登録のパッケージはそのまま通します。

```json
{
  "mode": "safe",
  "exclude": ["bufferutil"],
  "overrides": { "legacy-library": "./src/worker-adapter.js" }
}
```

`safe` は検証済みルールと明示的な置換を適用します。`strict` は既知の非互換が残ると失敗します。`audit` は置換前の依存関係を調査します。`exclude`、`overrides`、組み込みルールの順で優先します。ファイルパスに `#` が含まれていても置換できます。置換先にリソースクエリやフラグメントは指定できません。別パッケージへの置換は API の互換性を確認の上で指定してください。

CLI では Workers 向けのエントリーを持たないパッケージも `overrides` で置換できます。元のファイルを特定できない場合は、JSON の `resolved` が省略され、`version` が `unknown` になります。esbuild、webpack、Rspack では、同じファイルから同じパッケージを `import` と `require` の両方で読み込んでも、それぞれの条件に合わせて置換先を選択します。置換先に `main` と `module` のみが定義されているときは、`require` で `main`、`import` で `module` を優先します。読み込み方法が分からない場合は `import`、`require` の順に試します。

## バンドラーと Next.js

`import phinbel from 'phinbel'` で読み込み、Worker 向けのビルドに `phinbel.vite()`、`phinbel.rollup()`、`phinbel.rolldown()`、`phinbel.esbuild()`、`phinbel.webpack()`、`phinbel.rspack()` のいずれかを追加します。プラグインには設定を引数で渡します。

Next.js では `@stayingupwind/adapter@0.10.0` をインストールし、次のように指定します。

```js
// next.config.mjs
import { createRequire } from 'node:module';

export default {
  adapterPath: createRequire(import.meta.url).resolve('phinbel/upwind'),
};
```

ワークスペースのルートから `next build apps/web` でビルドする場合も、置換先はアプリのディレクトリーを基準に解決します。別の場所を使うときは `withPhinbel` の `root` に絶対パスを指定します。

Cloudflare 向けの本番サーバービルドで Next.js Adapter API の `modifyConfig` を拡張し、成果物の生成は Upwind に委ねます。Turbopack は React Server と Edge ランタイム用のエントリーも判定し、元のモジュール形式に合わせて ESM または CommonJS で置換先を読み込みます。上書きの対象は Turbopack が解決できる JavaScript または TypeScript のパッケージルートで、JSX と TSX にも対応します。明示的な置換は Upwind の既定の外部化設定に優先します。アプリ側で `serverExternalPackages` に指定したパッケージを置換する場合は、その指定を外してください。外部化された親パッケージは必要に応じて `transpilePackages` に追加してください。

Turbopack と webpack は、先頭に `'use client'` があるパッケージのエントリーを置換せず、React がクライアントコンポーネントとして認識できるようにします。App Router でクライアントコンポーネントをサーバー描画するときも、その依存関係をブラウザー側と同じに保ちます。同じライブラリーをサーバーコンポーネントから読み込む場合は置換します。webpack は SSR レイヤー、Turbopack は Next.js が提供する `server-only` の解決結果を使って判定するため、`server-only` の別名設定を変更しないでください。Pages Router のページで共有されるコードはこの判定の対象外です。

Cache Components が有効なときは、Turbopack が `next-js` 条件で選んだエントリーも置換の対象になります。拡張子が省略されたエントリーには、Next.js の既定の順序かプロジェクトの `turbopack.resolveExtensions` を使います。置換先は引き続き Workers 向けの条件と拡張子の順序で解決します。

Next.js 16.5.3 の Edge ランタイムでは、Turbopack の App Router と webpack の Pages Router API ルートで置換を検証しています。ルートハンドラーだけの App Router 構成で `next build --webpack` を使うと、クライアント参照マニフェストが見つからず Edge ルートのビルドに失敗することがあります。Next.js 単体でも再現したため、この構成では Turbopack を使ってください。

[詳しい設定と制約](README.md) · [バンドラー別のテスト](test/bundlers.test.mjs) · [貢献ガイド](CONTRIBUTING.md) · [脆弱性の報告](SECURITY.md)

## ライセンス

Copyright 2026 Arkor and Contributors.

[MIT ライセンス](LICENSE-MIT) と [Apache ライセンス 2.0](LICENSE-APACHE) のいずれかを選択できます。著作権と商標については [NOTICE](NOTICE) を参照してください。

<sub>開発元 <a href="https://www.arkor.dev/">Arkor</a> およびコントリビューター</sub>
