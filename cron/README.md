# Cloudflare から毎時実行する（cron/）

GitHub Actions の `schedule` は混雑時に遅れたり飛ばされたりします。
このリポジトリでも 1 時間ごとの設定なのに、実際は 1 日 2〜4 回しか動いていませんでした。
そこで Cloudflare Workers の Cron Trigger から毎時 17 分（UTC）に `update-feed` を起動します。

- 直近 40 分以内に `update-feed` が動いていたら（または実行中・待機中なら）起動しません
- 起動に失敗したら最大 3 回まで再試行します
- GitHub 側の `schedule` は予備として 3 時間ごとに残しています

## 1. GitHub のトークンを作る
1. GitHub → 右上アイコン → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token
2. Token name：`vrc-feed-cron` など。Expiration：好きな期間（切れたら作り直して手順 3 をやり直す）
3. Repository access：**Only select repositories** → `vrc-dashboard-feed`
4. Permissions → Repository permissions → **Actions：Read and write**（Metadata：Read-only は自動で付きます）
5. Generate token → 表示された `github_pat_...` をコピー

## 2. Worker を作る（かんたん：Cloudflare の画面だけでやる方法）
1. https://dash.cloudflare.com にログイン → 左メニュー「Workers & Pages」→「作成」→「Hello World から始める」
2. 名前を `vrc-feed-cron` にして「デプロイ」
3. 「コードを編集」→ 中身を全部消して `cron/worker.js` の中身を貼り付け →「デプロイ」
4. Worker の「設定」→「変数とシークレット」→「追加」→ 種類「シークレット」、名前 `GITHUB_TOKEN`、値に手順 1 のトークン →「デプロイ」
5. 同じ「設定」→「トリガーイベント」→「イベントを追加」→「Cron トリガー」→ Cron 式 `17 * * * *` →「追加」

この方法なら手順 3（下）は不要です。

## 2'. Worker をデプロイする（コマンドでやる方法）
Node.js が入っている PC で、このリポジトリの `cron` フォルダに移動して実行します。

```sh
cd cron
npx wrangler login            # ブラウザで Cloudflare にログイン（viewer をデプロイした時と同じアカウント）
npx wrangler deploy
```

## 3. トークンを登録する
```sh
npx wrangler secret put GITHUB_TOKEN
# 聞かれたら手順 1 でコピーしたトークンを貼り付けて Enter
```

## 4. 動いているか確認する
- Cloudflare ダッシュボード → Workers & Pages → `vrc-feed-cron` → Settings → Trigger events に `17 * * * *` があること
- 同じ画面の Logs（Observability）で「update-feed を起動しました」または「スキップ」が出ていること
- GitHub の Actions タブに `workflow_dispatch` の実行が毎時並んでいくこと

手元ですぐ試すとき：
```sh
npx wrangler dev --test-scheduled
# 別のターミナルで
curl "http://localhost:8787/__scheduled?cron=17+*+*+*+*"
```
（`.dev.vars` に `GITHUB_TOKEN=...` を書いておく。このファイルはコミットしない）

## うまく動かない時
- ログに `401`：トークンが間違い・期限切れ → 作り直して手順 3
- ログに `403` / `404`：トークンの対象リポジトリか Actions 権限が足りない
- ログに `422`：`GITHUB_REF`（ブランチ名）か `WORKFLOW_FILE` が違う（wrangler.toml の `[vars]`）
