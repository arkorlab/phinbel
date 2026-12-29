# Phinbel

Phinbel は、Cloudflare Workers 向けのビルド時に npm パッケージの互換実装を選ぶツールです。アプリから直接読み込むパッケージと、ライブラリーが内部で読み込む間接依存の両方を処理します。

名前は Arkor のマスコット Oddphin に由来する製品プレフィックス Phin と Babel を組み合わせました。

## 試す

Node.js 24.10 以降と pnpm 12.18.0 を用意し、リポジトリーのルートで次のコマンドを実行します。`pnpm pack` は自動で `pnpm run build` を実行し、アーカイブを作成します。

```sh
pnpm install --frozen-lockfile
pnpm pack
```

npm 公開前は、利用するアプリ側で `pnpm add -D --ignore-scripts /path/to/phinbel-0.1.0.tgz` を実行してください。このコマンドではインストール時のスクリプトを実行しません。esbuild は対応するプラットフォームのバイナリーをオプションの依存パッケージから読み込めます。

```sh
pnpm exec phinbel check src/worker.ts --json
pnpm exec phinbel build src/worker.ts -o dist/worker.mjs --strict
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
pnpm exec phinbel add --dry-run --json
pnpm exec phinbel add
```

`add` はエントリーファイルを必要とせず、`audit` モードでも `exclude` を除くすべての `overrides` を調べます。`@scope/shim/worker` からは `@scope/shim` を抽出します。ローカルの JS・TS アダプターは実行せず、静的に特定できるインポートをたどります。ディレクトリーを指定した場合は、Workers 向けの `import` と `require` の両方のエントリーを調べます。実行時に名前が決まる依存関係は対象外です。組み込みルールは元のパッケージに同梱された実装を使うため、追加は不要です。

まず `--dry-run` でパッケージ名を確認してください。`--json` では追加予定の `packages`、実際に追加した `added`、追加を省いた `skipped`、エラーの `errors` を確認できます。`--dry-run` なしの `add` だけがパッケージマネージャーを呼び出し、`root`（既定は作業ディレクトリー）の `package.json` の `dependencies` とロックファイルを更新します。`devDependencies` にだけある場合はバージョン指定を保って移動し、既存の通常依存、任意依存、ピア依存は維持します。

別の設定ファイルは `--config path/to/file.ts` で指定できます。パッケージマネージャーは対象ディレクトリーから親に向かって `packageManager`、ロックファイル、`pnpm-workspace.yaml` を探して判定し、見つからない場合は pnpm を使います。`--package-manager` で `pnpm`、`npm`、`yarn`、`bun` のいずれかを明示できます。新規パッケージのバージョンはパッケージマネージャーが選択します。インストール時のライフサイクルスクリプトは無効にします。

## 置換の範囲

| 対象                 | 選択する実装              |
| -------------------- | ------------------------- |
| fast-crc32c@2.0.0    | 同梱の impls/js_crc32c.js |
| bufferutil@4.3.0     | 同梱の fallback.js        |
| utf-8-validate@6.2.0 | 同梱の fallback.js        |

バンドラーが実際に解決したパッケージの名前、バージョン、エントリーを照合します。同じ名前の異なるバージョンが混在しても個別に判定します。fast-crc32c にはグローバルの Buffer が必要です。`nodeCompat` は実行環境の互換設定を伝えるための値です。Workers 側の設定は変更しません。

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

独自のレジストリーを指定すると、組み込みの `rules` と `unsupported` の両方が入れ替わり、省略した項目は空になります。組み込みルールを残して追加する場合は `phinbel/registry` から `defaultRegistry` をインポートし、`defineRegistry({ ...defaultRegistry, rules: [...defaultRegistry.rules, myRule] })` と書きます。共有パッケージからオブジェクトを読み込む方法や、同じ構造の JSON も使えます。`defineRegistry` はデータを検証し、変更できないコピーを返します。型は `CompatibilityRegistry` と `CompatibilityRule` を公開しています。

- パッケージ名、バージョン、エントリーは完全一致で指定します。両方のパスは同じパッケージ内の相対パスで、区切りは `/` です。`./`、`..`、glob、クエリは使えません。グローバルの `Buffer` が必要な場合は `needsBuffer: true` を指定します。独自のルールは対象の Worker で動作を確認してください。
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

## Next.js と Upwind

