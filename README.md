# ニコニコ タグ抽選

ニコニコ動画のタグからランダムに1件を選び、その動画に自動転送するCloudflare Workerです。

```text
https://random-niconico-videos.<あなたのサブドメイン>.workers.dev/?tag=音MAD
```

上のURLは公開後の形式の例です。実際のホスト名はCloudflareで公開した際に確認してください。同じ入口のURLを共有すると、アクセスのたびに抽選します。運営案内を表示し、動画が決まってから3秒後にニコニコへ移動します。

タグを指定せずに開くと入力欄を表示します。「ランダムに開く」を押すと、その下にサムネイル・タイトル・再生数・コメント数・マイリスト数・いいね数・投稿日時・動画の長さを表示します。カードを押すとニコニコの動画へ移動します。「もう一度抽選する」で画面を移動せずに候補を引き直せます。抽選中の連打は受け付けず、エラー時は前の候補を残して案内を表示します。JavaScriptが無効の場合も、フォーム送信後のページに候補を表示し、自動転送はしません。

Xで共有するときはタグ名をURLエンコードします。「音MAD」は `?tag=%E9%9F%B3MAD` です。変換するのはタグ名だけです。

## CloudflareとGitHubを連携して公開

1. [Cloudflareのダッシュボード](https://dash.cloudflare.com/)で **Workers & Pages → Create application** を開きます。
2. GitHubからのインポートを選び、このリポジトリ `tmk0310/random-niconico-videos` を選択します。GitHub連携の認可画面が出たら、このリポジトリへのアクセスを許可します。
3. 次の設定で公開します。

| 項目 | 設定 |
| --- | --- |
| Worker名 | `random-niconico-videos` |
| 本番ブランチ | `main` |
| ルートディレクトリ | リポジトリのルート `/` |
| ビルドコマンド | `npm test` |
| デプロイコマンド | `npx wrangler deploy` |

ビルド時にはテストを実行し、デプロイ時にWranglerがソースをまとめます。Cloudflareがnpm依存関係をインストールします。APIキーや追加の環境変数は不要です。

APIの接続間隔と休止状態を全利用者で共有するため、SQLiteバックエンドのDurable Objectを1つ使用します。バインディングと作成設定は `wrangler.jsonc` に含まれ、初回デプロイ時に適用されます。管理画面で手動追加する必要はありません。設定や状態保存が利用できないときは、API呼び出しを停止します。

4. 表示された `workers.dev` のURLを開き、動作を確認します。共有時は末尾に `?tag=タグ名` を付けます。

Git連携後は、`main` に変更をpushするとCloudflareが自動で再デプロイします。Worker名を変える場合は、Cloudflareの設定と `wrangler.jsonc` の `name` を揃えてください。

### 料金

Workers Freeプランと無料の `workers.dev` サブドメインを使用します。独自ドメインや有料プランの契約は不要です。Freeプランにはアカウント全体で1日10万リクエストなどの上限があり、日次上限を超えるとエラーになります。料金や上限は変更される場合があるため、以下の公式情報も確認してください。

SQLiteバックエンドのDurable ObjectsもWorkers Freeで利用できます。Durable Objectsのリクエスト・稼働時間・保存データの読み書きにも無料枠があるため、「1日10万回抽選できる」という意味ではありません。無料枠の範囲で運用し、上限超過時は処理を停止します。

- [Workers料金](https://developers.cloudflare.com/workers/platform/pricing/)
- [Workersの上限](https://developers.cloudflare.com/workers/platform/limits/)
- [Durable Objectsの料金・無料枠](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [Git連携のビルド設定](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)

## ローカルで動かす

Node.js 22.12.0以降（Node.js 24推奨）を使用してください。

```sh
npm ci
npm test
npm run dev
```

表示されたローカルURLにアクセスします。ローカル開発で抽選を実行すると本物のAPIに接続するため、大量のテストに利用しないでください。本番とローカルの待機状態は別管理です。

外部APIに接続せず、実際のworkerd・SQLite保存・Durable Object間通信を確認する結合テストは `npm run test:runtime` です。

公開済みアプリの動作確認は、PowerShellで次のように実行できます。

```powershell
$env:TEST_BASE_URL = 'https://実際の公開ホスト名.workers.dev/'
npm run test:live
```

「カレー」「音MAD」で公開済みWorkerを通して確認します。APIを直接呼ばないため、本番の共有管理による待機・休止を迂回しません。503などのエラーを受けた場合、このテストも自動再試行しません。

Git連携を使わず手動で公開する場合は、次のコマンドを使用します。

```sh
npx wrangler login
npm run deploy
```

## 抽選方法と制約

- 公式の[スナップショット検索API](https://site.nicovideo.jp/search-api-docs/snapshot.html)でタグを完全一致検索します。
- 総件数の範囲から均等にランダムな整数を1つ選び、その位置の動画を取得します。
- 検索位置の上限に対応するため、10万件を超える場合は投稿日時で範囲を分割します。各範囲の件数に応じて抽選するため、期間ごとの動画数の違いで偏りません。
- 抽選結果はキャッシュしないHTMLページです。ルートの入力画面では候補を表示し、動画を開くか再抽選するかを選べます。共有用の `?tag=タグ名` URLでは、運営責任の案内と手動で開くリンクを表示し、3秒後にニコニコへ自動移動します。
- 動画情報は抽選時のAPI応答から取得し、追加のAPI呼び出しは行いません。再生数などは検索インデックス時点の値です。情報が欠けている項目は「—」や「不明」などを表示します。
- 対象は検索インデックスに載っている動画です。公式仕様では毎日午前5時に更新され、投稿直後の動画や最新のタグ変更には反映の遅れがあります。取得した動画がその後削除・非公開になっている場合もあります。
- この実装では、二重引用符・バックスラッシュ・制御文字を含むタグと200文字を超えるタグには対応していません。
- 抽選中に検索件数の不一致を検出した場合、投稿日時が欠けている場合、分割回数の上限に達した場合は、対象を切り捨てずにエラーとして中止します。
- 通常は2回の検索API呼び出しで抽選します。10万件を超えるタグでは追加の呼び出しが発生します。大量の連続アクセスは避けてください。

## APIの利用条件への対応

- 全利用者・タグ・アクセス元地域で1つの共有管理を使用し、同時に複数の抽選を処理しません。ほかの抽選中は429を返し、APIへ接続しません。
- 連続リクエストの間には、直前のAPI応答時間以上（最低1秒）の待機時間を設けます。最後の呼び出しと次の利用者の最初の呼び出しの間にも適用します。
- APIが503・429を返した場合や通信に失敗した場合、全タグのAPI利用を最低5分間休止します。上流の `Retry-After` がそれより長ければ、長い方を守ります。
- 休止状態はSQLiteバックエンドのDurable Objectに保存し、再起動・再デプロイ後も保持します。呼び出し中に停止して結果が不明な場合も、安全側に休止します。自動再試行はしません。
- 各画面と `/about` に、制作者自身が制作・運営し責任を負う非公式・非営利サービスである旨を表示します。タグ指定URLから直接開いた場合も表示します。
- 広告・課金・アフィリエイトによる収益化は行いません。ニコニコ検索APIの営利利用は禁止されています。改変して運営する場合も、[公式APIガイド・利用規約](https://site.nicovideo.jp/search-api-docs/snapshot.html)を確認してください。
- 保存するのはAPIの待機状態のみです。本アプリでは利用者のIPアドレス、閲覧履歴、動画一覧を蓄積しません。Cloudflare側で処理されるアクセス情報については同社の規約・プライバシーポリシーが適用されます。

この対応は確認した利用条件を実装へ反映するもので、運営元による承認や、将来の仕様・規約変更を含めた適合を保証するものではありません。

## ファイル

- `cloudflare-example/worker.mjs`: Cloudflare Workers・Durable Objectの入口。
- `cloudflare-example/app.mjs`: 入力画面、運営案内、共有管理、転送処理。
- `cloudflare-example/draw-client.mjs`: 入力画面での抽選・候補表示・再抽選処理。
- `cloudflare-example/api-client.mjs`: 待機時間、永続化、障害後の休止処理。
- `cloudflare-example/random.mjs`: 全範囲からのランダム選択と投稿日時による分割。
- `cloudflare-example/verify.mjs`: 抽選範囲・待機・休止・同時利用・運営表示などのテスト。
- `cloudflare-example/verify-runtime.mjs`: workerdとSQLiteを使う結合テスト。
- `wrangler.jsonc`: Cloudflare Workersの公開設定。
- `package.json` / `package-lock.json`: 開発・テスト・デプロイ用のコマンドと依存関係。
