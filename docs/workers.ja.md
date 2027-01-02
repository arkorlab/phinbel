# Workers 向けの対応範囲と制約

[English](workers.md) · [インストール](../README.ja.md#試す) · [ルールの切り替え](../README.ja.md#compatibility-registry-の切り替え)

Phinbel は Worker のビルド時に、**インストール済みのバージョンと実際に選択されたファイル** を照合します。ファイル自体は書き換えません。間接依存だけが変わることもあります。`phinbel check --json` で適用理由と依存経路を確認できます。ビルドが成功しても、使いたい API が実行できるかは別途確認してください。

## 一つの操作を試す

ソースから作成した Phinbel とアプリの依存パッケージをインストールします。たとえば `better-sqlite3@13.2.0` を使う場合は、次の内容を `src/worker.mjs` に保存します。

```js
import Database from 'better-sqlite3';

export default {
  fetch(request) {
    const db = new Database(':memory:');
    try {
      const input = new URL(request.url).searchParams.get('name') ?? 'Worker';
      const row = db.prepare('select upper(?) as name').get(input);
      return Response.json(row);
    } finally {
      db.close();
    }
  },
};
```

出力先には空のディレクトリーを使ってください。以下の `wrangler.jsonc` は CLI が生成するエントリーと、同じディレクトリーに出力される Wasm を読み込みます。検証に使った互換性日付 `2026-12-17` は Node.js 互換機能が既定で有効です。古い日付では `nodejs_compat` の指定や組み込み API ごとの対応が必要になる場合があります。Phinbel は実行時のフラグを変更しません。

```json
{
  "name": "phinbel-worker",
  "main": "compiled/worker.mjs",
  "compatibility_date": "2026-12-17",
  "no_bundle": true,
  "find_additional_modules": true,
  "rules": [{ "type": "CompiledWasm", "globs": ["**/*.wasm"], "fallthrough": false }]
}
```

```sh
pnpm exec phinbel check src/worker.mjs --strict --json
pnpm exec phinbel build src/worker.mjs -o compiled/worker.mjs --strict
pnpm exec wrangler deploy --dry-run --outdir .worker-check
pnpm exec wrangler dev --local
```

`/?name=cloud` にアクセスすると `{"name":"CLOUD"}` が返ります。ドライランでは公開せずに配布ファイルを確認できます。古いモジュールが混入しないよう、`compiled/` には今回のビルド結果だけを置きます。

この例を `2026-08-04` より前の[互換性日付](https://developers.cloudflare.com/workers/configuration/compatibility-flags/)で使う場合は `nodejs_compat` を指定してください。古い日付では、Node.js のモジュールによって追加のフラグが必要です。

Phinbel が組み込む WebP コーデックは新旧どちらのモジュールレジストリーでも動作します。`import.meta.url` がない場合、CLI が静的に取り込んだ Wasm とジョブファイルの URL は `file:///bundle/` を基準に解決します。`createRequire(import.meta.url)` など、それ以外の参照には `2026-11-17` より前の日付で `new_module_registry` が必要になる場合があります。

### fetch だけを使う Worker で初期化を遅らせる

起動処理が重い場合は、ビルドしたモジュールを最初のリクエストで読み込めます。対象は、デフォルトエクスポートが `fetch` メソッドだけを持つオブジェクトの Worker です。ビルド後に次のファイルを `compiled/entry.mjs` に保存します。

```js
export default {
  async fetch(request, env, ctx) {
    const { default: handler } = await import('./worker.mjs');
    return handler.fetch(request, env, ctx);
  },
};
```

`main` を `compiled/entry.mjs` に変更し、`rules` に `{ "type": "ESModule", "globs": ["**/worker.mjs"], "fallthrough": false }` を追加します。上記の Wasm のルールと `no_bundle`、`find_additional_modules` の指定は維持します。ドライランに JS ファイルが両方と必要な Wasm が含まれることを確認し、初回と 2 回目以降のリクエストを試してください。

初期化にかかる CPU 時間も最初のリクエストに算入されます。モジュールは isolate ごとにキャッシュされるため、リクエスト固有のデータや I/O オブジェクトをモジュールのトップレベルに保持しないでください。この例では名前付きエクスポート、クラス、定期実行、キューの処理を引き継げません。

## 実行できる操作の例

同じライブラリーでも、ここに挙げた範囲を超える API には Node.js や OS 固有の機能が必要な場合があります。利用するバージョン、引数、戻り値を個別に確認してください。

| 分野                 | 対応する操作と制約                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 動的コード生成       | 対象のスキーマ検証、シリアライズ、構文解析、テンプレート処理には JavaScript インタープリターを使います。信頼できるスキーマ、テンプレート、ヘルパー、生成コードだけを渡してください。グローバルの `eval` や `Function` は変更しません。                                                                                                                                                                                                                                                                                                                                                                                     |
| 読み込みとビルド     | 対象のローダーは Worker のファイルシステムで依存先を解決します。明示的なローダー登録は現在の処理内で有効です。esbuild、SWC、Lightning CSS、RE2、Rollup、Tree-sitter は組み込んだエンジンで対象の変換を行います。TypeScript 7 の単一ファイル処理には同梱の TypeScript 6 JavaScript 版を使います。常駐サーバーは起動しません。                                                                                                                                                                                                                                                                                               |
| SQL                  | `better-sqlite3`、`sqlite3`、libSQL のローカル操作では、メモリー上または一時ファイルの SQLite を使います。パラメーター、コールバック、トランザクションは対応メソッドを確認してください。ネイティブ拡張、暗号化データベース、レプリケーションには対応しません。Prisma Client はビルド前に生成します。                                                                                                                                                                                                                                                                                                                       |
| その他のデータベース | PGlite は PostgreSQL の Wasm 版を使い、初期バッファーを縮小して拡張を同梱します。DuckDB は同期 Wasm エンジンを使用します。Node 向けアダプターは基本型の Arrow 列とパラメーター付きクエリーを扱います。Level と LMDB は独自スナップショットを使う一時ストアで、ネイティブ形式の既存ファイルは開けません。Polars は基本型の列の即時処理と集計に対応します。                                                                                                                                                                                                                                                                  |
| ファイル             | `/bundle` は読み取り専用、`/tmp` はリクエストごとの一時領域です。監視にはポーリングを使い、処理後に閉じます。`fs-ext` を直接読み込むモジュールから開いた、パスが変わらないファイルの `flock` に対応します。同一処理内で共有・排他ロックを調整し、同期処理の競合には `EAGAIN` を返します。リクエストをまたぐロック、`fcntl`、`seek`、`statVFS` は扱えません。                                                                                                                                                                                                                                                               |
| 画像・文書           | `sharp` は PNG、JPEG、静止画 WebP、画素バッファーを扱い、リサイズ、切り抜き、90 度単位の回転、JPEG の EXIF による向きの補正、反転、アルファ、グレースケール、`/tmp` への画像保存に対応します。イメージの上限は 8,388,608 画素です。WebP の Wasm ファイルも合わせて配置します。Canvas と resvg は CPU で描画します。CanvasKit の Wasm ヒープは 8 MiB から必要に応じて拡張します。使用後は描画面を解放してください。PDFium はテキスト抽出とページの画像化に使います。Office、Parquet、SVG、HTML、XML は一部の読み書きや整形に対応します。出力は libvips、ImageMagick、Poppler、ネイティブ XML 処理系と異なる場合があります。 |
| 言語・機械学習       | 日本語の分かち書きは軽量版 IPADIC を使います。Tesseract は Wasm と英語データ、または手元の学習データを使います。ONNX と TensorFlow.js は CPU 実行です。モデル、中間データ、入力を含めたメモリー使用量を確認してください。GPU、独自のネイティブ演算子、外部 OCR サービスは使いません。                                                                                                                                                                                                                                                                                                                                      |
| アーカイブ・メディア | 対象のラッパーから 7-Zip、FFmpeg、FFprobe を Worker 内で実行します。入出力をメモリーに保持する場合があります。インストーラーの戻り値は対応ラッパー内のコマンドを識別します。任意の実行ファイル、シェルパイプ、常駐プロセスは使えません。再配布前に各エンジンのライセンスを確認してください。                                                                                                                                                                                                                                                                                                                               |
| サーバー             | サーバーのテスト用クライアントは Worker のローカル HTTP ブリッジを使います。`@grpc/grpc-js` 1.14.7 は TLS なしのループバックにバインドし、バイナリー形式の gRPC-Web で元のハンドラー、シリアライザー、インターセプターを動かします。クライアントの送信データは書き込み終了まで保持されます。同時双方向通信、TCP 待ち受け、TLS、HTTP/2 サーバーは提供しません。                                                                                                                                                                                                                                                             |
| パスワード処理・圧縮 | 対象の bcrypt、Argon2 はライブラリーの形式を維持しながら JavaScript で処理します。圧縮には JavaScript または Wasm を使います。入力サイズや計算コストが Worker の制限に収まるかを確認してください。                                                                                                                                                                                                                                                                                                                                                                                                                         |

### FFmpeg の機能確認とメディア処理

Phinbel のビルド時に、同梱する版の FFmpeg と FFprobe からバージョンと対応形式などの一覧を取得します。`ffmpeg` と `fluent-ffmpeg` が使う決まった引数の問い合わせに限り、この一覧を返します。ほかの引数を指定した場合や、実際にファイルを解析・変換する場合は、処理ごとに独立した Wasm インスタンスを使います。

[画像のメタデータを読み取るテスト](../test/media.test.mjs) では、`ffmpeg@1.1.3` の形式とエンコーダーの問い合わせには Wasm インスタンスを作らず、FFprobe での解析に 1 個使います。インスタンスごとに初期状態で 32 MiB の線形メモリーを確保するため、入力の大きさや同時実行数にも注意が必要です。

### HTTP ルートのテスト

[ローカルでのリクエスト試験](../test/server-entries.test.mjs) では、Fastify 5.12.10 の `app.inject()` でパスパラメーターを検証し、レスポンスのスキーマに含まれる項目だけを返します。`find-my-way` 9.11.0 はホスト名による振り分け、パスのデコード、`compile()` 後のルート追加に対応します。生成コードはインタープリターで実行するため、`compile()` による高速化は期待できません。ルート定義やスキーマには信頼できる入力を使ってください。

### タスク、コマンド、コールバック

- プールやスレッドを使うパッケージは **同じ isolate 内** で協調的にタスクを実行します。CPU の並列化や権限の分離はありません。CLI はエントリーで静的に記述された対象のジョブファイルを取り込めます。動的に計算される任意の読み込み先は解決できません。リクエストを終える前に処理を完了するか閉じてください。
- 対象のコマンド実行ラッパーでは、信頼できる同期スクリプト、`node --version`、`-e`、`-p`、`-c`、ローカルファイル、標準入力を扱えます。`which('node')` が返すことのある `phinbel:/bin/node` はラッパー専用の仮想識別子です。引数、環境変数、出力は呼び出しごとに分かれます。プロセスの隔離、シェル展開、非同期スクリプト、OS の PID は提供しません。`node:child_process` を直接読み込むコードは変更しません。
- Git は isomorphic-git を使い、ローカルリポジトリーの一部の操作に対応します。バージョン確認ではこの実装の版を返します。ホストの Git、SSH エージェント、システム設定、リモート用ヘルパーは使えません。
- `deasync` 0.1.33 は同期で完了するエラーファーストコールバックを扱えます。CLI のエントリー内では、ラッパーのすべての呼び出しを直接追跡できる場合と `deasync.sleep(ms)` に限り、**既存の async 関数** を中断して完了を待てます。待機中にほかの処理も進みます。同期関数や同期・非同期で共有するラッパーではタイマーや I/O を同期的に待てません。ブロックが必要なときは `ENOTSUP` を返します。

### 取得できない指標

Workers はホストの CPU カウンター、物理メモリー量、プロセス一覧を公開しません。`pidusage` は非対応として報告し、厳格モードで検査を止めます。`os-utils` と `systeminformation` は取得できない CPU またはメモリーの照会にエラーを返します。`node-os-utils` は失敗を示すモニター結果を返します。isolate のメモリー上限をホストの実測値には使いません。`@sentry/profiling-node` はサンプリング無効の初期化に対応し、CPU 計測を有効にすると `ENOTSUP` を返します。

Restify 12.1.0 は標準プラグインの初期化時に `pidusage` を読み込みます。Phinbel は CPU 使用率による制限機能からこの依存関係を取り除き、厳格モードでも通常のルートを使えるようにします。`restify.plugins.cpuUsageThrottle()` を呼ぶと `ENOTSUP` が発生します。`pidusage` を直接読み込むと引き続き厳格検査で拒否されます。

## バンドルと検証

CLI は ES モジュールと必要なコンパイル済み `.wasm` を出力します。ほかのバンドラーを使う場合は、`WebAssembly.Module` を読み込める Workers 向けの設定が必要です。esbuild にローダーを明示していればその指定を維持します。CLI による静的なリソース URL やジョブファイルの取り込みは、パッケージ本体の変換とは別の処理です。CLI の結果だけでは Next.js、ブラウザービルド、ほかのバンドラーでの動作は判断できません。

対象アカウントの [Cloudflare の制限](https://developers.cloudflare.com/workers/platform/limits/) を確認してください。検証時点では **非圧縮で 64 MiB**、JavaScript と Wasm を合わせて isolate あたり 128 MB、起動時間は 1 秒が上限です。生成したすべてのモジュールと資産を含めてサイズを確認し、重い処理はハンドラー内に置いてください。入出力のサイズに上限を設け、並行リクエストもテストします。Miniflare でのローカル実行では本番の起動時間、CPU、メモリー、デプロイ可否は保証できません。

[Rolldown と Vite のアダプター](../test/vite-utilities.test.mjs) は Oxc の各エンジンを初回利用時に読み込みます。検証したバージョンでは、構文解析、変換、ファイル解決の各エンジンが初期化時にそれぞれ 64 MiB の Wasm メモリーを確保します。リクエストが終わっても保持されるため、1 つの Worker で使うエンジンは 1 種類に絞ってください。2 種類を読み込むと JavaScript 用のメモリーが残りません。

[テスト](../test) では、生成物、エラー処理、繰り返しのリクエストも確認しています。先に `pnpm run build` を実行してください。[データベース](../test/analytics.test.mjs)、[コマンド](../test/commands.test.mjs)、[コールバック](../test/callbacks.test.mjs)、[gRPC](../test/grpc.test.mjs)、[ファイルロック](../test/flock.test.mjs)、[メディア](../test/media.test.mjs)、[取得できないホスト情報](../test/worker-limits.test.mjs) の実行例があります。
