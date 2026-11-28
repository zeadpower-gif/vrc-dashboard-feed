// BOOTH VRChat 商品 DB 閲覧サイト API（vrc-dashboard-feed の D1 をそのまま読む）
//   GET /api/items?q=&genre=&fit=&avatar=&minq=&sale=1&sort=likes&page=1
//   GET /api/meta                 … 分類ごとの件数・アバター一覧
//   GET /api/prices/:id           … 価格履歴（変化点のみ）
//
// データの形（schema.sql / classify.py より）
//   ・first_seen / last_seen / seen_at は「分単位のエポック」（fetch.py の epoch_min）
//   ・ai.genre: avatar / outfit / world / gimmick / other
//   ・ai.fit:   body / head / other     ・ai.kind: new / sale     ・ai.q: 1〜5
//   ・ai.avatars: JSON 配列
//
// 読み込み節約
//   ・成人向け(adult != 0)と未判定(ai 無し)は SQL の時点で除外
//   ・COUNT(*) はしない（51 件取って「次があるか」だけ判定）
//   ・並べ替えは索引順で読み LIMIT で止める
//   ・Cache API（5 分）＋ isolate 内メモリの 2 段キャッシュ
//   ・深いページ送りは打ち切り（OFFSET で飛ばした行も読み込みに数えられるため）

const PAGE_SIZE = 50;
const MAX_PAGE = 40;
const TTL = { items: 300, meta: 3600, prices: 1800 };
const GENRES = ["avatar", "outfit", "world", "gimmick", "other"];
const FITS = ["body", "head", "other"];
const SORTS = {
  likes:      "likes DESC, id DESC",
  new:        "first_seen DESC, id DESC",
  quality:    "q DESC, likes DESC, id DESC",
  price_asc:  "price IS NULL, price ASC, likes DESC",
  price_desc: "price IS NULL, price DESC, likes DESC",
  discount:   "off DESC, likes DESC",
};

const mem = new Map(); // key -> { exp, body, ttl }

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    if (request.method !== "GET") return json({ error: "method not allowed" }, 405);

    const route = resolve(url);
    if (!route) return json({ error: "not found" }, 404);

    // 1) isolate 内メモリ
    const hit = mem.get(route.key);
    if (hit && hit.exp > Date.now()) return respond(hit.body, hit.ttl, "MEM");

    // 2) Cache API
    const cache = caches.default;
    const cacheReq = new Request(route.key);
    const cached = await cache.match(cacheReq);
    if (cached) {
      const body = await cached.text();
      remember(route.key, body, route.ttl);
      return respond(body, route.ttl, "HIT");
    }

    // 3) D1
    try {
      const body = JSON.stringify(await route.run(env));
      remember(route.key, body, route.ttl);
      ctx.waitUntil(cache.put(cacheReq, respond(body, route.ttl, "MISS")));
      return respond(body, route.ttl, "MISS");
    } catch (e) {
      console.error(e);
      return json({ error: "database error" }, 500);
    }
  },
};

// ---------- ルーティング（パラメータを正規化してキャッシュのヒット率を上げる） ----------

function resolve(url) {
  const p = url.pathname;
  const origin = url.origin;

  if (p === "/api/items") {
    const sp = url.searchParams;
    const pick = (k, list) => (list.includes(sp.get(k)) ? sp.get(k) : "");
    const params = {
      q: (sp.get("q") || "").trim().slice(0, 50),
      genre: pick("genre", GENRES),
      fit: pick("fit", FITS),
      avatar: (sp.get("avatar") || "").trim().slice(0, 40),
      minq: pick("minq", ["2", "3", "4", "5"]),
      sale: sp.get("sale") === "1" ? "1" : "",
      sort: SORTS[sp.get("sort")] ? sp.get("sort") : "likes",
      page: String(clamp(parseInt(sp.get("page"), 10) || 1, 1, MAX_PAGE)),
    };
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== "")).toString();
    return { key: `${origin}/api/items?${qs}`, ttl: TTL.items, run: (env) => listItems(env, params) };
  }

  if (p === "/api/meta") return { key: `${origin}/api/meta`, ttl: TTL.meta, run: getMeta };

  const m = p.match(/^\/api\/prices\/(\d{1,12})$/);
  if (m) return { key: `${origin}/api/prices/${m[1]}`, ttl: TTL.prices, run: (env) => getPrices(env, m[1]) };
  return null;
}

// ---------- 一覧 ----------

