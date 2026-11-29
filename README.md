# ニコニコ タグ抽選

ニコニコ動画のタグからランダムに1件を選び、その動画に自動転送するCloudflare Workerです。

```text
https://random-niconico-videos.<あなたのサブドメイン>.workers.dev/?tag=音MAD
```

上のURLは公開後の形式の例です。実際のホスト名はCloudflareで公開した際に確認してください。同じ入口のURLを共有すると、アクセスのたびに抽選します。タグを指定せずに開くと入力欄を表示します。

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

このアプリにはコンパイル処理がないため、ビルド時にはテストだけを実行します。Cloudflareがnpm依存関係をインストールします。APIキー、データベース、追加の環境変数は不要です。

4. 表示された `workers.dev` のURLを開き、動作を確認します。共有時は末尾に `?tag=タグ名` を付けます。

Git連携後は、`main` に変更をpushするとCloudflareが自動で再デプロイします。Worker名を変える場合は、Cloudflareの設定と `wrangler.jsonc` の `name` を揃えてください。

### 料金

Workers Freeプランと無料の `workers.dev` サブドメインを使用します。独自ドメインや有料プランの契約は不要です。Freeプランにはアカウント全体で1日10万リクエストなどの上限があり、日次上限を超えるとエラーになります。料金や上限は変更される場合があるため、以下の公式情報も確認してください。

- [Workers料金](https://developers.cloudflare.com/workers/platform/pricing/)
- [Workersの上限](https://developers.cloudflare.com/workers/platform/limits/)
- [Git連携のビルド設定](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)

## ローカルで動かす

Node.js 22.12.0以降（Node.js 24推奨）を使用してください。

```sh
npm ci
npm test
npm run dev
```

表示されたローカルURLにアクセスします。実際のニコニコ検索APIも含めた確認は `npm run test:live` です。これは「カレー」「音MAD」タグで転送先URLを生成し、結果を表示します。

Git連携を使わず手動で公開する場合は、次のコマンドを使用します。

```sh
npx wrangler login
npm run deploy
```

## 抽選方法と制約

- 公式の[スナップショット検索API](https://site.nicovideo.jp/search-api-docs/snapshot.html)でタグを完全一致検索します。
- 総件数の範囲から均等にランダムな整数を1つ選び、その位置の動画を取得します。
- 検索位置の上限に対応するため、10万件を超える場合は投稿日時で範囲を分割します。各範囲の件数に応じて抽選するため、期間ごとの動画数の違いで偏りません。
- 動画への転送はキャッシュしないHTTP 302レスポンスです。
- 対象は検索インデックスに載っている動画です。公式仕様では毎日午前5時に更新され、投稿直後の動画や最新のタグ変更には反映の遅れがあります。取得した動画がその後削除・非公開になっている場合もあります。
- この実装では、二重引用符・制御文字を含むタグと200文字を超えるタグには対応していません。
- 抽選中に検索件数の不一致を検出した場合、投稿日時が欠けている場合、分割回数の上限に達した場合は、対象を切り捨てずにエラーとして中止します。
- 通常は2回の検索API呼び出しで抽選します。10万件を超えるタグでは追加の呼び出しが発生します。大量の連続アクセスは避けてください。

## ファイル

- `cloudflare-example/worker.mjs`: 入力画面、抽選、転送処理。Cloudflareのコード編集画面に直接貼り付けることもできます。
- `cloudflare-example/verify.mjs`: 抽選範囲・10万件前後の境界・エラー時の動作の確認。
- `wrangler.jsonc`: Cloudflare Workersの公開設定。
- `package.json` / `package-lock.json`: 開発・テスト・デプロイ用のコマンドと依存関係。
