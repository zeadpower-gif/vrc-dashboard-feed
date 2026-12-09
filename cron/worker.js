// vrc-dashboard-feed を Cloudflare の Cron Trigger から毎時起動する Worker
//
// GitHub Actions の schedule（cron）は混んでいると大きく遅れたり、丸ごと飛ばされたりする
// （実際このリポジトリでは 1 日 24 回のはずが 2〜4 回しか動いていなかった）。
// そこで Cloudflare の Cron で毎時 workflow_dispatch を叩いて、確実に 1 時間ごとに動かす。
//
// 動き
//   1. 直近 SKIP_IF_RECENT_MIN 分以内に update-feed が動いた／動いている／待っているなら何もしない
//   2. そうでなければ workflow_dispatch で起動（失敗したら少し待って最大 3 回まで）

const API = "https://api.github.com";

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(run(env));
  },
  // URL は公開していないが、念のため何も返さない
  async fetch() {
    return new Response("not found", { status: 404 });
  },
};

// Cloudflare の画面に貼り付けて使う時に変数を設定しなくても動くよう、既定値を持っておく
const DEFAULTS = {
  GITHUB_OWNER: "zeadpower-gif",
  GITHUB_REPO: "vrc-dashboard-feed",
  WORKFLOW_FILE: "feed.yml",
  GITHUB_REF: "main",
  SKIP_IF_RECENT_MIN: "40",
};

async function run(rawEnv) {
  const env = { ...DEFAULTS, ...rawEnv };
  if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN が登録されていません（wrangler secret put GITHUB_TOKEN）");
  const base = `${API}/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/actions/workflows/${env.WORKFLOW_FILE}`;

  const recentMin = Number(env.SKIP_IF_RECENT_MIN || 40);
  try {
    const r = await gh(env, `${base}/runs?per_page=5`);
    if (r.ok) {
      const { workflow_runs = [] } = await r.json();
      const now = Date.now();
      const busy = workflow_runs.find(
        (w) => w.status !== "completed" || now - Date.parse(w.created_at) < recentMin * 60_000,
      );
      if (busy) {
        console.log(`スキップ: 直近の実行あり #${busy.run_number} (${busy.event}, ${busy.status}, ${busy.created_at})`);
        return;
      }
    } else {
      console.warn(`実行履歴の取得に失敗 ${r.status}。確認せずに起動します`);
    }
  } catch (e) {
    console.warn("実行履歴の取得に失敗。確認せずに起動します", e);
  }

  for (let i = 1; i <= 3; i++) {
    const r = await gh(env, `${base}/dispatches`, {
      method: "POST",
      body: JSON.stringify({ ref: env.GITHUB_REF || "main" }),
    });
    if (r.status === 204) {
      console.log(`update-feed を起動しました（${i} 回目で成功）`);
      return;
    }
    const text = await r.text();
    console.error(`起動に失敗 ${r.status}: ${text.slice(0, 300)}`);
    if (r.status === 401 || r.status === 403 || r.status === 404 || r.status === 422) break; // トークンや設定の問題は再試行しても直らない
    await new Promise((res) => setTimeout(res, 5000 * i));
  }
  throw new Error("update-feed を起動できませんでした");
}

function gh(env, url, init = {}) {
  return fetch(url, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "vrc-feed-cron",
      ...(init.headers || {}),
    },
  });
}