async function listItems(env, prm) {
  const now = nowMin();
  const saleDays = Number(env.SALE_DAYS || 30);
  const salePct = Number(env.SALE_MIN_PCT || 15);
  const where = ["i.adult = 0"];
  const binds = [now - saleDays * 1440];

  if (prm.q) {
    const like = `%${escapeLike(prm.q)}%`;
    where.push(`(i.name LIKE ? ESCAPE '\\' OR i.shop LIKE ? ESCAPE '\\' OR a.sum LIKE ? ESCAPE '\\')`);
    binds.push(like, like, like);
  }
  if (prm.genre) { where.push("a.genre = ?"); binds.push(prm.genre); }
  if (prm.fit)   { where.push("a.fit = ?");   binds.push(prm.fit); }
  if (prm.minq)  { where.push("a.q >= ?");    binds.push(Number(prm.minq)); }
  if (prm.avatar) {
    // JSON 配列の要素一致（"名前" をダブルクォートごと探す）
    where.push(`a.avatars LIKE ? ESCAPE '\\'`);
    binds.push(`%${escapeLike(JSON.stringify(prm.avatar))}%`);
  }

  // セール中 ＝ 直近 SALE_DAYS 日の最高値から SALE_MIN_PCT% 以上安い
  //          または AI が「セール表記あり(kind=sale)」と判定した 14 日以内の新着
  const outer = prm.sale
    ? `WHERE off >= ${salePct} OR (kind = 'sale' AND first_seen >= ${now - 14 * 1440})`
    : "";
  const page = Number(prm.page);
  binds.push(PAGE_SIZE + 1, (page - 1) * PAGE_SIZE);

  // CTE は SQLite が平坦化するので、索引順スキャン＋LIMIT の早期終了が効く
  const sql = `
    WITH base AS (
      SELECT i.id, i.name, i.shop, i.shop_url, i.thumb_url, i.likes, i.price_varies,
             i.first_seen, i.last_seen, a.genre, a.fit, a.kind, a.q, a.sum, a.avatars,
             (SELECT p.price FROM prices p WHERE p.item_id = i.id
               ORDER BY p.seen_at DESC LIMIT 1) AS price,
             (SELECT MAX(p.price) FROM prices p WHERE p.item_id = i.id
               AND p.seen_at >= ?) AS top
      FROM items i
      JOIN ai a ON a.item_id = i.id
      WHERE ${where.join(" AND ")}
    ), calc AS (
      SELECT *, CASE WHEN top > 0 AND price < top
                     THEN CAST(ROUND((1.0 - price * 1.0 / top) * 100) AS INTEGER) ELSE 0 END AS off
      FROM base
    )
    SELECT * FROM calc ${outer}
    ORDER BY ${SORTS[prm.sort]}
    LIMIT ? OFFSET ?`;

  const { results, meta } = await env.DB.prepare(sql).bind(...binds).all();
  const recentSale = now - 14 * 1440;

  return {
    page,
    pageSize: PAGE_SIZE,
    hasNext: results.length > PAGE_SIZE && page < MAX_PAGE,
    rowsRead: meta?.rows_read, // 読み込み量の確認用
    items: results.slice(0, PAGE_SIZE).map((r) => ({
      id: r.id,
      name: r.name,
      shop: r.shop,
      shopUrl: safeUrl(r.shop_url),
      url: `https://booth.pm/ja/items/${r.id}`,
      thumb: safeUrl(r.thumb_url),
      likes: r.likes || 0,
      firstSeen: r.first_seen,
      genre: r.genre,
      fit: r.fit,
      kind: r.kind,
      q: r.q,
      summary: r.sum,
      avatars: parseList(r.avatars),
      price: r.price,
      varies: !!r.price_varies,
      top: r.off > 0 ? r.top : null,
      off: r.off,
      sale: r.off >= salePct || (r.kind === "sale" && r.first_seen >= recentSale),
    })),
  };
}

// ---------- 分類ごとの件数・アバター一覧（1 時間キャッシュ） ----------

async function getMeta(env) {
  const base = "FROM ai a JOIN items i ON i.id = a.item_id WHERE i.adult = 0";
  const [genres, fits, avatarRows] = await env.DB.batch([
    env.DB.prepare(`SELECT a.genre AS name, COUNT(*) AS n ${base} GROUP BY a.genre`),
    env.DB.prepare(`SELECT a.fit AS name, COUNT(*) AS n ${base} AND a.genre = 'outfit' GROUP BY a.fit`),
    env.DB.prepare(`SELECT a.avatars ${base} AND a.avatars IS NOT NULL AND a.avatars NOT IN ('', '[]')`),
  ]);

  const count = new Map();
  for (const row of avatarRows.results) {
    for (const name of parseList(row.avatars)) count.set(name, (count.get(name) || 0) + 1);
  }
  // 見張っているアバター（config.json の notify.targets）を先頭に
  const pinned = String(env.PINNED_AVATARS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const avatars = [
    ...pinned.map((name) => ({ name, n: count.get(name) || 0, pinned: true })),
    ...[...count.entries()]
      .filter(([name, n]) => n >= 2 && !pinned.includes(name))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 150)
      .map(([name, n]) => ({ name, n })),
  ];

  return {
    genres: genres.results,
    fits: fits.results,
    avatars,
    total: genres.results.reduce((s, g) => s + g.n, 0),
    updated: nowMin(),
  };
}

// ---------- 価格履歴 ----------

async function getPrices(env, id) {
  const item = await env.DB.prepare("SELECT id, name FROM items WHERE id = ? AND adult = 0").bind(id).first();
  if (!item) return { id, name: null, points: [] };

  const { results } = await env.DB.prepare(
    "SELECT price, seen_at FROM prices WHERE item_id = ? ORDER BY seen_at ASC"
  ).bind(id).all();

  // 同じ価格が続く行は省き、変化点と最後の観測だけ返す（t は分単位エポック）
  const points = [];
  results.forEach((r, i) => {
    const last = points[points.length - 1];
    if (!last || last.p !== r.price || i === results.length - 1) points.push({ t: r.seen_at, p: r.price });
  });
  return { id: item.id, name: item.name, points };
}

// ---------- 小物 ----------

function respond(body, ttl, status) {
  return new Response(body, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${ttl}`,
      "x-cache": status,
    },
  });
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function remember(key, body, ttl) {
  if (mem.size > 300) mem.delete(mem.keys().next().value);
  mem.set(key, { exp: Date.now() + ttl * 1000, body, ttl });
}

const nowMin = () => Math.floor(Date.now() / 60000);
const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => "\\" + c);
const safeUrl = (u) => (typeof u === "string" && /^https:\/\//.test(u) ? u : null);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function parseList(v) {
  if (!v) return [];
  try {
    const arr = JSON.parse(v);
    if (Array.isArray(arr)) return arr.map((x) => String(x).trim()).filter(Boolean);
  } catch {}
  return String(v).split(/[,、]/).map((x) => x.trim()).filter(Boolean);
}
