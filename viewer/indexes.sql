-- 閲覧サイト用の索引。何度流しても安全（IF NOT EXISTS）。
--   npx wrangler d1 execute booth-sale --remote --file=indexes.sql
--
-- 収集側の書き込みを増やさないよう、行数の多い prices には足さない
-- （PRIMARY KEY (item_id, seen_at) の索引で、現在価格・最高値・履歴は引ける）。
-- ai も item_id が PRIMARY KEY なので結合用の索引は不要。

-- 人気順 / 新着順を索引順に読み、LIMIT 51 で止められるようにする
CREATE INDEX IF NOT EXISTS view_items_likes ON items (adult, likes DESC);
CREATE INDEX IF NOT EXISTS view_items_new   ON items (adult, first_seen DESC);

-- 分類タブ（ジャンル・部位）での絞り込みと件数集計
CREATE INDEX IF NOT EXISTS view_ai_genre ON ai (genre, fit, q);

-- クエリプランナーに統計を渡す
PRAGMA optimize;
