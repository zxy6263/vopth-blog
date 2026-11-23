/**
 * 生活数据（手表健康数据）
 * ===========================================================================
 *
 *  为什么需要
 *    手表每天的心率 / 步数 / 血氧 / 睡眠，想在自己的站上给几个朋友看。
 *    数据由手表上的自写应用（BlueOS）定时 POST 过来。
 *
 *  为什么用 D1 而不是 KV
 *    和 visits.js 同样的理由：KV 免费版每天只有 1000 次写，
 *    而浏览量计数已经占着它。D1 是每天 10 万行写入，而且能按范围查询
 *    （"最近 7 天的趋势"这种 KV 做不了）。
 *
 *  为什么按 (date, hour) 做主键
 *    手表端每次上报都带 date + hour，同一个小时内重复报会走 upsert 覆盖。
 *    好处：
 *      · 手表补报 / 重发不会产生重复行
 *      · 定时任务漏了几次也没关系，下次覆盖同一格
 *      · 不用在手表上做本地缓存和去重
 *
 *  鉴权
 *    两条端点都用 header `X-Ingest-Token`，对比 env.LIFE_INGEST_TOKEN。
 *    为什么不用 query 参数：query 会进 Cloudflare 的访问日志和 Referer，
 *    而这个 token 能写数据，不该出现在日志里。
 *
 *  和 /api/views 的区别
 *    /api/views 是给所有访客用的公开计数；这里的数据是私人的。
 *    所以读接口也要求 token（站主自己验证用），将来给朋友看要另走 Cloudflare Access。
 */

// 一小时内同一条记录最多长这样
const METRIC_FIELDS = ['heart_rate', 'steps', 'spo2', 'sleep', 'stress'];

// _raw 是联调期保留的原始结构，截断防止有人塞几 MB 进来把表撑大
const MAX_RAW = 4000;

// device 标识同样截断
const MAX_DEVICE = 40;

let schemaReady = false;

/**
 * 建表。幂等，失败不抛异常（下次调用再试）。
 */