`phinbel/upwind` の `phinbel()` は `UpwindPlugin` を返します。既存のアダプターの `plugins` に追加するか、Next.js アプリに次のファイルを作成してください。ビルド完了処理と成果物の生成は Upwind が担当します。

**[Upwind #955](https://github.com/arkorlab/upwind/pull/955) のプラグイン API が必要です。** npm で公開済みの `@stayingupwind/adapter@0.10.0` は `plugins` を無視するため、#955 を含むビルドを使ってください。Phinbel では[マージ時のコミット](https://github.com/arkorlab/upwind/commit/73825c9bf6370dedd27b5c8fb846803f04280c42)で検証しています。

公開前に試すには、まず Upwind のリポジトリーで `pnpm install --frozen-lockfile` を実行してください。次に、[Upwind のパッケージ作成例](https://github.com/arkorlab/upwind/blob/73825c9bf6370dedd27b5c8fb846803f04280c42/.github/workflows/ci.yaml#L271-L277)に従って、同じコミットで adapter、core、runtime の各パッケージに対して `pnpm pack` を実行します。アプリのルートに `adapter.tgz`、`core.tgz`、`runtime.tgz` を置き、`package.json` の `devDependencies` に `"@stayingupwind/adapter": "file:./adapter.tgz"` を追加します。`pnpm-workspace.yaml` に次の設定を追加し、`pnpm install` でロックファイルを更新してください。

```yaml
overrides:
  '@stayingupwind/core': file:./core.tgz
  '@stayingupwind/runtime': file:./runtime.tgz
```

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

Turbopack は React Server と Edge ランタイム用のエントリーも判定し、元のモジュール形式に合わせて ESM または CommonJS で置換先を読み込みます。上書きの対象は Turbopack が解決できる JavaScript または TypeScript のパッケージルートで、JSX と TSX にも対応します。明示的な置換は Upwind の既定の外部化設定に優先します。アプリや先に実行するプラグインが `serverExternalPackages` に指定したパッケージを置換する場合は、その指定を外してください。外部化された親パッケージは必要に応じて `transpilePackages` に追加してください。

Turbopack と webpack は、先頭に `'use client'` があるパッケージのエントリーを置換せず、React がクライアントコンポーネントとして認識できるようにします。App Router でクライアントコンポーネントをサーバー描画するときも、その依存関係をブラウザー側と同じに保ちます。同じライブラリーをサーバーコンポーネントから読み込む場合は置換します。webpack は SSR レイヤー、Turbopack は Next.js が提供する `server-only` の解決結果を使って判定するため、`server-only` の別名設定を変更しないでください。Pages Router のページで共有されるコードはこの判定の対象外です。

Cache Components が有効なときは、Turbopack が `next-js` 条件で選んだエントリーも置換の対象になります。拡張子が省略されたエントリーには、Next.js の既定の順序かプロジェクトの `turbopack.resolveExtensions` を使います。置換先は引き続き Workers 向けの条件と拡張子の順序で解決します。

Next.js 16.5.3 の Edge ランタイムでは、Turbopack の App Router と webpack の Pages Router API ルートで置換を検証しています。ルートハンドラーだけの App Router 構成で `pnpm exec next build --webpack` を使うと、クライアント参照マニフェストが見つからず Edge ルートのビルドに失敗することがあります。Next.js 単体でも再現したため、この構成では Turbopack を使ってください。

[詳しい設定と制約](README.md) · [バンドラー別のテスト](test/bundlers.test.mjs) · [貢献ガイド](CONTRIBUTING.md) · [脆弱性の報告](SECURITY.md)

## リリース

署名付きタグから GitHub Actions がテストとパッケージ作成を行い、承認後に npm へ公開します。初回の `0.1.0` は名前の登録に一時トークンを使い、以降は Trusted Publishing で認証します。初回から毎回、公開物と GitHub Actions の来歴証明（provenance）を照合してから、GitHub Release の下書きを作成します。[初回設定とリリース手順](CONTRIBUTING.md#releasing-phinbel)を参照してください。

## ライセンス

Copyright 2026 Arkor and Contributors.

[MIT ライセンス](LICENSE-MIT) と [Apache ライセンス 2.0](LICENSE-APACHE) のいずれかを選択できます。著作権と商標については [NOTICE](NOTICE) を参照してください。

<sub>開発元 <a href="https://www.arkor.dev/">Arkor</a> およびコントリビューター</sub>