async function ensureSchema(db) {
  if (schemaReady) return;
  try {
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS life_daily (
           date         TEXT    NOT NULL,
           hour         INTEGER NOT NULL,
           collected_at TEXT,
           device       TEXT,
           heart_rate   REAL,
           steps        REAL,
           spo2         REAL,
           sleep        REAL,
           stress       REAL,
           raw_json     TEXT,
           updated_at   TEXT    NOT NULL,
           PRIMARY KEY (date, hour)
         )`
      )
      .run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_life_date ON life_daily(date)').run();
    schemaReady = true;
  } catch (e) {
    // 建表失败就让调用方拿到错误，不要吞掉 —— 否则会以为写成功了
    throw e;
  }
}

/** 常量时间比较（长度先比，避免早退泄露前缀） */
function safeEqual(a, b) {
  const x = String(a == null ? '' : a);
  const y = String(b == null ? '' : b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

/**
 * 校验 token。返回 null 表示通过，否则返回一个 Response。
 *
 * ⚠️ 两侧都 trim。
 * 为什么：`wrangler secret put` 只认 stdin，而在 Windows 上用
 * `"值" | npx wrangler secret put NAME` 会把 `\r\n` 一起写进去 ——
 * secret 里就多了两个不可见字符，客户端怎么发都不匹配，
 * 而报错信息是「token 不符」，看起来像客户端错了。这个坑排查过一次。
 *
 * 失败时把长度打进日志（不打值）—— 长度不同基本就是空白/拼写问题，
 * 长度相同才是值本身不对。这比只报「不符」好定位得多。
 */
export function requireToken(request, env) {
  const expected = String(env.LIFE_INGEST_TOKEN || '').trim();

  if (!expected) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: 'LIFE_INGEST_TOKEN 没有配置',
        hint: 'npx wrangler secret put LIFE_INGEST_TOKEN'
      }),
      { status: 500, headers: { 'content-type': 'application/json; charset=utf-8' } }
    );
  }

  const got = String(request.headers.get('X-Ingest-Token') || '').trim();

  if (!safeEqual(got, expected)) {
    console.log(
      '[life] token 不符 gotLen=' + got.length + ' expLen=' + expected.length +
      (got.length === expected.length ? '（长度相同 → 值不对）' : '（长度不同 → 可能有空白或拼写问题）')
    );
    return new Response(
      JSON.stringify({ ok: false, error: 'token 不符' }),
      { status: 401, headers: { 'content-type': 'application/json; charset=utf-8' } }
    );
  }
  return null;
}

function cleanMetrics(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const k of METRIC_FIELDS) {
    const v = input[k];
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    } else if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      if (Number.isFinite(n)) out[k] = n;
    }
  }
  return out;
}

/**
 * 写入一条上报。
 * payload: { date, hour, collected_at, device, metrics, _raw }
 */
export async function ingestLife(env, payload) {
  const db = env.VISITS;
  await ensureSchema(db);

  const date = String(payload && payload.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { ok: false, status: 400, error: 'date 必须是 YYYY-MM-DD' };
  }

  const hour = Number(payload && payload.hour);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    return { ok: false, status: 400, error: 'hour 必须是 0-23 的整数' };
  }

  const metrics = cleanMetrics(payload && payload.metrics);
  if (Object.keys(metrics).length === 0) {
    // 空上报不算错 —— 模拟器没有传感器，手表刚装上也可能是空。
    // 但也不写库，免得产生一行全 NULL 的记录。
    return {
      ok: true,
      status: 200,
      stored: false,
      reason: 'metrics 为空，未写库',
      date: date,
      hour: hour
    };
  }

  const device = String(payload && payload.device || '').slice(0, MAX_DEVICE) || null;
  const collectedAt = String(payload && payload.collected_at || '').slice(0, 40) || null;

  let raw = payload && payload._raw;
  let rawJson = null;
  if (raw !== undefined && raw !== null) {
    try {
      rawJson = JSON.stringify(raw).slice(0, MAX_RAW);
    } catch (e) {
      rawJson = null;
    }
  }

  const now = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO life_daily
         (date, hour, collected_at, device, heart_rate, steps, spo2, sleep, stress, raw_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(date, hour) DO UPDATE SET
         collected_at = excluded.collected_at,
         device       = excluded.device,
         heart_rate   = COALESCE(excluded.heart_rate, life_daily.heart_rate),
         steps        = COALESCE(excluded.steps,      life_daily.steps),
         spo2         = COALESCE(excluded.spo2,       life_daily.spo2),
         sleep        = COALESCE(excluded.sleep,      life_daily.sleep),
         stress       = COALESCE(excluded.stress,     life_daily.stress),
         raw_json     = excluded.raw_json,
         updated_at   = excluded.updated_at`
    )
    .bind(
      date,
      hour,
      collectedAt,
      device,
      metrics.heart_rate === undefined ? null : metrics.heart_rate,
      metrics.steps === undefined ? null : metrics.steps,
      metrics.spo2 === undefined ? null : metrics.spo2,
      metrics.sleep === undefined ? null : metrics.sleep,
      metrics.stress === undefined ? null : metrics.stress,
      rawJson,
      now
    )
    .run();

  return {
    ok: true,
    status: 200,
    stored: true,
    date: date,
    hour: hour,
    metrics: metrics
  };
}

/**
 * 查某一天的数据（给站主验证用，也给将来的朋友页用）。
 * date 不传就用 UTC 当天 —— 注意 Worker 的时区是 UTC，
 * 北京时间要 +8，所以调用方最好显式传 date。
 */
export async function queryLifeDay(env, date) {
  const db = env.VISITS;
  await ensureSchema(db);

  const d = String(date || '').trim() ||
    new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
    return { ok: false, status: 400, error: 'date 必须是 YYYY-MM-DD' };
  }

  const rows = await db
    .prepare(
      `SELECT date, hour, collected_at, device,
              heart_rate, steps, spo2, sleep, stress, updated_at
         FROM life_daily
        WHERE date = ?
        ORDER BY hour ASC
        LIMIT 24`
    )
    .bind(d)
    .all();

  const list = (rows && rows.results) || [];

  // 顺便算个当日汇总：心率均值 / 最大步数 / 血氧均值
  // 手表报的是「当日累计」（步数）和「当日统计」（心率等），
  // 所以步数取最大值（最新一次），心率/血氧取均值。
  const nums = (k) => list.map((r) => r[k]).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const avg = (arr) => (arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : null);
  const max = (arr) => (arr.length ? Math.max.apply(null, arr) : null);

  const hr = nums('heart_rate');
  const spo2 = nums('spo2');
  const steps = nums('steps');

  return {
    ok: true,
    status: 200,
    date: d,
    hours: list.length,
    summary: {
      heart_rate_avg: avg(hr),
      heart_rate_max: max(hr),
      spo2_avg: avg(spo2),
      steps_latest: max(steps),
      last_update: list.length ? list[list.length - 1].updated_at : null
    },
    rows: list
  };
}
