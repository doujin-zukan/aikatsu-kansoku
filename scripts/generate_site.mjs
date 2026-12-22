// アイカツ買取＆販売価格観測所 静的生成器
// 構成はラブカ観測所（ホーム/カード一覧/指数/ポートフォリオ）と
// 同型の自前実装。文言・デザインは自作。
// 入力: data/kansoku.db / 出力: site-build/dist/
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const BASE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIST = path.join(BASE, "site-build", "dist");
const SITE = "アイカツ買取＆販売価格観測所";
const ORIGIN = "https://aikatsu.kurousagi-investor.com";
const INDEXNOW_KEY = "a4a4145c13c8d650672b6d3cfd12e74c"; // IndexNow（Bing系への即時通知）用キー。<key>.txt として公開配信する前提の値で秘密情報ではない。

// AdSense差し込み口: 既定値はユニット「rabuka-top」（ラブカと共用）。
// 環境変数 ADSENSE_CODE（head内）/ ADSENSE_SLOT_HTML（main冒頭）で
// 上書き可能。"none" を指定すると無効化できる。
const DEFAULT_ADSENSE_CODE =
  `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-9549524315892885" crossorigin="anonymous"></script>`;
const DEFAULT_ADSENSE_SLOT_HTML =
  `<!-- rabuka-top -->\n<ins class="adsbygoogle" style="display:block" data-ad-client="ca-pub-9549524315892885" data-ad-slot="9533069498" data-ad-format="auto" data-full-width-responsive="true"></ins>\n<script>(adsbygoogle = window.adsbygoogle || []).push({});</script>`;
function adsenseEnv(name, fallback) {
  const v = process.env[name];
  if (v === "none") return "";
  return v || fallback;
}
const ADSENSE_CODE = adsenseEnv("ADSENSE_CODE", DEFAULT_ADSENSE_CODE);
const ADSENSE_SLOT_HTML =
  adsenseEnv("ADSENSE_SLOT_HTML", DEFAULT_ADSENSE_SLOT_HTML);

// 手動広告は1ページ4枠（2026-12-17 社長指示）: top＋mid1/mid2＋bottom。自動広告は維持。
function adSlotDiv(pos) {
  if (!ADSENSE_SLOT_HTML) return "";
  const html = ADSENSE_SLOT_HTML.replace(/<!--[^>]*-->/, `<!-- observatory-${pos} -->`);
  return `<div class="ad-slot ad-slot-${pos}">${html}</div>\n`;
}

// 手動広告4枠（2026-12-17 社長指示「観測所も本家並みに」）:
// main冒頭(top)＋本文中盤2枠(mid1/mid2)＋main末尾(bottom)。
// 中盤はscript外のセクション/表/リストの閉じタグ直後に入れる
// （script内文字列の見出しに当てない。2026-12-13比較ページバグの教訓）。
function withMidAds(body) {
  if (!ADSENSE_SLOT_HTML || body.length < 1800) return body;
  const scriptRanges = [];
  for (const m of body.matchAll(/<script[\s>][\s\S]*?<\/script>/g))
    scriptRanges.push([m.index, m.index + m[0].length]);
  const inScript = (i) => scriptRanges.some(([a, b]) => i >= a && i < b);
  const bounds = [];
  for (const m of body.matchAll(/<\/(?:section|table|ul|details)>|<h2[\s>]|<details[\s>]/g)) {
    const pos = m[0].startsWith("</") ? m.index + m[0].length : m.index;
    if (!inScript(m.index) && pos > body.length * 0.15 &&
        pos < body.length * 0.9) bounds.push(pos);
  }
  if (!bounds.length) return body;
  const pick = (frac) => bounds.reduce((best, b) =>
    Math.abs(b - body.length * frac) < Math.abs(best - body.length * frac)
      ? b : best, bounds[0]);
  const spots = [...new Set([pick(0.38), pick(0.68)])]
    .filter((s) => s > 0).sort((a, b) => b - a);
  let out = body;
  spots.forEach((s, i) => {
    out = out.slice(0, s) + "\n" +
      adSlotDiv(spots.length === 2 && i === 0 ? "mid2" : "mid1") + out.slice(s);
  });
  return out;
}


const SERIES_ORDER = ["encore", "planet", "y2012", "y2014", "y2015",
  "y2016", "stars", "friends", "promo", "set", "high"];
const RARITY_ORDER = ["ER", "SEC", "PR", "CP", "SPR", "JLR", "BFR",
  "LPR", "SR", "UR", "R", "N"];
const INDEX_SIZE = 100; // アイカツ指数の構成銘柄数（フリマ中央値上位）

const db = new DatabaseSync(path.join(BASE, "data", "kansoku.db"),
  { readOnly: true });
const cards = db.prepare("SELECT * FROM cards").all();
const priceRows = db.prepare(
  "SELECT * FROM prices ORDER BY code, source, date").all();
const furimaRows = db.prepare(
  "SELECT * FROM furima_stats ORDER BY code, date").all();
const runs = db.prepare("SELECT * FROM runs ORDER BY date").all();

const today = new Date(Date.now() + 9 * 3600 * 1000)
  .toISOString().slice(0, 10);
const firstDate = runs.length ? runs[0].date : today;

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
              "'": "&#39;" }[c]));
}
function yen(n) {
  return n == null ? "—" : "¥" + n.toLocaleString("ja-JP");
}
function slug(code) {
  const c = byCode.get(code);
  let base = (c.series + "-" + c.card_code +
    (c.rarity ? "-" + c.rarity : "") + (c.parallel ? "-p" : ""))
    .toLowerCase().replace(/\+/g, "plus").replace(/★/g, "star")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (c.variant) {
    base += "-" + crypto.createHash("sha1").update(code)
      .digest("hex").slice(0, 6);
  }
  return base;
}
function raritySlug(r) {
  return r.toLowerCase().replace(/\+/g, "plus").replace(/★/g, "star")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "none";
}
function daysBetween(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}
function addDays(date, n) {
  const d = new Date(Date.parse(date) + n * 86400000);
  return d.toISOString().slice(0, 10);
}
function dateRange(a, b) {
  const out = [];
  for (let d = a; d <= b; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---------- 価格履歴の束ねと派生値 ----------
const byCode = new Map();
for (const c of cards) {
  byCode.set(c.code, {
    ...c,
    hist: { furima: [], fullcomp: [], pricebase: [] },
    fstats: [],
  });
}
for (const p of priceRows) {
  const c = byCode.get(p.code);
  // 価格 NULL の行は「その日付で価格なし（売り切れ等）」への状態
  // 変化の記録として履歴に含める。数値計算側は NULL を「現在価格
  // なし」として扱う（judge/changePct/weightedAvg のガード参照）。
  if (c && c.hist[p.source]) c.hist[p.source].push(p);
}
for (const f of furimaRows) {
  const c = byCode.get(f.code);
  if (c) c.fstats.push(f);
}

function latest(hist) {
  return hist.length ? hist[hist.length - 1] : null;
}
// 変化記録方式のため、任意日の価格は「その日以前の最終記録」で引く
function valueAt(hist, date) {
  let v = null;
  for (const h of hist) {
    if (h.date <= date) v = h.price;
    else break;
  }
  return v;
}
function changePct(hist, days) {
  if (!hist.length) return null;
  const cur = latest(hist).price;
  if (cur == null) return null; // 現在価格なし（売り切れ等）
  const past = valueAt(hist, addDays(today, -days));
  if (past == null || past === 0) return null;
  if (hist[0].date > addDays(today, -days)) return null; // 観測期間不足
  return (cur - past) / past * 100;
}

// トレンド補充専用の変動率（2026-12-10 PDCA）: changePct は観測期間が
// days に満たないと常に null を返すため、週間補充（chg7）は観測開始から
// 7日間一度も効かず、その間は価格変化の記録があってもトレンド欄が
// 「記録され次第表示」のプレースホルダに戻り続けた（社長指摘）。
// 期間不足のときだけ、最初の記録価格（観測開始時点）を基準にした
// 変動率で補う。通常の chg7（カードページの7日変動バッジ等）は
// 従来どおり changePct のまま変えない。
function changePctFill(hist, days) {
  if (!hist.length) return null;
  if (hist[0].date <= addDays(today, -days)) return changePct(hist, days);
  const cur = latest(hist).price;
  if (cur == null) return null; // 現在価格なし（売り切れ等）
  const first = hist.find((h) => h.price != null);
  if (!first || !first.price) return null;
  if (first.date >= latest(hist).date) return null; // 比較できる2時点が無い
  return (cur - first.price) / first.price * 100;
}
function weightedAvg(hist) {
  if (!hist.length) return null;
  let sum = 0, days = 0;
  for (let i = 0; i < hist.length; i++) {
    const end = i + 1 < hist.length ? hist[i + 1].date : today;
    const d = Math.max(1, daysBetween(hist[i].date, end) +
      (i + 1 === hist.length ? 1 : 0));
    if (hist[i].price != null) { // 価格なし期間は加重に含めない
      sum += hist[i].price * d;
      days += d;
    }
  }
  return days ? Math.round(sum / days) : null;
}
// 判定・変動の基準履歴（フリマ相場→買取フルコンプ→買取目安PB）
function baseHist(card) {
  if (card.hist.furima.length) return card.hist.furima;
  if (card.hist.fullcomp.length) return card.hist.fullcomp;
  return card.hist.pricebase;
}
function baseSrc(card) {
  if (card.hist.furima.length) return "furima";
  if (card.hist.fullcomp.length) return "fullcomp";
  return "pricebase";
}
const SRC_LABEL = {
  furima: "フリマ相場（中央値）",
  fullcomp: "買取価格（フルコンプ）",
  pricebase: "買取目安（PRICE BASE）",
};
function judge(card) {
  const src = baseSrc(card);
  const hist = baseHist(card);
  if (!hist.length) return { key: "none", label: "価格未取得", src };
  const days = daysBetween(card.first_seen, today) + 1;
  const cur = latest(hist).price;
  // 現在価格が NULL（売り切れ等で価格なし）のときは判定しない
  if (cur == null) return { key: "none", label: "価格未取得", src };
  const min = Math.min(...hist.filter((h) => h.price != null && h.price > 0)
    .map((h) => h.price));
  if (days < 14) {
    return { key: "pending", label: "観測中", src, days, cur, min,
      reason: `観測${days}日目。買い時判定は観測14日経過後から表示します。` };
  }
  const dist = min > 0 ? (cur - min) / min * 100 : 0;
  let key, label;
  if (dist <= 5) { key = "buy"; label = "買い時（最安圏）"; }
  else if (dist <= 15) { key = "fair"; label = "まずまず"; }
  else if (dist <= 30) { key = "wait"; label = "様子見"; }
  else { key = "high"; label = "高値圏"; }
  return { key, label, src, days, cur, min, dist,
    reason: `史上最安${yen(min)}との距離は+${dist.toFixed(1)}%です。` };
}

// 市況解説文（2026-12-11 社長承認）: 価格データからテンプレートで
// 自動生成する。文章量を増やして自動広告のページ内ディスプレイを
// 差し込まれやすくし、検索インデックスの材料も増やすのが目的。
// ホロカ実装（commit be51ddc）のアイカツ適応版。アイカツには店舗の
// 販売価格が無く、販売相当はフリマ相場（Yahoo!フリマ中央値、
// c.furima）、買取はフルコンプ（c.buyFc）優先・無ければ PRICE BASE
// 買取目安（c.buyPb）で、どちらもカード詳細ページの表示値そのものを
// 使う。実データがある項目だけで文を組み立て、無い項目の文は出さ
// ない。派生数値（増減率・差額・比率）はここで機械的に計算する。
function marketCommentary(c) {
  const sents = [];
  if (c.series_name) {
    sents.push(`${esc(c.name)}（${esc(c.card_code)}）は${esc(c.series_name)}収録` +
      (c.rarity ? `、レアリティ${esc(c.rarity)}` : "") +
      (c.variant ? `（${esc(c.variant)}）` : "") +
      `の${c.parallel ? "パラレル" : ""}カードです。`);
  }
  // フリマ相場（販売相当）。最新確認で出品0件なら、過去の中央値を
  // 現在の相場として述べず、出品があった時点の価格として述べる。
  const furimaPrice = c.furima?.price ?? null;
  const noListing = c.fstat && c.fstat.count === 0 &&
    (!c.furima || c.fstat.date >= c.furima.date);
  const furimaCurrent = furimaPrice != null && !noListing;
  if (furimaCurrent) {
    sents.push(`Yahoo!フリマの出品価格の中央値（フリマ相場）は${c.furima.date}記録で${yen(furimaPrice)}です。`);
  } else if (furimaPrice != null && noListing) {
    sents.push(`出品があった${c.furima.date}時点のフリマ相場（中央値）は${yen(furimaPrice)}で、${c.fstat.date}時点ではYahoo!フリマに出品がありません。`);
  } else if (noListing) {
    sents.push(`Yahoo!フリマでは${c.fstat.date}時点で出品がありません。`);
  }
  // 価格推移（価格記録が2時点以上ある出典をフリマ→フルコンプ→
  // PRICE BASE の順で使い、出典名を明記する。1時点しか無ければ出さない）
  const SRC_NAME = {
    furima: "フリマ相場（中央値）",
    fullcomp: "買取価格（フルコンプ秋葉原店）",
    pricebase: "買取目安（PRICE BASE）",
  };
  for (const src of ["furima", "fullcomp", "pricebase"]) {
    const hist = c.hist[src];
    const priced = hist.filter((h) => h.price != null && h.price > 0);
    if (priced.length < 2) continue;
    const cur = priced[priced.length - 1];
    if (!(cur.price > 0)) break;
    let past = null, period = "";
    for (const days of [30, 7]) {
      const target = addDays(cur.date, -days);
      if (hist[0].date <= target) {
        const v = valueAt(hist, target);
        if (v != null && v > 0) {
          past = v;
          period = `直近${days}日（${target}〜${cur.date}）では`;
          break;
        }
      }
    }
    if (past == null && priced[0].date < cur.date && priced[0].price > 0) {
      past = priced[0].price;
      period = `観測開始（${priced[0].date}）から${cur.date}までに`;
    }
    if (past != null) {
      const pct = (cur.price - past) / past * 100;
      const pctAbs = Math.abs(pct).toFixed(1);
      const subj = `${SRC_NAME[src]}は${period}`;
      if (pct >= 5) {
        sents.push(`${subj}${yen(past)}から${yen(cur.price)}へ約${pctAbs}%上昇しており、相場は強含みです。`);
      } else if (pct > 0.5) {
        sents.push(`${subj}${yen(past)}から${yen(cur.price)}へ約${pctAbs}%の小幅な上昇となっています。`);
      } else if (pct <= -5) {
        sents.push(`${subj}${yen(past)}から${yen(cur.price)}へ約${pctAbs}%下落しており、相場は弱含みです。`);
      } else if (pct < -0.5) {
        sents.push(`${subj}${yen(past)}から${yen(cur.price)}へ約${pctAbs}%の小幅な下落となっています。`);
      } else {
        sents.push(`${SRC_NAME[src]}は${period.replace(/(では|に)$/, "")}の価格が${yen(past)}から${yen(cur.price)}で、大きな変動はなく横ばいです。`);
      }
    }
    break;
  }
  // 買取との比較（表示優先順位はカード表示と同じフルコンプ→
  // PRICE BASE。現在の相場が無いカードは買取価格だけを述べる）
  const buyDisp = c.buyFc?.price != null
    ? { label: SRC_NAME.fullcomp, row: c.buyFc }
    : c.buyPb?.price != null
      ? { label: SRC_NAME.pricebase, row: c.buyPb }
      : null;
  if (buyDisp && !furimaCurrent) {
    sents.push(`${buyDisp.label}は${buyDisp.row.date}記録で${yen(buyDisp.row.price)}です。`);
  } else if (buyDisp && furimaCurrent) {
    const buy = buyDisp.row.price;
    if (buy < furimaPrice) {
      const ratio = Math.round(buy / furimaPrice * 100);
      sents.push(`${buyDisp.label}は${yen(buy)}で、フリマ相場との差は${yen(furimaPrice - buy)}（買取はフリマ相場の約${ratio}%）です。`);
    } else if (buy > furimaPrice) {
      sents.push(`${buyDisp.label}は${yen(buy)}で、フリマ相場を上回っています。`);
    } else {
      sents.push(`${buyDisp.label}は${yen(buy)}で、フリマ相場と同額です。`);
    }
  }
  // フリマ出品状況（枠が余る場合のみ）
  if (sents.length < 4 && c.fstat && c.fstat.count > 0) {
    sents.push(c.fstat.mean != null
      ? `${c.fstat.date}時点でYahoo!フリマの出品は${c.fstat.count}件、出品価格の平均は${yen(c.fstat.mean)}です。`
      : `${c.fstat.date}時点でYahoo!フリマの出品は${c.fstat.count}件です。`);
  }
  if (sents.length < 2) return "";
  return `<h2>市況解説</h2>\n<p>${sents.slice(0, 4).join("")}</p>\n`;
}

// 割高・割安チェック（2026-12-12 社長指示）: 店頭・フリマで見かけた
// 価格を入力すると、うちの価格記録と比べて割高か割安かを判定する。
// ラブカ実装のアイカツ適応版。アイカツには店舗の販売価格が無いため、
// 販売相当はフリマ相場（Yahoo!フリマ中央値、c.furima）として読み替える
// （市況解説と同方式）。判定はクライアント側JS（app.js）で完結し、
// 必要な参照価格だけを生成時に data 属性へ埋め込む。実データがある
// 項目だけを渡し、無い項目は判定文にも出さない。参照価格が一つも
// 無いカードでは入力欄を出さず、判定できない旨だけを表示する。
// 最新確認でフリマ出品0件のカードは、過去の中央値を現在の相場として
// 使わず（販売相当は出さない）、出品があった時点までの記録に基づく
// 平均・最安と買取だけで判定し、その旨を明記する。
// 直近 days 日の日数加重平均（価格記録のある日だけを加重する）。
// 観測期間が days に満たない間は、価格記録のある日数分を明記して
// 「観測期間の平均」として使う（30日分あると偽らない）。
// endDate は平均の右端（出品が消えたカードでは最後に中央値が
// 記録できた日で打ち切り、価格が続いているように見せない）。
function avgLastDays(hist, days, endDate) {
  const start = addDays(endDate, -(days - 1));
  let sum = 0, covered = 0;
  for (let i = 0; i < hist.length; i++) {
    if (hist[i].price == null || hist[i].price <= 0) continue;
    const segStart = hist[i].date < start ? start : hist[i].date;
    const segEnd0 = i + 1 < hist.length
      ? addDays(hist[i + 1].date, -1) : endDate;
    const segEnd = segEnd0 > endDate ? endDate : segEnd0;
    if (segEnd < segStart) continue;
    const d = daysBetween(segStart, segEnd) + 1;
    sum += hist[i].price * d;
    covered += d;
  }
  if (covered < 3) return null; // 記録が薄い間は平均を出さない
  const full = hist.length && hist[0].date <= start;
  return {
    avg: Math.round(sum / covered),
    label: full ? `フリマ相場の過去${days}日平均`
      : `フリマ相場の観測期間の平均（価格記録のある${covered}日分）`,
  };
}
function priceCheckHtml(c) {
  const furimaPrice = c.furima?.price ?? null;
  const noListing = c.fstat && c.fstat.count === 0 &&
    (!c.furima || c.fstat.date >= c.furima.date);
  const sell = furimaPrice != null && furimaPrice > 0 && !noListing
    ? furimaPrice : null;
  const sellLabel = sell != null
    ? `フリマ相場（中央値・${c.furima.date}記録）` : "";
  const avg30 = avgLastDays(c.hist.furima, 30,
    noListing && c.furima ? c.furima.date : today);
  // 買取は表示優先順位と同じフルコンプ→PRICE BASE買取目安
  const buyDisp = c.buyFc?.price != null && c.buyFc.price > 0
    ? { label: `買取価格（フルコンプ・${c.buyFc.date}記録）`,
        price: c.buyFc.price }
    : c.buyPb?.price != null && c.buyPb.price > 0
      ? { label: `買取目安（PRICE BASE・${c.buyPb.date}記録）`,
          price: c.buyPb.price }
      : null;
  const priced = c.hist.furima.map((h) => h.price)
    .filter((p) => p != null && p > 0);
  const min = priced.length ? Math.min(...priced) : null;
  if (sell == null && !avg30 && !buyDisp && min == null) {
    return `<h2>割高・割安チェック</h2>\n<div class="panel"><p class="muted" style="margin:0">判定に使える価格記録がまだ無いため、このカードは割高・割安を判定できません。</p></div>\n`;
  }
  const attr = (name, v) => v == null ? "" : ` data-${name}="${v}"`;
  const note = noListing && furimaPrice != null && (avg30 || min != null)
    ? `<p class="muted small">現在はYahoo!フリマに出品がありません。フリマ相場との比較は、出品があった${c.furima.date}時点までの記録に基づきます。</p>\n`
    : "";
  return `<h2>割高・割安チェック</h2>
<div class="panel price-check" data-price-check${attr("sell", sell)} data-sell-label="${esc(sellLabel)}"${attr("avg", avg30?.avg)} data-avg-label="${esc(avg30?.label ?? "")}"${attr("buy", buyDisp?.price)} data-buy-label="${esc(buyDisp?.label ?? "")}"${attr("min", min)}>
<p class="muted" style="margin-top:0">店頭やフリマで見かけた価格を入れると、フリマ相場（中央値）など当サイトの価格記録と比べて割高か割安かを判定します。</p>
${note}<form class="price-check-form">
<label class="muted" for="price-check-input">見かけた価格（円）</label>
<input type="number" id="price-check-input" inputmode="numeric" min="1" step="1" placeholder="例：1000">
<button class="btn" type="submit">判定する</button>
</form>
<div class="price-check-result" aria-live="polite"></div>
</div>
`;
}

for (const c of byCode.values()) {
  c.furima = latest(c.hist.furima);
  c.buyFc = latest(c.hist.fullcomp);
  c.buyPb = latest(c.hist.pricebase);
  c.fstat = c.fstats.length ? c.fstats[c.fstats.length - 1] : null;
  c.judge = judge(c);
  const bh = baseHist(c);
  c.chg1 = changePct(bh, 1);
  c.chg7 = changePct(bh, 7);
  c.chg7f = changePctFill(bh, 7); // トレンド補充専用（期間不足時は開始時点比）
  c.chg30 = changePct(bh, 30);
  c.basePrice = c.furima?.price ?? c.buyFc?.price ?? c.buyPb?.price ?? 0;
}
// マスタ自体が買取表の和集合＝価格が付く範囲に絞られているため、
// 収録カードは全種公開する（ラブカ式のレアリティ絞り込みはしない）
const pubs = [...byCode.values()];

// ---------- 品質ガード（PDCA 2026-12-07、全観測所共通） ----------
// 社長指摘の欠陥の再発防止:
// (1) 画像なし公開カードがトップのトレンド欄に「画像なし」で載った
//     → ここで検出し、トップのランキング/トレンド/新着欄から除外する
//        （カードページ自体はプレースホルダのまま残す）。
//     ※ 2026-12-09 社長方針：主対応は除外ではなく「実画像を用意
//        して自前配信する」こと。この除外は画像が本当に用意でき
//        ない場合の最後の安全弁。あわせて、PRICE BASE の
//        プレースホルダ画像（coming-soon.jpg）を「画像あり」と
//        誤判定しないよう正規化する（下記 PLACEHOLDER_IMG_RE）。
// (2) 売り切れダミー価格（¥99,999 等のセンチネル価格）が販売価格に
//     混入し、買取価格より安い「販売価格」がランキングに載った
//     → センチネル価格と「販売 < 買取」の異常を検出して警告する。
// 警告はビルドログと GitHub Actions の実行サマリーに残し、再発を
// 社長の目視でなく当日中に気づけるようにする。
// プレースホルダ画像（PRICE BASE の coming-soon.jpg 等）は「画像
// あり」と扱わない（PDCA 2026-12-09）。プレースホルダURLは
// HTTP 200 で返るため、URL の有無だけでは誤判定する。収集側でも
// 弾くが、生成側でも正規化して二重に防ぐ。なお社長方針として、
// 画像なしカードへの主対応は「ランキングから隠す」ことではなく
// 「実画像を用意して自前配信する」こと。ここの除外は、画像が
// 本当に用意できない場合の最後の安全弁としてのみ働く。
const PLACEHOLDER_IMG_RE = /coming[-_]?soon|no[-_]?image|placeholder/i;
for (const c of pubs) {
  if (c.image_url && PLACEHOLDER_IMG_RE.test(c.image_url)) {
    c.image_url = null;
  }
  c.hasImage = !!(c.image_url && String(c.image_url).trim());
}
const imagelessPubs = pubs.filter((c) => !c.hasImage);
const SELL_SOURCES = ["furima"];
const BUY_SOURCES = ["fullcomp", "pricebase"];
const isSentinelPrice = (p) => p != null && /^9{5,}$/.test(String(p));
// 価格異常の表示は2段構えにする。「販売 < 買取」全件（買取目安の
// 見積もりが実売価格を上回る通常ケースを含む）を毎日目立つ警告に
// 出すと埋もれて再発に気づけなくなるため、::warning:: は欠陥の
// signature（センチネル価格／買取が販売の2倍以上の大幅逆転）に
// 絞り、全件は件数と一覧を実行サマリーに残す。
const sentinelHits = [];
const inversionHits = [];
for (const c of pubs) {
  const lat = {};
  for (const [src, h] of Object.entries(c.hist)) {
    const p = latest(h)?.price;
    if (p != null) lat[src] = p;
  }
  for (const [src, p] of Object.entries(lat)) {
    if (isSentinelPrice(p)) {
      sentinelHits.push(`${c.code} [${src}] センチネル価格 ¥${p.toLocaleString()}`);
    }
  }
  const sellP = SELL_SOURCES.map((s) => lat[s]).find((p) => p != null);
  if (sellP != null) {
    for (const s of BUY_SOURCES) {
      if (lat[s] != null && lat[s] > sellP) {
        inversionHits.push(
          `${c.code} 販売価格 ¥${sellP.toLocaleString()} < 買取[${s}] ¥${lat[s].toLocaleString()}` +
          (lat[s] >= sellP * 2 ? "（大幅逆転）" : ""));
      }
    }
  }
}
const severeHits = [...sentinelHits,
  ...inversionHits.filter((l) => l.includes("（大幅逆転）"))];
// 同一カードの重複掲載の検出（PDCA 2026-12-07）: variant 違いで
// 同一 (name, card_code, parallel) が2レコード化すると、
// ランキングで同じカードが2行出る。データ側の寄せ漏れを
// ビルド時に可視化する。
// PDCA 2026-12-17（ホロカ博衣こより SR 欠落の横展開）: 同一
// 型番・同一レアリティでも名前が違うものは別バリアントで、
// 重複ではない（アイカツではプロモ PA-005 等9件が名前を見ない
// 寄せで年次シリーズ側へ吸収され欠落していた）。名前違いは
// 「分離済みバリアント」として件数と一覧を出し、分離が保たれて
// いることを毎ビルド確認できるようにする。あわせて slug 衝突
// （生成ページが上書きされ1件に潰れる）を検出する。
const dupGroups = new Map();
for (const c of pubs) {
  const k = `${c.name}|${c.card_code}|${c.parallel ? "P" : ""}`;
  if (!dupGroups.has(k)) dupGroups.set(k, []);
  dupGroups.get(k).push(c.code);
}
const dupHits = [...dupGroups.entries()]
  .filter(([, v]) => v.length > 1)
  .map(([k, v]) => `${k}: ${v.join(", ")}`);
const variantGroups = new Map();
for (const c of pubs) {
  const k = `${c.card_code}|${c.rarity || ""}|${c.parallel ? "P" : ""}`;
  if (!variantGroups.has(k)) variantGroups.set(k, []);
  variantGroups.get(k).push(c);
}
const variantHits = [...variantGroups.entries()]
  .filter(([, v]) => new Set(v.map((c) => c.name)).size > 1)
  .map(([k, v]) => `${k}: ` +
    v.map((c) => `${c.code}=${c.name}`).join(", "));
const slugGroups = new Map();
for (const c of pubs) {
  const k = slug(c.code);
  if (!slugGroups.has(k)) slugGroups.set(k, []);
  slugGroups.get(k).push(c.code);
}
const slugHits = [...slugGroups.entries()]
  .filter(([, v]) => v.length > 1)
  .map(([k, v]) => `${k}: ${v.join(", ")}`);
console.log(`[品質ガード] 同型番・同レアリティの別名バリアント（分離済み）: ${variantHits.length} グループ / slug衝突: ${slugHits.length} 件`);
for (const l of variantHits) {
  console.log(`[品質ガード] 分離済みバリアント ${l}`);
}
console.log(`[品質ガード] 画像なし公開カード: ${imagelessPubs.length} 件 / センチネル価格: ${sentinelHits.length} 件 / 販売<買取: ${inversionHits.length} 件（うち大幅逆転 ${severeHits.length - sentinelHits.length} 件） / 重複カード: ${dupHits.length} 件`);
if (imagelessPubs.length || severeHits.length || inversionHits.length || dupHits.length || slugHits.length) {
  const guardLines = [];
  if (imagelessPubs.length) {
    guardLines.push(`画像なし公開カード ${imagelessPubs.length} 件（トップ欄から除外）: ` +
      imagelessPubs.map((c) => c.code).join(", "));
  }
  for (const l of dupHits) guardLines.push(`重複カード（要対応）: ${l}`);
  for (const l of slugHits) guardLines.push(`slug衝突（要対応）: ${l}`);
  for (const l of severeHits) guardLines.push(`価格異常（要対応）: ${l}`);
  if (inversionHits.length) {
    guardLines.push(`販売<買取 ${inversionHits.length} 件: ` + inversionHits.join(" / "));
  }
  for (const l of guardLines) {
    // 目立つ警告は画像なしと価格異常（要対応）だけに絞る
    if (!l.startsWith("販売<買取")) console.log(`::warning::[品質ガード] ${l}`);
    console.warn(`⚠⚠⚠ [品質ガード] ${l}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n### ⚠ 品質ガード警告\n` +
        guardLines.map((l) => `- ${l}`).join("\n") + "\n");
    } catch { /* サマリー書き込み失敗はビルドを止めない */ }
  }
}

// 自前配信画像の実在チェック（PDCA 2026-12-07）: /assets/ を指す
// のにソース（.b64）がリポジトリに無い画像は、生成物に含まれず
// 永遠に配信されない（ホロカ box-375298 のソース欠落で判明）。
// 参照されているのに実在しないものをビルド時に警告する。
const missingAssets = [];
for (const row of cards) {
  const u = row.image_url;
  if (u && u.startsWith("/assets/")) {
    const rel = u.slice(1);
    if (!fs.existsSync(path.join(BASE, rel)) &&
        !fs.existsSync(path.join(BASE, rel + ".b64"))) {
      missingAssets.push(`${row.code}: ${u}`);
    }
  }
}
console.log(`[品質ガード] 自前配信画像のソース欠落: ${missingAssets.length} 件`);
if (missingAssets.length) {
  const l = `自前配信画像のソース欠落 ${missingAssets.length} 件: ` +
    missingAssets.join(", ");
  console.log(`::warning::[品質ガード] ${l}`);
  console.warn(`⚠⚠⚠ [品質ガード] ${l}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n### ⚠ 品質ガード警告\n- ${l}\n`);
    } catch { /* サマリー書き込み失敗はビルドを止めない */ }
  }
}

const seriesGroups = new Map();
for (const c of pubs) {
  if (!seriesGroups.has(c.series)) seriesGroups.set(c.series, []);
  seriesGroups.get(c.series).push(c);
}
const seriesList = [...seriesGroups.entries()]
  .map(([key, members]) => ({
    key, members, name: members[0].series_name || key,
  }))
  .sort((a, b) => SERIES_ORDER.indexOf(a.key) - SERIES_ORDER.indexOf(b.key));

const rarityGroups = new Map();
for (const c of pubs) {
  const r = c.rarity || "—";
  if (!rarityGroups.has(r)) rarityGroups.set(r, []);
  rarityGroups.get(r).push(c);
}
const rarityList = [...rarityGroups.entries()].sort((a, b) => {
  const ia = RARITY_ORDER.indexOf(a[0]);
  const ib = RARITY_ORDER.indexOf(b[0]);
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
});

const recordDays = daysBetween(firstDate, today) + 1;
const todayStored = runs.filter((r) => r.date === today)
  .reduce((s, r) => s + r.stored, 0);

// アイカツ関連商品（楽天アフィリエイト）の静的厳選リスト。
// 日次収集には組み込まない。価格は調査時点の楽天市場の表示価格。
const RAKUTEN_GOODS = (() => {
  try {
    return JSON.parse(fs.readFileSync(
      path.join(BASE, "scripts", "rakuten_goods.json"), "utf8"));
  } catch { return { items: [] }; }
})();
const aflLink = (itemUrl) => {
  const id4 = RAKUTEN_GOODS.affiliate?.id4;
  if (!id4) return itemUrl;
  return "https://hb.afl.rakuten.co.jp/ichiba/" + id4 +
    "/?pc=" + encodeURIComponent(itemUrl) + "&link_type=hybrid_url";
};
const goodsHtml = (g) => `<div class="card goods"><a href="${aflLink(g.url)}" target="_blank" rel="sponsored nofollow noopener"><img class="goods-img" src="${esc(g.img)}" alt="${esc(g.name)}" width="150" height="150" loading="lazy" decoding="async"><div class="name">${esc(g.name)}</div><div class="price-row"><span class="price">${yen(g.price)}</span></div><div class="muted">${esc(g.shop)}</div></a></div>`;

// ---------- 指数 ----------
// アイカツ指数: 基準日（観測開始日）のフリマ中央値上位100種を固定
// バスケットとし、各銘柄の価格比（当日価格/組み入れ日価格）の単純
// 平均×100。基準日=100。価格はフリマ相場（中央値）を使う。
function buildIndex(members) {
  const dates = dateRange(firstDate, today);
  const series = dates.map((date) => {
    let sum = 0, n = 0;
    for (const m of members) {
      const v = valueAt(m.hist, date);
      if (v != null && m.basePrice > 0) { sum += v / m.basePrice; n++; }
    }
    return { date, value: n ? Math.round(sum / n * 10000) / 100 : null, n };
  });
  return series;
}

// 価格指数（2026-12-20 社長決定）: 除数は基準日の100枚の総額で固定し、
// 銘柄（組み入れ）は毎週月曜にその時点の高額カード上位INDEX_SIZE種へ
// 入れ替える。指数値は毎日更新し、
// 「現在の組み入れ100枚の総額 ÷ 基準日の100枚の総額 × 100」で計算する。
// 入れ替えで総額が2倍になれば指数は200になる（除数調整はしない）。
// 在庫切れで当日価格が取れない銘柄も、直近価格（その日以前の最後の
// 実価格）で組み入れ判定と総額計算に入れる（2026-12-20 社長指摘：
// 在庫がないから外れるのはおかしい）。価格が一度も取れていない銘柄だけ除外する。
function buildWeeklyTotalIndex(candidates) {
  // 直近価格: その日以前の最後の実価格。在庫切れ（null/0以下）の日は
  // 前の実価格を引き継ぐ。価格が一度も無ければ null。
  const lastKnownAt = (hist, date) => {
    let v = null;
    for (const h of hist) {
      if (h.date > date) break;
      if (h.price != null && h.price > 0) v = h.price;
    }
    return v;
  };
  const select = (date) => candidates
    .map((c) => ({ ...c, basePrice: lastKnownAt(c.hist, date) }))
    .filter((m) => m.basePrice != null && m.basePrice > 0)
    .sort((a, b) => b.basePrice - a.basePrice)
    .slice(0, INDEX_SIZE);
  const baseMembers = select(firstDate);
  const divisor = baseMembers.reduce((sum, m) => sum + m.basePrice, 0);
  const starts = new Set([firstDate]);
  for (const date of dateRange(firstDate, today)) {
    if (date > firstDate && new Date(Date.parse(date)).getUTCDay() === 1) starts.add(date);
  }
  let members = [];
  let segmentStart = firstDate;
  const segments = [];
  const series = dateRange(firstDate, today).map((date) => {
    if (starts.has(date)) {
      members = select(date);
      segmentStart = date;
      segments.push({ start: date, members });
    }
    let total = 0, n = 0;
    for (const m of members) {
      const v = lastKnownAt(m.hist, date);
      if (v != null && v > 0) { total += v; n++; }
    }
    return { date, value: divisor > 0 && n ? Math.round(total / divisor * 10000) / 100 : null, n, total };
  });
  return { series, members, segmentStart, segments, divisor, baseMembers };
}
const weeklyIndex = buildWeeklyTotalIndex([...byCode.values()].map((c) => ({ card: c, hist: c.hist.furima })));
const indexMembers = weeklyIndex.members; // 最新区間の組み入れ銘柄
const indexSegmentStart = weeklyIndex.segmentStart;
const indexSegments = weeklyIndex.segments;
const indexDivisor = weeklyIndex.divisor; // 基準日の100枚の総額（固定）
const indexSeries = weeklyIndex.series;
const indexNow = latest(indexSeries.filter((s) => s.value != null));
const indexPrev = indexSeries.length > 1
  ? indexSeries[indexSeries.length - 2] : null;

// ---------- レイアウト ----------
const CSS = `
.ad-slot{margin:18px 0;text-align:center;overflow:hidden;max-width:100%}\n.ad-slot ins.adsbygoogle{max-width:100%}\n*{box-sizing:border-box}
body{margin:0;font-family:"Hiragino Kaku Gothic ProN","Hiragino Sans",Meiryo,sans-serif;color:#26221c;background:#fdf7f4;line-height:1.65}
a{color:#be185d;text-decoration:none}
a:hover{text-decoration:underline}
header{background:#fff;border-bottom:1px solid #f5e0e8}
.header-inner{max-width:1080px;margin:0 auto;padding:10px 16px;display:flex;align-items:center;gap:18px;flex-wrap:wrap}
.site-title{font-size:19px;font-weight:800;color:#26221c;white-space:nowrap}
.site-title a{color:#26221c}
.site-title .accent{color:#db2777}
.hero{max-width:1600px;margin:0 auto;line-height:0}
.hero img{width:100%;height:auto;display:block}
.site-title{display:none}
nav.main{display:flex;gap:4px;flex-wrap:wrap}
nav.main a{color:#44403c;font-size:14px;font-weight:600;padding:6px 12px;border-radius:999px}
nav.main a:hover{background:#fdf2f8;text-decoration:none}
nav.main a.active{background:#ec4899;color:#fff}
nav.main .nav-sep{flex-basis:100%;border-top:1px solid #f5e0e8;margin:6px 0 2px}
nav.main .nav-subhead{flex-basis:100%;font-size:11px;font-weight:700;color:#a8a29e;letter-spacing:.1em;padding:2px 12px 0}
nav.main a.nav-text{border-radius:10px}
.menu-btn{display:none;margin-left:auto;background:#fff;border:1px solid #f5e0e8;border-radius:10px;color:#44403c;font-size:18px;line-height:1;padding:8px 13px;cursor:pointer;font-family:inherit}
main{max-width:1080px;margin:0 auto;padding:20px 16px 48px}
h1{font-size:24px;margin:6px 0 12px;line-height:1.4}
h2{font-size:18px;margin:30px 0 12px;display:flex;align-items:center;gap:8px}
h2::before{content:"";width:5px;height:20px;background:#ec4899;border-radius:3px}
.hero-panel{background:linear-gradient(135deg,#fdf2f8,#fff7ed);border:1px solid #fbcfe8;border-radius:16px;padding:26px 24px;margin-bottom:8px}
.hero-panel h1{font-size:28px;margin:0 0 8px}
.hero-panel p{margin:0;color:#57534e;max-width:720px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-top:20px}
.stat{background:#fff;border:1px solid #f9e2ee;border-radius:12px;padding:12px 16px}
.stat .num{font-size:24px;font-weight:800;color:#be185d;line-height:1.2}
.stat .label{font-size:12px;color:#78716c}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(248px,1fr));gap:12px}
.hscroll{display:flex;gap:12px;overflow-x:auto;scroll-snap-type:x mandatory;scroll-padding:0 16px;margin:0 -16px;padding:2px 16px 10px;scrollbar-width:none;-webkit-overflow-scrolling:touch}
.hscroll::-webkit-scrollbar{display:none}
.hscroll>.card{flex:none;scroll-snap-align:start}
.hscroll-cards>.card{width:min(232px,60vw)}
.hscroll-packs>.card{width:min(190px,52vw)}
.hscroll-goods>.card{width:min(168px,44vw)}
.goods a{text-decoration:none;color:inherit}
.goods-img{width:100%;height:auto;aspect-ratio:1;object-fit:contain;border-radius:6px;background:#fff}
.goods .name{font-size:.82rem;line-height:1.35;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.more-link{margin-left:auto;font-size:13px;font-weight:600;white-space:nowrap}
.card{background:#fff;border:1px solid #f5e0e8;border-radius:12px;padding:14px 16px;box-shadow:0 1px 3px rgba(80,20,50,.05)}
.card .name{font-weight:700;font-size:15px;line-height:1.45}
.card .code{font-size:11px;color:#a8a29e;font-family:monospace}
.card-top{display:flex;gap:10px;align-items:flex-start}
.card-main{min-width:0;flex:1}
.thumb{width:54px;height:76px;object-fit:cover;border-radius:6px;background:#faf0f4;border:1px solid #f9e2ee;flex:none}
.thumb-l{width:80px;height:113px;object-fit:cover;border-radius:8px;background:#faf0f4;border:1px solid #f9e2ee;flex:none}
.thumb-s{width:32px;height:45px;object-fit:cover;border-radius:4px;background:#faf0f4;border:1px solid #f9e2ee;vertical-align:middle;margin-right:8px}
.thumb-xs{width:20px;height:28px;object-fit:cover;border-radius:3px;vertical-align:middle;margin-right:5px}
.ph{display:inline-flex;align-items:center;justify-content:center;color:#c4a3b4;font-size:10px;text-align:center;line-height:1.3}
.card-photo{width:190px;max-width:62vw;height:auto;border-radius:10px;border:1px solid #f5e0e8;background:#faf0f4}
span.card-photo.ph{height:268px;font-size:12px;vertical-align:top}
.chip{display:inline-block;background:#fdf2f8;color:#9d174d;border-radius:999px;padding:1px 9px;font-size:11px;margin:5px 4px 0 0}
.chip.rarity{background:#ec4899;color:#fff;font-weight:700}
.chip.series{background:#e7e5e4;color:#44403c}
.price-row{display:flex;justify-content:space-between;align-items:baseline;margin-top:7px;font-size:13px;color:#57534e}
.price-row b{font-size:17px;color:#26221c}
.chg{font-size:12px;font-weight:700;border-radius:6px;padding:1px 7px;white-space:nowrap}
.chg.up{background:#fee2e2;color:#b91c1c}
.chg.down{background:#dbeafe;color:#1d4ed8}
.chg.flat{background:#f5f5f4;color:#78716c}
.ptag{display:inline-block;background:#ede9fe;color:#5b21b6;border-radius:6px;padding:1px 6px;font-size:11px;font-weight:700;white-space:nowrap}
.badge{display:inline-block;border-radius:6px;padding:1px 8px;font-size:12px;font-weight:700;background:#e7e5e4;color:#44403c}
.badge.buy{background:#dcfce7;color:#166534}
.badge.fair{background:#fef9c3;color:#854d0e}
.badge.wait{background:#ffedd5;color:#9a3412}
.badge.high{background:#fee2e2;color:#991b1b}
.rank-badge{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border-radius:50%;background:#e7e5e4;color:#44403c;font-weight:800;font-size:13px;margin-right:8px;vertical-align:middle}
.rank-badge.r1{background:#ec4899;color:#fff}
.rank-badge.r2{background:#d6d3d1;color:#44403c}
.rank-badge.r3{background:#f9a8d4;color:#831843}
table{border-collapse:collapse;width:100%;background:#fff;font-size:14px;border-radius:12px;overflow:hidden}
@media(max-width:720px){table{display:block;overflow-x:auto;-webkit-overflow-scrolling:touch}} /* 2026-12-10 文字バグ点検: スマホ幅で表が画面外へはみ出し文字が切れるのを防ぐ */
th,td{border-bottom:1px solid #f9e2ee;padding:8px 10px;text-align:left;vertical-align:middle}
th{background:#fdf2f8;font-size:12px;color:#78716c}
.muted{color:#78716c;font-size:13px}
.small{font-size:12px}
.panel{background:#fff;border:1px solid #f5e0e8;border-radius:12px;padding:16px}
.controls{display:flex;gap:10px;flex-wrap:wrap;margin:14px 0}
.controls input[type=search]{flex:1 1 240px;padding:10px 12px;font-size:16px;border:1px solid #ecd3de;border-radius:10px;background:#fff}
.controls select{padding:10px;font-size:14px;border:1px solid #ecd3de;border-radius:10px;background:#fff}
.btn{display:inline-block;background:#ec4899;color:#fff;font-weight:700;border:none;border-radius:10px;padding:9px 18px;font-size:14px;cursor:pointer}
.btn:hover{background:#db2777;text-decoration:none}
.btn.ghost{background:#fff;color:#be185d;border:1px solid #ec4899}
.btn.mylist-on{background:#be185d;color:#fff}
.price-check-form{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.price-check-form input[type=number]{flex:1 1 160px;max-width:240px;padding:10px 12px;font-size:16px;border:1px solid #ecd3de;border-radius:10px;background:#fff}
.price-check-result{margin-top:12px}
.price-check-result:empty{margin-top:0}
.price-check-result .verdict{font-size:18px;font-weight:800;margin:0 0 6px}
.price-check-result ul{margin:0;padding-left:20px;font-size:14px;color:#44403c}
.price-check-result li{margin-top:3px}
.big-price{font-size:30px;font-weight:800;line-height:1.2}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}
footer{background:#fff;border-top:1px solid #f5e0e8;padding:20px 16px 84px;font-size:12px;color:#78716c}
footer .inner{max-width:1080px;margin:0 auto}
footer nav{display:flex;gap:16px;flex-wrap:wrap;margin-bottom:10px;font-size:13px}
.bottom-nav{display:none}
.spark{display:block;margin-top:8px}
.legend{display:flex;gap:16px;flex-wrap:wrap;font-size:12px;color:#57534e;margin:6px 0}
.legend .sw{display:inline-block;width:14px;height:4px;border-radius:2px;vertical-align:middle;margin-right:5px}
@media(max-width:720px){
  .site-title{font-size:16px}
  .hero-panel h1{font-size:22px}
  nav.main{display:none}
  .menu-btn{display:inline-block}
  nav.main.open{display:flex;flex-basis:100%;flex-direction:column;align-items:stretch;gap:2px;padding-top:8px}
  nav.main.open .nav-sep,nav.main.open .nav-subhead{flex-basis:auto}
  nav.main.open a{border-radius:10px;padding:9px 12px}
  footer{padding-bottom:96px}
  .bottom-nav{display:flex;position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid #f5e0e8;z-index:60;padding:6px 4px calc(6px + env(safe-area-inset-bottom))}
  .bottom-nav a{flex:1;text-align:center;font-size:11px;font-weight:700;color:#78716c;padding:6px 2px;border-radius:8px}
  .bottom-nav a.active{color:#be185d;background:#fdf2f8}
  .bottom-nav a .ico{display:block;font-size:17px;line-height:1.2}
}
`;

const APP_JS = `
// マイリスト（localStorage）共通処理
(function(){
  var KEY = 'aikatsu-mylist';
  function load(){ try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch(e){ return []; } }
  function save(list){ try { localStorage.setItem(KEY, JSON.stringify(list)); } catch(e){} }
  window.AikatsuMylist = {
    list: load,
    has: function(code){ return load().indexOf(code) >= 0; },
    toggle: function(code){
      var list = load(); var i = list.indexOf(code);
      if (i >= 0) list.splice(i,1); else list.push(code);
      save(list); return i < 0;
    }
  };
  function paint(btn){
    var on = window.AikatsuMylist.has(btn.getAttribute('data-mylist'));
    btn.textContent = on ? '★ ポートフォリオ登録済み' : '☆ ポートフォリオに追加';
    btn.classList.toggle('mylist-on', on);
  }
  document.querySelectorAll('[data-mylist]').forEach(function(btn){
    paint(btn);
    btn.addEventListener('click', function(){
      window.AikatsuMylist.toggle(btn.getAttribute('data-mylist'));
      paint(btn);
    });
  });
})();
// モバイル用メニュー開閉（720px以下でのみボタンが表示される）
(function(){
  var btn = document.getElementById('menu-btn');
  var nav = document.getElementById('main-nav');
  if (!btn || !nav) return;
  btn.addEventListener('click', function(){
    var open = nav.classList.toggle('open');
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.setAttribute('aria-label', open ? 'メニューを閉じる' : 'メニューを開く');
    btn.textContent = open ? '✕' : '☰';
  });
})();
// 割高・割安チェック（カード詳細ページのみ。参照価格は生成時に
// data 属性へ埋め込まれており、実データがある項目だけ判定文に出す。
// 販売相当はフリマ相場の中央値）
(function(){
  var box = document.querySelector
    ? document.querySelector('[data-price-check]') : null;
  if (!box) return;
  var form = box.querySelector('.price-check-form');
  var input = box.querySelector('#price-check-input');
  var result = box.querySelector('.price-check-result');
  function num(name){
    var v = parseFloat(box.getAttribute('data-' + name));
    return isFinite(v) && v > 0 ? v : null;
  }
  var sell = num('sell'), avg = num('avg'), buy = num('buy');
  var min = num('min');
  var sellLabel = box.getAttribute('data-sell-label') || 'フリマ相場（中央値）';
  var avgLabel = box.getAttribute('data-avg-label') || 'フリマ相場の過去30日平均';
  var buyLabel = box.getAttribute('data-buy-label') || '買取価格';
  function yen(n){ return '¥' + Math.round(n).toLocaleString('ja-JP'); }
  function pctText(p){
    return (p > 0 ? '+' : '') + p.toFixed(1) + '%';
  }
  // 基準価格との差（%）から割高・割安の言い方を決める
  function level(p){
    if (p <= -20) return 'かなり割安';
    if (p <= -10) return '割安';
    if (p <= -3) return 'やや割安';
    if (p < 3) return '相場並み';
    if (p < 10) return 'やや割高';
    if (p < 20) return '割高';
    return 'かなり割高';
  }
  form.addEventListener('submit', function(ev){
    ev.preventDefault();
    var price = parseFloat(String(input.value).replace(/[,，¥円\\s]/g, ''));
    result.textContent = '';
    if (!isFinite(price) || price <= 0) {
      var p0 = document.createElement('p');
      p0.className = 'muted';
      p0.textContent = '判定したい価格を入力してください。';
      result.appendChild(p0);
      return;
    }
    var lines = [];
    var headline = null;
    function compare(label, base){
      var p = (price - base) / base * 100;
      lines.push(label + ' ' + yen(base) + ' と比べて ' + pctText(p) +
        '（' + level(p) + '）');
      return p;
    }
    if (sell != null) {
      var pSell = compare(sellLabel, sell);
      headline = yen(price) + ' はフリマ相場と比べて' + level(pSell) + 'です';
    }
    if (avg != null) {
      var pAvg = compare(avgLabel, avg);
      if (!headline) headline = yen(price) + ' は' + avgLabel +
        'と比べて' + level(pAvg) + 'です';
    }
    if (buy != null) {
      var ratio = price / buy;
      var buyText;
      if (price <= buy) {
        buyText = buyLabel + ' ' + yen(buy) + ' 以下で、底値圏です';
      } else if (ratio <= 1.1) {
        buyText = buyLabel + ' ' + yen(buy) + ' に近く、底値圏に近い水準です';
      } else if (ratio <= 1.3) {
        buyText = buyLabel + ' ' + yen(buy) + ' の約' +
          ratio.toFixed(2) + '倍で、買取価格からはやや離れています';
      } else {
        buyText = buyLabel + ' ' + yen(buy) + ' の約' +
          ratio.toFixed(2) + '倍です';
      }
      lines.push(buyText);
      if (!headline) {
        headline = price <= buy * 1.1
          ? yen(price) + ' は' + buyLabel + 'に近く、底値圏です'
          : yen(price) + ' は' + buyLabel + 'の約' + ratio.toFixed(2) + '倍です';
      }
    }
    if (min != null && (sell == null || min < sell)) {
      var pMin = (price - min) / min * 100;
      lines.push(price <= min
        ? '観測期間のフリマ相場最安 ' + yen(min) + ' 以下です'
        : '観測期間のフリマ相場最安 ' + yen(min) + ' と比べて ' +
          pctText(pMin) + ' です');
      if (!headline) {
        headline = yen(price) + ' は観測期間のフリマ相場最安と比べて' +
          level(pMin) + 'です';
      }
    }
    if (!lines.length) {
      var p1 = document.createElement('p');
      p1.className = 'muted';
      p1.textContent = '判定に使える価格記録がまだ無いため、割高・割安を判定できません。';
      result.appendChild(p1);
      return;
    }
    var head = document.createElement('p');
    head.className = 'verdict';
    head.textContent = headline;
    result.appendChild(head);
    var ul = document.createElement('ul');
    lines.forEach(function(line){
      var li = document.createElement('li');
      li.textContent = line;
      ul.appendChild(li);
    });
    result.appendChild(ul);
  });
})();
`;

function navHtml(active) {
  const items = [
    ["home", "/", "ホーム"],
    ["all", "/all-card/", "カード一覧"],
    ["index", "/chart-index/", "指数"],
    ["mylist", "/mylist/", "ポートフォリオ"],
  ];
  // ユーティリティ/法務系はメニュー（サイドバー相当）に集約し、
  // トップページ本体には出さない（2026-12-06 社長指示）。
  // 2026-12-08 追加（社長指示）：姉妹サイトと案内もメニューへ集約する。
  // 既存メニュー項目の配置は変えず、追加分はポケカ相場方式のグループ
  // （区切り線＋小見出し＋テキスト行）で足す。姉妹サイトは今後増えて
  // いく前提で、1サイト1リンクの行を足すだけの形にする。
  const sisterGroup = `<div class="nav-sep"></div><div class="nav-subhead">姉妹サイト</div>`
    + SISTER_SITES.filter((s) => s.key !== "aikatsu")
        .map((s) => `<a class="nav-text" href="${s.url}">${s.name}</a>`).join("");
  const infoItems = [
    ["/about/", "このサイトについて"],
    ["/chart-index/about/", "指数の説明"],
    ["/pr/", "PR表記"],
    ["/privacy/", "プライバシーポリシー"],
    ["/contact/", "お問い合わせ"],
  ];
  const infoGroup = `<div class="nav-sep"></div>`
    + infoItems.map(([href, label]) =>
        `<a class="nav-text" href="${href}">${label}</a>`).join("");
  const main = items.map(([k, href, label]) =>
    `<a href="${href}"${k === active ? ' class="active"' : ""}>${label}</a>`
  ).join("") + sisterGroup + infoGroup;
  const icons = { home: "⌂", all: "▦", index: "↗", mylist: "★" };
  const bottom = items.map(([k, href, label]) =>
    `<a href="${href}"${k === active ? ' class="active"' : ""}><span class="ico">${icons[k]}</span>${label}</a>`
  ).join("");
  return { main, bottom };
}

// ---------- アセット版数（キャッシュバスター） ----------
// 版数は「ビルド日＋内容の SHA-256 先頭8桁」で機械生成する。
// 手書き版数（?v=20261206-2 等）は、修正時に上げ忘れると端末キャッシュの
// 古い app.js が残り続け、直したはずの不具合が「直っていない」ように
// 見える事故になる（2026-12-07 マイリスト★: CSS の版数だけ上げて
// app.js を上げ忘れた）。内容が変われば URL が必ず変わり、日次ビルド
// でもビルド日成分で毎日 URL が更新される。
const assetVer = (s) =>
  createHash("sha256").update(s).digest("hex").slice(0, 8);
const CSS_V = assetVer(CSS);
const APP_V = assetVer(APP_JS);
const ICON_DIR_V = path.join(BASE, "assets", "icon");
const ICON_SRC_TEXT = fs.existsSync(ICON_DIR_V)
  ? fs.readdirSync(ICON_DIR_V).filter((f) => f.endsWith(".b64")).sort()
      .map((f) => fs.readFileSync(path.join(ICON_DIR_V, f), "utf8")).join("")
  : "";
const ICON_V = assetVer(ICON_SRC_TEXT);
// ヘッダー画像も内容ハッシュで版数を付ける（2026-12-21）。
// 同一URLのまま画像を差し替えると、max-age=604800（7日）の
// ブラウザキャッシュが旧画像を持ち続け、差し替えが端末に届かない
// （ホロカ新ヘッダーが2日経っても社長スマホで旧版表示だった）。
const HEADER_SRC_TEXT = ["header.webp.b64", "header-800.webp.b64",
  "header-1200.webp.b64", "header-1600.webp.b64"]
  .map((f) => { const fp = path.join(BASE, "assets", f);
    return fs.existsSync(fp) ? fs.readFileSync(fp, "utf8") : ""; }).join("");
const HEADER_V = assetVer(HEADER_SRC_TEXT);

function layout({ title, desc, path: p, body, active = "",
                  extraHead = "", topPage = false }) {
  const fullTitle = title ? `${title} | ${SITE}` : SITE;
  const nav = navHtml(active);
  // フッターには案内リンク・出典/免責文を置かない（2026-12-08 社長指示）。
  // 案内リンクはメニュー（navHtml）へ移設し、出典・免責の文章は
  // /about/ ページに集約した。フッター要素自体は下部ナビとの
  // クリアランス（padding）のため残す。
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${ORIGIN}${p}">
<meta property="og:title" content="${esc(fullTitle)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${SITE}">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"${SITE}","url":"${ORIGIN}/"}</script>
<link rel="preconnect" href="https://pagead2.googlesyndication.com" crossorigin>
<link rel="preload" as="image" href="/assets/header.webp?v=${HEADER_V}" imagesrcset="/assets/header-800.webp?v=${HEADER_V} 800w, /assets/header-1200.webp?v=${HEADER_V} 1200w, /assets/header-1600.webp?v=${HEADER_V} 1600w, /assets/header.webp?v=${HEADER_V} 2736w" imagesizes="(max-width: 1600px) 100vw, 1600px" fetchpriority="high">
<link rel="stylesheet" href="/style.css?v=${CSS_V}">
<link rel="icon" href="/favicon.ico?v=${ICON_V}" sizes="any">
<link rel="icon" type="image/png" href="/favicon.png?v=${ICON_V}">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=${ICON_V}">
<link rel="manifest" href="/site.webmanifest?v=${ICON_V}">
<meta name="theme-color" content="#ec4899">
${extraHead}${ADSENSE_CODE ? ADSENSE_CODE + "\n" : ""}</head>
<body>
<header><div class="hero"><a href="/"><img src="/assets/header.webp?v=${HEADER_V}" srcset="/assets/header-800.webp?v=${HEADER_V} 800w, /assets/header-1200.webp?v=${HEADER_V} 1200w, /assets/header-1600.webp?v=${HEADER_V} 1600w, /assets/header.webp?v=${HEADER_V} 2736w" sizes="(max-width: 1600px) 100vw, 1600px" width="2736" height="912" alt="${SITE}" fetchpriority="high" decoding="async"></a></div><div class="header-inner">
<div class="site-title"><a href="/">アイカツカード<span class="accent">買取＆相場</span>観測所</a></div>
<button class="menu-btn" id="menu-btn" type="button" aria-label="メニューを開く" aria-expanded="false" aria-controls="main-nav">☰</button>
<nav class="main" id="main-nav">${nav.main}</nav>
</div></header>
<main>
${adSlotDiv("top")}${withMidAds(body)}${adSlotDiv("bottom")}
</main>
<footer><div class="inner">
${p === "/" ? `<section style="margin:8px 0 4px;text-align:left"><h2 style="font-size:22px;font-weight:700;color:#1c1917;margin:0 0 10px">運営者のブログ</h2><p style="margin:0 0 8px"><a href="https://kurousagi-investor.com/" style="font-size:20px;color:#1a73e8;text-decoration:none">黒うさぎの秘密のアトリエ</a></p><p style="font-size:16px;color:#6b7280;line-height:1.6;margin:0">31歳で資産6,000万円を突破したとある投資家のブログ。海外旅行、トレカ投資、子育てなどセミリタイア生活のリアルを記録しています</p></section>` : ""}
</div></footer>
<nav class="bottom-nav">${nav.bottom}</nav>
<script src="/assets/app.js?v=${APP_V}"></script>
</body>
</html>`;
}

// ---------- 表示ヘルパー ----------
function chgBadge(pct, label = "") {
  if (pct == null) return "";
  const cls = pct > 0.05 ? "up" : pct < -0.05 ? "down" : "flat";
  const arrow = pct > 0.05 ? "▲" : pct < -0.05 ? "▼" : "―";
  const sign = pct > 0 ? "+" : "";
  return `<span class="chg ${cls}">${label}${arrow}${sign}${pct.toFixed(1)}%</span>`;
}
function sparkline(hist, w = 200, h = 40, color = "#ec4899") {
  if (!hist.length) return "";
  const dates = dateRange(hist[0].date, today);
  const vals = dates.map((d) => valueAt(hist, d)).filter((v) => v != null);
  if (vals.length < 2) {
    return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><line x1="2" y1="${h / 2}" x2="${w - 2}" y2="${h / 2}" stroke="#e7e5e4" stroke-width="2" stroke-dasharray="4 4"/></svg>`;
  }
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = max - min || 1;
  const pts = vals.map((v, i) =>
    `${(2 + i / (vals.length - 1) * (w - 4)).toFixed(1)},${(h - 3 - (v - min) / span * (h - 6)).toFixed(1)}`);
  const up = vals[vals.length - 1] >= vals[0];
  const stroke = color || (up ? "#dc2626" : "#2563eb");
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${pts.join(" ")}" fill="none" stroke="${stroke}" stroke-width="2"/></svg>`;
}
// サムネイルの表示サイズ（クラス→[幅, 高さ] px）。ラブカ観測所と
// 同じ理由（端末側の古いCSSキャッシュ対策）で、width/height 属性＋
// インライン style でも img に直接持たせる。
const THUMB_SIZE = {
  thumb: [54, 76], "thumb-l": [80, 113],
  "thumb-s": [32, 45], "thumb-xs": [20, 28],
};
function thumbHtml(item, cls = "thumb") {
  const s = THUMB_SIZE[cls];
  const isMain = cls === "card-photo";
  const sizeAttr = s
    ? ` width="${s[0]}" height="${s[1]}" style="width:${s[0]}px;height:${s[1]}px;object-fit:cover"`
    : isMain ? ` width="190" height="268"` : "";
  const phStyle = s
    ? ` style="width:${s[0]}px;height:${s[1]}px;display:inline-flex;align-items:center;justify-content:center"`
    : "";
  if (item.image_url) {
    return `<img class="${cls}" src="${esc(item.image_url)}" alt="${esc([item.name, item.card_code || item.code, item.rarity, item.parallel ? "パラレル" : "", item.variant].filter(Boolean).join(" ") + " カード画像")}" ${isMain ? `fetchpriority="high"` : `loading="lazy"`} decoding="async"${sizeAttr}>`;
  }
  return `<span class="${cls} ph"${phStyle}>画像なし</span>`;
}
function chipsHtml(c) {
  return `<span class="chip rarity">${esc(c.rarity || "—")}</span>` +
    `<span class="chip">${esc(c.series_name)}</span>` +
    (c.parallel ? `<span class="chip">パラレル</span>` : "") +
    (c.variant ? `<span class="chip">${esc(c.variant)}</span>` : "");
}
// 判定バッジの描画。key="none"（価格未取得）は描画しない（2026-12-08
// 社長指示：在庫が無いだけなのに当サイトのエラーのように見えるため）。
// 判定そのもの（judge() の key/label の計算）は従来どおりで、変えるのは
// 描画だけ。
function judgeBadge(j, extra = "") {
  return j.key === "none" ? ""
    : `<span class="badge ${j.key}"${extra}>${esc(j.label)}</span>`;
}
// 品質ガード（PDCA 2026-12-13、全観測所共通）: 変動率バッジは
// カード行に表示する価格（表示価格）の横に出る。表示価格が無い
// （「—」）のに、別系列（買取等）の変動率だけが出ると「価格が
// 無いのに高騰」表示になる（アイカツ E1-79 社長指摘。原因は
// baseHist のフォールバック系列で chg を計算し、表示価格の有無を
// 選定・描画のどちらでも見ていなかったこと）。
// 対策は二重: (1) トレンド選定は表示価格があるカードだけ、
// (2) バッジ描画も表示価格が無ければ出さない。
function hasDispPrice(c) { return c.furima?.price > 0 && !(c.fstat && c.fstat.count === 0); }
function cardHtml(c, rank = null, thumbCls = "thumb", trend = null) {
  const bh = baseHist(c);
  // トレンド欄から呼ばれた場合のバッジ: 選定に使った期間（前日比 or
  // 週間比）の変動率を表示し、週間比のカードには「週間」タグを付ける。
  // 通常表示は従来どおり前日比（chg1）。
  const trendBadge = !hasDispPrice(c) ? "" : trend
    ? chgBadge(trend.pct) + (trend.weekly ? ` <span class="ptag">週間</span>` : "")
    : (hasDispPrice(c) ? chgBadge(c.chg1) : "");
  const buyRow = c.buyFc
    ? `<div class="price-row"><span>買取（フルコンプ）</span><b>${yen(c.buyFc.price)}</b></div>`
    : `<div class="price-row"><span>買取目安（PRICE BASE）</span><b>${c.buyPb ? yen(c.buyPb.price) : "—"}</b></div>`;
  return `<div class="card">
<div class="card-top">${thumbHtml(c, thumbCls)}<div class="card-main">
<div class="name">${rank != null ? `<span class="rank-badge${rank <= 3 ? " r" + rank : ""}">${rank}</span>` : ""}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a></div>
<div class="code">${esc(c.card_code)}${c.variant ? "（" + esc(c.variant) + "）" : ""}</div>
${chipsHtml(c)}
</div></div>
<div class="price-row"><span>フリマ相場</span><span><b>${c.furima ? yen(c.furima.price) : "—"}</b> ${trendBadge}</span></div>
<div class="price-row"><span>出品数</span><b>${c.fstat ? c.fstat.count + "件" : "—"}</b></div>
${buyRow}
${sparkline(bh)}
${c.judge.key === "none" ? "" : `<div style="margin-top:8px">${judgeBadge(c.judge)}</div>`}
</div>`;
}
// 価格チャート（軸ラベル付き）。series: [{label,color,hist}]
function priceChart(series, { height = 220 } = {}) {
  const all = series.flatMap((s) => s.hist);
  if (!all.length) return "";
  const W = 880, H = height, PL = 74, PR = 12, PT = 12, PB = 26;
  const t0 = Date.parse(firstDate);
  // 記録が当日分しかない系列でも繰り越しの線が引けるよう、その
  // 場合のみ右端を1日分広げる（2026-12-07 アイプリで発生）。
  const needsPad = series.some((s) => {
    const r = s.hist.filter((h) => h.price != null && h.price > 0);
    return r.length && r[0].date >= today;
  });
  const t1 = Math.max(Date.parse(today), t0 + 86400000) + (needsPad ? 86400000 : 0);
  const prices = all.map((h) => h.price).filter((v) => v != null && v > 0);
  if (!prices.length) return "";
  let min = Math.min(...prices), max = Math.max(...prices);
  if (min === max) { min = Math.floor(min * 0.9); max = Math.ceil(max * 1.1) || 1; }
  const pad = (max - min) * 0.08;
  min = Math.max(0, min - pad); max = max + pad;
  const x = (d) => PL + (Date.parse(d) - t0) / (t1 - t0) * (W - PL - PR);
  const y = (p) => PT + (1 - (p - min) / (max - min)) * (H - PT - PB);
  const grid = [0, 0.5, 1].map((f) => {
    const v = min + (max - min) * f;
    return `<line x1="${PL}" y1="${y(v)}" x2="${W - PR}" y2="${y(v)}" stroke="#f9e2ee"/><text x="${PL - 6}" y="${y(v) + 4}" font-size="11" fill="#a8a29e" text-anchor="end">${yen(Math.round(v))}</text>`;
  }).join("");
  // 描画は「最後に価格が付いた記録を当日まで繰り越し」で行う。
  // 変化日だけ記録する方式では記録1件の系列が1点ポリラインになり
  // 線が見えなくなる事故があった（2026-12-07 社長指摘・比較ページ）。
  // NULL 行は価格なしへの状態変化マーカーで価格の「記録」ではない
  // ため読み飛ばし、実記録点にはドットを打って判読可能にする。
  const lines = series.map((s) => {
    const recs = s.hist.filter((h) => h.price != null && h.price > 0);
    if (!recs.length) return "";
    const chartVal = (d) => {
      let v = null;
      for (const h of s.hist) {
        if (h.date > d) break;
        if (h.price != null) v = h.price;
      }
      return v;
    };
    const dates = dateRange(recs[0].date, recs[0].date >= today ? addDays(today, 1) : today);
    const pts = dates.map((d) => `${x(d).toFixed(1)},${y(chartVal(d)).toFixed(1)}`);
    const dots = recs.map((h) =>
      `<circle cx="${x(h.date).toFixed(1)}" cy="${y(h.price).toFixed(1)}" r="4" fill="${s.color}" stroke="#fff" stroke-width="1.5"/>`);
    return `<polyline points="${pts.join(" ")}" fill="none" stroke="${s.color}" stroke-width="2.5"/>${dots.join("")}`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;background:#fff" role="img" aria-label="価格推移グラフ">
${grid}${lines}
<text x="${PL}" y="${H - 6}" font-size="11" fill="#a8a29e">${firstDate}</text>
<text x="${x(today)}" y="${H - 6}" font-size="11" fill="#a8a29e" text-anchor="end">${today}</text>
</svg>
<div class="legend">${series.filter((s) => s.hist.length).map((s) =>
  `<span><span class="sw" style="background:${s.color}"></span>${esc(s.label)}</span>`).join("")}</div>`;
}
// 指数チャート。series: [{date, value}]
function indexChart(series, color = "#db2777") {
  const pts0 = series.filter((s) => s.value != null);
  if (!pts0.length) return "";
  const W = 880, H = 240, PL = 56, PR = 12, PT = 12, PB = 26;
  const t0 = Date.parse(firstDate);
  const t1 = Math.max(Date.parse(today), t0 + 86400000);
  let min = Math.min(...pts0.map((s) => s.value));
  let max = Math.max(...pts0.map((s) => s.value));
  if (min === max) { min -= 1; max += 1; }
  const pad = (max - min) * 0.15;
  min -= pad; max += pad;
  const x = (d) => PL + (Date.parse(d) - t0) / (t1 - t0) * (W - PL - PR);
  const y = (v) => PT + (1 - (v - min) / (max - min)) * (H - PT - PB);
  const grid = [0, 0.5, 1].map((f) => {
    const v = min + (max - min) * f;
    return `<line x1="${PL}" y1="${y(v)}" x2="${W - PR}" y2="${y(v)}" stroke="#f9e2ee"/><text x="${PL - 6}" y="${y(v) + 4}" font-size="11" fill="#a8a29e" text-anchor="end">${v.toFixed(1)}</text>`;
  }).join("");
  const pts = pts0.map((s) => `${x(s.date).toFixed(1)},${y(s.value).toFixed(1)}`);
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;background:#fff" role="img" aria-label="指数推移グラフ">
${grid}
<line x1="${PL}" y1="${y(100)}" x2="${W - PR}" y2="${y(100)}" stroke="#d6d3d1" stroke-dasharray="4 4"/>
<polyline points="${pts.join(" ")}" fill="none" stroke="${color}" stroke-width="2.5"/>
${pts0.map((s) => `<circle cx="${x(s.date).toFixed(1)}" cy="${y(s.value).toFixed(1)}" r="4" fill="${color}" stroke="#fff" stroke-width="1.5"/>`).join("")}
<text x="${PL}" y="${H - 6}" font-size="11" fill="#a8a29e">${firstDate}</text>
<text x="${W - PR}" y="${H - 6}" font-size="11" fill="#a8a29e" text-anchor="end">${today}</text>
</svg>`;
}

function writePage(relPath, html) {
  const full = path.join(DIST, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, html);
}
const sitemapUrls = [];
function page(relPath, urlPath, title, desc, body, opts = {}) {
  writePage(relPath, layout({ title, desc, path: urlPath, body, ...opts }));
  sitemapUrls.push(urlPath);
}

// ---------- トップ ----------
const byFurimaDesc = [...pubs].sort((a, b) =>
  (b.furima?.price ?? 0) - (a.furima?.price ?? 0));
const byBuyFcDesc = [...pubs].sort((a, b) =>
  (b.buyFc?.price ?? 0) - (a.buyFc?.price ?? 0));
const byBuyPbDesc = [...pubs].sort((a, b) =>
  (b.buyPb?.price ?? 0) - (a.buyPb?.price ?? 0));
const movers = pubs.filter((c) => c.hasImage && hasDispPrice(c) && c.chg1 != null && Math.abs(c.chg1) > 0.05);
// 高騰/下落は符号で分けてから並べる。混在プールの両端を切ると、片方向の
// 該当が8件未満（0件の日は特に）の日に反対向きのカードが混入する
// （2026-12-08 ラブカで社長発見：下落トレンド1位に +20.0% の上昇カード）。
// バッジ（chg1 の符号）と欄の向きが常に一致するよう、選定時点で分離する。
// 週間比での補充（2026-12-08 社長決定）: 前日比だけでは片方向が 0 件に
// なる日があり欄が空くため、前日比で 8 件に足りない分は週間比（chg7）
// から同符号のカードを変動幅順に補充する。chg7 は changePct(hist, 7) で
// 「7日前以前で最も新しい記録価格」と最新価格の比較（履歴が7日に満た
// ないカードは null で対象外）。前日比で載ったカードは重複させない。
// 補充カードはバッジ％を週間比に合わせ、「週間」タグで区別する
// （cardHtml の trend 引数）。選定結果は {c, pct, weekly} の配列。
const TREND_MAX = 8;
function trendPicks(sign) {
  const inSign = (v) => v != null && (sign > 0 ? v > 0.05 : v < -0.05);
  const picks = movers.filter((c) => inSign(c.chg1))
    .sort((a, b) => Math.abs(b.chg1) - Math.abs(a.chg1))
    .slice(0, TREND_MAX)
    .map((c) => ({ c, pct: c.chg1, weekly: false }));
  if (picks.length < TREND_MAX) {
    const used = new Set(picks.map((p) => p.c.code));
    const fill = pubs.filter((c) =>
      c.hasImage && hasDispPrice(c) && !used.has(c.code) && inSign(c.chg7f))
      .sort((a, b) => Math.abs(b.chg7f) - Math.abs(a.chg7f));
    for (const c of fill) {
      if (picks.length >= TREND_MAX) break;
      picks.push({ c, pct: c.chg7f, weekly: true });
    }
  }
  return picks;
}
const risers = trendPicks(1);
const fallers = trendPicks(-1);
// 再発防止ガード: 表示価格の無いカードがトレンドに混入したら警告
// （hasDispPrice フィルタが外れた場合に当日気づくため）。
for (const p of [...risers, ...fallers]) {
  if (!hasDispPrice(p.c)) {
    console.warn(`⚠⚠⚠ [品質ガード] 表示価格なしカードがトレンドに混入: ${p.c.code} ${p.c.name}`);
  }
}
// 空欄パネルの出し分け: 前日比・週間比のどちらかで変動が記録されて
// いれば「ありませんでした」、どちらの変動も無い観測初期だけ案内文。
const anyTrendMove = pubs.some((c) => c.hasImage &&
  ((c.chg1 != null && Math.abs(c.chg1) > 0.05) ||
   (c.chg7f != null && Math.abs(c.chg7f) > 0.05)));
// 価格変化が一度でも記録されたか（プレースホルダ文の出し分け用）。
// 変化の記録があるのに「記録され次第表示します」と出すのは誤り
// （2026-12-10 社長指摘）。anyTrendMove が false でも、記録自体は
// 存在するケース（変動が相殺されて現在値が開始時点と同水準等）を
// 拾うため、履歴そのものを見る。
const anyRecordedChange = pubs.some((c) => {
  const prices = baseHist(c).filter((h) => h.price != null)
    .map((h) => h.price);
  return prices.length > 1 &&
    Math.min(...prices) !== Math.max(...prices);
});
// 再発防止ガード: 履歴が2日以上あり価格変化の記録も存在するのに、
// トレンドが両方向とも空なら生成ロジック側の異常として警告する。
if (recordDays >= 2 && anyRecordedChange &&
    risers.length === 0 && fallers.length === 0) {
  console.warn("⚠⚠⚠ [品質ガード] 価格変化の記録があるのに高騰・下落トレンドが両方とも空です（トレンド生成ロジックの異常の可能性）");
}

const newest = [...pubs].filter((c) => c.hasImage).sort((a, b) =>
  b.first_seen.localeCompare(a.first_seen) ||
  (b.basePrice ?? 0) - (a.basePrice ?? 0)).slice(0, 8);
const furimaCovered = pubs.filter((c) => c.furima).length;
const indexChg = indexNow && indexPrev?.value
  ? (indexNow.value - indexPrev.value) / indexPrev.value * 100 : null;

// ---------- 姉妹サイト相互リンク（2026-12-07 社長承認、2026-12-08 拡張） ----------
// リンクはメニュー（navHtml）にのみ置く（2026-12-08 社長指示で本文の
// カード枠は廃止。姉妹サイトが今後増えていくため）。
// 2026-12-08 社長指示で相互リンク網を拡張：アイプリ観測所（2026-12-07公開済み）と
// 本家ブログ「黒うさぎの秘密のアトリエ」・「ポイ活ラボ」を追加。AIブログは対象外。
const SISTER_SITES = [
  { key: "rabuka", name: "ラブカ買取＆販売価格観測所", url: "https://rabuka.kurousagi-investor.com/", desc: "ラブライブ！カードゲーム（ラブカ）の販売価格・買取目安を毎日記録" },
  { key: "horoka", name: "ホロカ買取＆販売価格観測所", url: "https://horoka.kurousagi-investor.com/", desc: "ホロライブ オフィシャルカードゲーム（ホロカ）の販売価格・買取目安を毎日記録" },
  { key: "aikatsu", name: "アイカツ買取＆販売価格観測所", url: "https://aikatsu.kurousagi-investor.com/", desc: "アイカツカードのフリマ相場・買取価格を毎日記録" },
  { key: "aipri", name: "アイプリカード買取＆相場観測所", url: "https://aipri.kurousagi-investor.com/", desc: "アイプリカードの買取価格・フリマ相場を毎日記録" },
  { key: "honke", name: "黒うさぎの秘密のアトリエ", url: "https://kurousagi-investor.com/", desc: "運営者の本家ブログ。資産運用とセミリタイアの記録" },
  { key: "poikatsu", name: "ポイ活ラボ", url: "https://poikatsu-lab.blog/", desc: "ポイ活のお得な紹介プログラムを横断比較するサイト" },
];
// ---------- クライアント用データ ----------
const clientData = {
  generated: today,
  cards: pubs.map((c) => ({
    code: c.code, name: c.name, rarity: c.rarity || "—",
    cardCode: c.card_code,
    img: c.image_url ?? null,
    series: c.series_name, seriesKey: c.series,
    furima: c.furima?.price ?? null,
    mean: c.fstat?.mean ?? null,
    count: c.fstat ? c.fstat.count : null,
    buyFc: c.buyFc?.price ?? null, buyPb: c.buyPb?.price ?? null,
    chg1: c.chg1, chg7: c.chg7, chg30: c.chg30,
    // key="none"（価格未取得）のラベルはクライアントへも渡さない
    judgeKey: c.judge.key, judgeLabel: c.judge.key === "none" ? "" : c.judge.label,
    url: `/card/${slug(c.code)}/`,
    hist: baseHist(c).map((h) => [h.date, h.price]),
  })),
};
const CARDS_DATA_JS =
  "window.AIKATSU_DATA = " + JSON.stringify(clientData) + ";\n";
const DATA_V = assetVer(CARDS_DATA_JS);

page("index.html", "/", "",
  `アイカツカードのフリマ相場・買取価格を毎日記録。収録${pubs.length}種、価格指数・高騰下落ランキング・買い時判定。`,
  `<div class="hero-panel">
<h1>アイカツカードの相場を、ひと目でチェック</h1>
<p>データカードダス アイカツ！（アンコール＋旧シリーズ）のカードについて、Yahoo!フリマの出品相場とショップ買取価格を毎日記録し、価格の推移・高騰下落トレンド・買い時をカード別に確認できます。記録は${firstDate}開始、現在${recordDays}日分です。</p>
<div class="stats">
<div class="stat"><div class="num">${pubs.length.toLocaleString()}</div><div class="label">収録カード（種）</div></div>
<div class="stat"><div class="num">${furimaCovered.toLocaleString()}</div><div class="label">フリマ相場が立ったカード（種）</div></div>
<div class="stat"><div class="num">${todayStored.toLocaleString()}</div><div class="label">本日の変動記録（件）</div></div>
<div class="stat"><div class="num">${indexNow ? indexNow.value.toFixed(2) : "—"}</div><div class="label">アイカツ指数 ${chgBadge(indexChg)}</div></div>
<div class="stat"><div class="num">${recordDays}日</div><div class="label">観測日数（更新中）</div></div>
</div>
</div>

<h2>高額ランキング（フリマ相場）</h2>
<div class="cards">${byFurimaDesc.filter((c) => c.furima && c.hasImage).slice(0, 12).map((c, i) => cardHtml(c, i + 1, "thumb-l")).join("")}</div>
<p><a href="/ranking/">高額ランキングをもっと見る →</a>　<a href="/all-card/">カード一覧で探す →</a></p>

<h2>高騰トレンド（${risers.some((p) => p.weekly) ? "前日比＋週間" : "前日比"}）</h2>
${risers.length
    ? `<div class="cards">${risers.map((p, i) => cardHtml(p.c, i + 1, "thumb", p)).join("")}</div>`
    : `<div class="panel muted">${anyTrendMove || anyRecordedChange ? "前日比で価格が上昇したカードはありませんでした。" : `観測${recordDays}日目のため、変動ランキングは価格の変化が記録され次第表示します（高騰・下落は履歴2日目以降に有効化）。`}</div>`}

<h2>下落トレンド（${fallers.some((p) => p.weekly) ? "前日比＋週間" : "前日比"}）</h2>
${fallers.length
    ? `<div class="cards">${fallers.map((p, i) => cardHtml(p.c, i + 1, "thumb", p)).join("")}</div>`
    : `<div class="panel muted">${anyTrendMove || anyRecordedChange ? "前日比で価格が下落したカードはありませんでした。" : `観測${recordDays}日目のため、変動ランキングは価格の変化が記録され次第表示します。`}</div>`}

<h2>新着収録カード<a class="more-link" href="/all-card/">もっと見る</a></h2>
<div class="hscroll hscroll-cards">${newest.map((c) => cardHtml(c)).join("")}</div>

<h2>シリーズから探す<a class="more-link" href="/series/">もっと見る</a></h2>
<div class="hscroll hscroll-packs">${seriesList.map((p) =>
  `<div class="card"><div class="name"><a href="/series/${p.key}/">${esc(p.name)}</a></div><div class="muted">${p.members.length}種収録</div></div>`).join("")}</div>

<h2>レアリティから探す<a class="more-link" href="/rarity/">もっと見る</a></h2>
<p>${rarityList.map(([r, ms]) =>
  `<a class="chip rarity" href="/rarity/${raritySlug(r)}/">${esc(r)}（${ms.length}）</a>`).join(" ")}</p>
${(RAKUTEN_GOODS.items || []).length ? `<h2>アイカツ関連商品</h2>
<div class="hscroll hscroll-goods">${(RAKUTEN_GOODS.items || []).map((g) => goodsHtml(g)).join("")}</div>` : ""}`,
  { active: "home", topPage: true });

// ---------- カード一覧 ----------
page("all-card/index.html", "/all-card/", "アイカツカード一覧｜カードの値段・買取価格・相場",
  `アイカツカード収録${pubs.length}種のフリマ相場・買取価格一覧。検索・シリーズ/レアリティ絞り込み・価格/変動率ソート。`,
  `<h1>カード一覧</h1>
<p class="muted">買取表に載る${pubs.length}種を収録。価格は${today}時点の記録です。</p>
<div class="controls">
<input type="search" id="q" placeholder="カード名・型番で検索（例：オデットスワン / E1-30 / PA-006）" aria-label="カード検索">
<select id="pack" aria-label="シリーズで絞り込み"><option value="">すべてのシリーズ</option>${seriesList.map((p) =>
  `<option value="${esc(p.key)}">${esc(p.name)}</option>`).join("")}</select>
<select id="rarity" aria-label="レアリティで絞り込み"><option value="">すべてのレアリティ</option>${rarityList.map(([r]) =>
  `<option value="${esc(r)}">${esc(r)}</option>`).join("")}</select>
<select id="sort" aria-label="並び替え">
<option value="furima-desc">フリマ相場が高い順</option>
<option value="furima-asc">フリマ相場が安い順</option>
<option value="buy-desc">買取価格が高い順</option>
<option value="chg-desc">変動率（前日比）が高い順</option>
<option value="chg-asc">変動率（前日比）が低い順</option>
<option value="name">名前順</option>
</select>
</div>
<p class="muted" id="count"></p>
<div class="cards" id="results"></div>
<p style="text-align:center;margin-top:18px"><button class="btn ghost" id="more" type="button">もっと見る</button></p>
<details style="margin-top:24px"><summary>収録カード全${pubs.length}種のリンク一覧</summary>
<ul>${[...pubs].sort((a, b) => a.name.localeCompare(b.name, "ja")).map((c) =>
  `<li><a href="/card/${slug(c.code)}/">${esc(c.name)}（${esc(c.card_code)}）の値段・フリマ相場・買取価格</a></li>`).join("")}</ul>
</details>
<script src="/assets/cards-data.js?v=${DATA_V}"></script>
<script>
(function(){
  var DATA = window.AIKATSU_DATA.cards;
  var q = document.getElementById('q'), pack = document.getElementById('pack'),
      rarity = document.getElementById('rarity'), sort = document.getElementById('sort'),
      results = document.getElementById('results'), count = document.getElementById('count'),
      more = document.getElementById('more');
  var shown = 60, current = DATA;
  function yen(n){ return n==null ? '—' : '¥' + n.toLocaleString('ja-JP'); }
  function chg(p){
    if (p==null) return '';
    var cls = p>0.05?'up':p<-0.05?'down':'flat';
    var arrow = p>0.05?'▲':p<-0.05?'▼':'―';
    return '<span class="chg '+cls+'">'+arrow+(p>0?'+':'')+p.toFixed(1)+'%</span>';
  }
  function spark(hist){
    if (!hist || hist.length<2) return '<svg class="spark" width="200" height="40" viewBox="0 0 200 40"><line x1="2" y1="20" x2="198" y2="20" stroke="#e7e5e4" stroke-width="2" stroke-dasharray="4 4"/></svg>';
    var vals = hist.map(function(h){return h[1];});
    var min = Math.min.apply(null,vals), max = Math.max.apply(null,vals), span = (max-min)||1;
    var pts = vals.map(function(v,i){ return (2+i/(vals.length-1)*196).toFixed(1)+','+(37-(v-min)/span*34).toFixed(1); }).join(' ');
    return '<svg class="spark" width="200" height="40" viewBox="0 0 200 40"><polyline points="'+pts+'" fill="none" stroke="#ec4899" stroke-width="2"/></svg>';
  }
  function thumb(c){
    return c.img ? '<img class="thumb" width="54" height="76" style="width:54px;height:76px;object-fit:cover" src="'+c.img+'" alt="'+String((c.name||'')+' '+(c.cardCode||c.code||'')+' '+(c.rarity||'')+' カード画像').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;')+'" loading="lazy" decoding="async">'
                 : '<span class="thumb ph" style="width:54px;height:76px;display:inline-flex;align-items:center;justify-content:center">画像なし</span>';
  }
  function buyOf(c){ return c.buyFc != null ? c.buyFc : c.buyPb; }
  function buyLabel(c){ return c.buyFc != null ? '買取（フルコンプ）' : '買取目安'; }
  function render(){
    count.textContent = current.length + '件';
    results.innerHTML = current.slice(0, shown).map(function(c){
      return '<div class="card"><div class="card-top">' + thumb(c) + '<div class="card-main">' +
      '<div class="name"><a href="'+c.url+'">'+c.name+'</a></div>' +
      '<div class="code">'+c.cardCode+'</div>' +
      '<span class="chip rarity">'+c.rarity+'</span><span class="chip">'+c.series+'</span></div></div>' +
      '<div class="price-row"><span>フリマ相場</span><span><b>'+yen(c.furima)+'</b> '+(c.furima==null?'':chg(c.chg1))+'</span></div>' +
      '<div class="price-row"><span>出品数</span><b>'+(c.count==null?'—':c.count+'件')+'</b></div>' +
      '<div class="price-row"><span>'+buyLabel(c)+'</span><b>'+yen(buyOf(c))+'</b></div>' +
      spark(c.hist) +
      (c.judgeKey==='none' ? '' : '<div style="margin-top:8px"><span class="badge '+c.judgeKey+'">'+c.judgeLabel+'</span></div>')+'</div>';
    }).join('');
    more.style.display = current.length > shown ? '' : 'none';
  }
  function apply(){
    function norm(v){ return String(v||'').toLowerCase().replace(/[\\s\u3000]+/g,''); }
    var s = norm(q.value);
    current = DATA.filter(function(c){
      if (pack.value && c.seriesKey !== pack.value) return false;
      if (rarity.value && c.rarity !== rarity.value) return false;
      if (s && norm(c.name).indexOf(s)<0 && norm(c.cardCode).indexOf(s)<0 &&
          norm(c.rarity)!==s && norm(c.series).indexOf(s)<0) return false;
      return true;
    });
    var key = sort.value;
    current.sort(function(a,b){
      if (key==='furima-desc') return (b.furima??-1)-(a.furima??-1);
      if (key==='furima-asc') return (a.furima??1e12)-(b.furima??1e12);
      if (key==='buy-desc') return (buyOf(b)??-1)-(buyOf(a)??-1);
      if (key==='chg-desc') return (b.chg1??-1e9)-(a.chg1??-1e9);
      if (key==='chg-asc') return (a.chg1??1e9)-(b.chg1??1e9);
      return a.name.localeCompare(b.name,'ja');
    });
    shown = 60;
    render();
  }
  [q,pack,rarity,sort].forEach(function(el){ el.addEventListener('input', apply); el.addEventListener('change', apply); });
  more.addEventListener('click', function(){ shown += 60; render(); });
  apply();
})();
</script>`,
  { active: "all" });

// ---------- 指数 ----------

// 入れ替え履歴・市況解説（データから自動生成）:
// 組み入れ日ごとに指数値・変化・1位交代・新規組み入れ上位・除外を出す。
function indexHistoryHtml(priceLabel) {
  const fmtChg = (cur, past) => {
    if (cur == null || past == null || past === 0) return "—";
    const pt = cur - past;
    const pct = pt / past * 100;
    const sign = pt > 0 ? "+" : "";
    return `${sign}${pt.toFixed(2)}（${sign}${pct.toFixed(1)}%）`;
  };
  const cardLink = (m) => `<a href="/card/${slug(m.card.code)}/">${esc(m.card.name)}</a>（${yen(m.basePrice)}）`;
  const entries = indexSegments.map((seg, i) => {
    const prev = i > 0 ? indexSegments[i - 1] : null;
    const total = seg.members.reduce((sum, m) => sum + m.basePrice, 0);
    const value = indexDivisor > 0 ? Math.round(total / indexDivisor * 10000) / 100 : null;
    const seriesIdx = indexSeries.findIndex((s) => s.date === seg.start);
    const prevDayValue = seriesIdx > 0 ? indexSeries[seriesIdx - 1].value : null;
    const prevTotal = prev ? prev.members.reduce((sum, m) => sum + m.basePrice, 0) : null;
    const prevValue = prev && indexDivisor > 0 ? Math.round(prevTotal / indexDivisor * 10000) / 100 : null;
    const top = seg.members[0] || null;
    const prevTop = prev ? (prev.members[0] || null) : null;
    const prevCodes = new Set(prev ? prev.members.map((m) => m.card.code) : []);
    const codes = new Set(seg.members.map((m) => m.card.code));
    const entrants = prev ? seg.members.filter((m) => !prevCodes.has(m.card.code)) : seg.members.slice();
    const excluded = prev ? prev.members.filter((m) => !codes.has(m.card.code)) : [];
    let commentary;
    if (!prev) {
      commentary = `初回組み入れ。基準日の上位${seg.members.length}枚の総額${yen(total)}を除数として固定した。1位は${top ? esc(top.card.name) : "—"}（${top ? yen(top.basePrice) : "—"}）。`;
    } else {
      const parts = [];
      if (top && prevTop && top.card.code !== prevTop.card.code) {
        let tenure = 0;
        for (let j = i - 1; j >= 0; j--) {
          const t = indexSegments[j].members[0];
          if (t && t.card.code === prevTop.card.code) tenure++;
          else break;
        }
        parts.push(tenure >= 2
          ? `今回は長らく1位だった${esc(prevTop.card.name)}を${esc(top.card.name)}が超えた。`
          : `今回は前回1位だった${esc(prevTop.card.name)}を${esc(top.card.name)}が超えた。`);
      } else if (top) {
        parts.push(`1位は${esc(top.card.name)}が維持した。`);
      }
      if (prevDayValue != null && value != null) {
        parts.push(`入れ替え前日の指数${prevDayValue.toFixed(2)}から${value.toFixed(2)}へ${fmtChg(value, prevDayValue)}動いた。組み入れ総額は${yen(total)}で、除数は基準日の総額${yen(indexDivisor)}のまま固定しているため、総額の増減がそのまま指数に表れる。`);
      }
      parts.push(`新規組み入れ${entrants.length}種、除外${excluded.length}種。`);
      commentary = parts.join("");
    }
    return { seg, prev, total, value, prevDayValue, prevValue, entrants, excluded, commentary };
  });
  const rows = entries.slice().reverse().map((e) => `<div class="panel" style="margin-top:12px">
<h3>${e.seg.start}組み入れ</h3>
<p>指数値 <b>${e.value != null ? e.value.toFixed(2) : "—"}</b>（入れ替え前日比 ${fmtChg(e.value, e.prevDayValue)}／前回組み入れ時比 ${fmtChg(e.value, e.prevValue)}）</p>
<p>${e.commentary}</p>
<p><b>新規組み入れ上位：</b>${e.entrants.length ? e.entrants.slice(0, 5).map(cardLink).join("、") : "なし"}</p>
<p><b>除外されたカード：</b>${e.excluded.length ? e.excluded.slice(0, 5).map(cardLink).join("、") : "なし"}</p>
</div>`).join("\n");
  return `<h2>入れ替え履歴・市況解説</h2>
<p class="muted">組み入れのたびに、指数が跳ねた理由が分かるよう、組み入れ日・指数値・前回からの変化・1位の交代・新規組み入れ上位・除外されたカードを価格データから自動生成しています（${priceLabel}基準）。</p>
${rows}`;
}

function indexStats(series) {
  const vals = series.filter((s) => s.value != null);
  if (!vals.length) return "";
  const cur = vals[vals.length - 1].value;
  const chg = (days) => {
    const past = vals.filter((s) => s.date <= addDays(today, -days)).pop();
    if (!past || vals[0].date > addDays(today, -days)) return null;
    return (cur - past.value) / past.value * 100;
  };
  return `<div class="stats">
<div class="stat"><div class="num">${cur.toFixed(2)}</div><div class="label">現在値（${today}）</div></div>
<div class="stat"><div class="num">${chgBadge(chg(1)) || "—"}</div><div class="label">前日比</div></div>
<div class="stat"><div class="num">${chgBadge(chg(7)) || "—"}</div><div class="label">7日変動</div></div>
<div class="stat"><div class="num">${chgBadge(chg(30)) || "—"}</div><div class="label">30日変動</div></div>
</div>`;
}

page("chart-index/index.html", "/chart-index/", "アイカツカード指数｜カード価格指数・相場の動き",
  `アイカツカードのフリマ相場上位${INDEX_SIZE}種の価格指数。組み入れは毎週月曜、指数は毎日更新。除数は基準日の総額で固定。基準日${firstDate}=100。`,
  `<h1>アイカツ指数</h1>
<p class="muted">除数は基準日の総額で固定、組み入れは毎週更新、指数は毎日更新します。在庫切れで当日価格が取れないカードも、直近価格で組み入れ判定と総額計算に入れます（価格が一度も取れていないカードだけ除外）。組み入れ（構成銘柄の入れ替え）は毎週月曜にその時点のフリマ相場（中央値）上位${indexMembers.length}種へ更新し、指数値は「現在の組み入れ${indexMembers.length}枚の総額 ÷ 基準日（${firstDate}）の上位${INDEX_SIZE}枚の総額 × 100」で計算します。基準日＝100、除数（基準日の総額）は${yen(indexDivisor)}で固定し、現在は${indexSegmentStart}組み入れ分です。<a href="/chart-index/about/">指数の定義・計算方法 →</a></p>
${indexStats(indexSeries)}
<div class="panel" style="margin-top:16px">${indexChart(indexSeries)}</div>
${indexHistoryHtml("フリマ相場")}
<h2>構成銘柄（${indexSegmentStart}組み入れ・フリマ相場（中央値）上位${indexMembers.length}種）</h2>
<table><tr><th>カード</th><th>レアリティ</th><th>組み入れ日相場</th><th>現在相場</th><th>価格比</th></tr>
${indexMembers.map((m) => {
    const cur = valueAt(m.hist, today);
    const ratio = cur != null && cur > 0 ? cur / m.basePrice : null;
    return `<tr><td><a href="/card/${slug(m.card.code)}/">${esc(m.card.name)}</a><div class="code small muted">${esc(m.card.card_code)}</div></td><td>${esc(m.card.rarity || "—")}</td><td>${yen(m.basePrice)}</td><td>${yen(cur)}</td><td>${ratio != null ? (ratio * 100).toFixed(1) : "—"}</td></tr>`;
  }).join("")}
</table>`,
  { active: "index" });

page("chart-index/about/index.html", "/chart-index/about/", "指数の説明",
  "アイカツ指数の定義・計算方法・構成銘柄の選定基準。",
  `<h1>指数の説明</h1>
<h2>アイカツ指数とは</h2>
<p>アイカツ指数は、アイカツカードの高額カード全体の相場の動きをひとつの数字で表すための価格指数です。基準日（観測開始日の${firstDate}）を100とし、その後の価格変動を表します。</p>
<h2>計算方法</h2>
<ul>
<li><b>構成銘柄</b>：毎週月曜に、その時点でフリマ相場（Yahoo!フリマ出品価格の中央値）が記録されたカードのうち、相場上位${INDEX_SIZE}種へ入れ替えます。組み入れ日に相場が無いカードは構成に入れません。</li>
<li><b>指数値</b>：現在の組み入れ${INDEX_SIZE}枚の総額 ÷ 基準日の上位${INDEX_SIZE}枚の総額 × 100 です。除数は基準日の総額で固定、組み入れは毎週更新、指数は毎日更新します。在庫切れで当日価格が取れないカードも、直近価格で組み入れ判定と総額計算に入れます（価格が一度も取れていないカードだけ除外）。基準日（${firstDate}）の総額${yen(indexDivisor)}を除数として固定し、銘柄入れ替えの際も除数は調整しません。そのため、入れ替えで組み入れ銘柄の総額が基準日の2倍になれば、指数は200になります。</li>
<li><b>価格の扱い</b>：価格は変化した日だけ記録するため、記録の無い日は前回記録の価格をその日の価格として扱います。</li>
<li><b>更新</b>：組み入れは毎週月曜、指数値は毎日更新します（1日1回、価格記録と同時に再計算）。除数は基準日の総額で固定です。在庫切れでも直近価格で計算します。</li>
</ul>
<h2>注意</h2>
<p>指数は相場の方向感をつかむための目安です。個別カードの売買判断は、各カードページの価格推移と買い時判定をあわせてご覧ください。価格データの出典は<a href="/about/">このサイトについて</a>をご覧ください。</p>`,
  { active: "index" });

// ---------- ポートフォリオ（旧マイリスト。URL /mylist/ と保存キーは互換維持） ----------
page("mylist/index.html", "/mylist/", "ポートフォリオ",
"気になるアイカツカードを登録して価格と合計をまとめてチェック。",
`<h1>ポートフォリオ</h1>
<p class="muted">カードページの「ポートフォリオに追加」で登録したカードをここでまとめて確認できます。登録内容はこの端末のブラウザ内にだけ保存されます。</p>
<div id="totals" class="panel" style="display:none"></div>
<div id="undo" class="panel" style="display:none"></div>
<div id="empty" class="panel muted" style="display:none">まだ登録がありません。<a href="/all-card/">カード一覧</a>から気になるカードを追加してください。</div>
<div id="sortbar" style="display:none;margin:14px 0 10px;align-items:center;gap:8px;flex-wrap:wrap">
<label for="sort-select"><b>並び替え</b></label>
<select id="sort-select" style="padding:8px 10px;font-size:16px;border:1px solid #ddd6c4;border-radius:10px;background:#fff">
<option value="registered">登録順</option>
<option value="sell-desc">フリマ相場が高い順</option>
<option value="sell-asc">フリマ相場が低い順</option>
<option value="buy-desc">買取価格が高い順</option>
<option value="buy-asc">買取価格が低い順</option>
</select>
</div>
<div class="cards" id="results"></div>
<div class="panel" style="margin-top:14px">
<p style="margin:0 0 6px"><b>共有・引き継ぎ用URL</b></p>
<p class="muted small" style="margin:0 0 8px">登録リストはこの端末のブラウザ内に保存されます。下のURLをブックマークやメモに残しておくと、ブラウザや端末を変えても、そのURLを開くだけで今のリストを復元できます。</p>
<input type="text" id="share-url" readonly value="" style="width:100%;box-sizing:border-box;padding:8px">
</div>
<script src="/assets/cards-data.js?v=${DATA_V}"></script>
<script>
(function(){
var cards = {}; window.AIKATSU_DATA.cards.forEach(function(c){ cards[c.code]=c;});
// 引き継ぎURL（?c=コード列）で開かれたら、そのリストを現在のブラウザへ
// 復元する（2026-12-22 社長指示でラブカから横展開。ラブカは2026-12-10実装）。
// 保存キーは app.js の KEY（aikatsu-mylist）と一致させること。
// 復元後はパラメータを消し、再読み込みで再適用されないようにする。
try {
  if (typeof location !== 'undefined' && location.search) {
    var cm = /[?&]c=([^&]*)/.exec(location.search);
    if (cm) {
      var restored = decodeURIComponent(cm[1]).split(',').filter(function(x){ return cards[x] || boxes[x]; });
      try { localStorage.setItem('aikatsu-mylist', JSON.stringify(restored)); } catch(e) {}
      if (typeof history !== 'undefined' && history.replaceState) history.replaceState(null, '', location.pathname);
    }
  }
} catch(e) {}
var lastRemoved = null;
var results = document.getElementById('results'), empty = document.getElementById('empty');
// 並び替え（2026-12-20 社長指摘でラブカから横展開。ラブカは2026-12-13実装）：
// 登録順（従来）を残し、フリマ相場・買取価格の高額順／低額順を選べる。
// 選択は端末内に保存する。価格が無いものは方向によらず最後に置き、
// 同額は登録順を保つ。
var SORT_KEY = 'aikatsu-mylist-sort';
var sortMode = 'registered';
try { sortMode = localStorage.getItem(SORT_KEY) || 'registered'; } catch(e) {}
if (['registered','sell-desc','sell-asc','buy-desc','buy-asc'].indexOf(sortMode) < 0) sortMode = 'registered';
var sortSelect = document.getElementById('sort-select');
if (sortSelect) {
sortSelect.value = sortMode;
sortSelect.addEventListener('change', function(){
sortMode = sortSelect.value;
try { localStorage.setItem(SORT_KEY, sortMode); } catch(e) {}
render();
});
}
function priceOf(code, kind){
var c = cards[code];
if (!c) return null;
if (kind === 'buy') return c.buyFc != null ? c.buyFc : c.buyPb;
return c.furima;
}
function sortedList(list){
if (sortMode === 'registered') return list;
var kind = sortMode.indexOf('buy') === 0 ? 'buy' : 'sell';
var dir = sortMode.slice(-4) === 'desc' ? -1 : 1;
return list.map(function(code, i){ return { code: code, i: i, p: priceOf(code, kind) }; })
.sort(function(a, b){
if (a.p == null && b.p == null) return a.i - b.i;
if (a.p == null) return 1;
if (b.p == null) return -1;
return a.p !== b.p ? (a.p - b.p) * dir : a.i - b.i;
}).map(function(x){ return x.code; });
}
function yen(n){ return n==null? '—': '¥' + n.toLocaleString('ja-JP');}
function chg(p){
if (p==null) return '';
var cls = p>0.05?'up':p<-0.05?'down':'flat';
var arrow = p>0.05?'▲':p<-0.05?'▼':'―';
return '<span class="chg '+cls+'">'+arrow+(p>0?'+':'')+p.toFixed(1)+'%</span>';
}
function thumb(x){
return x.img ? '<img class="thumb" width="54" height="76" style="width:54px;height:76px;object-fit:cover" src="'+x.img+'" alt="'+String((x.name||'')+' '+(x.cardCode||x.code||'')+' '+(x.rarity||'')+' カード画像').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;')+'" loading="lazy" decoding="async">'
             : '<span class="thumb ph" style="width:54px;height:76px;display:inline-flex;align-items:center;justify-content:center">画像なし</span>';
}
function render(){
var list = window.AikatsuMylist.list();
empty.style.display = list.length? 'none': '';
// 合計表示（2026-12-08 社長指示）：販売価格は当サイトの販売側表示である
// フリマ相場、買取価格はマイリスト表示と同じ優先順位（フルコンプ買取
// → PRICE BASE買取目安）。価格が無いカードは合計に含めず件数を注記。
var totals = document.getElementById('totals');
if (totals) {
var sellSum = 0, buySum = 0, sellMiss = 0, buyMiss = 0;
list.forEach(function(code){
var c = cards[code];
if (!c) return;
if (c.furima != null) sellSum += c.furima; else sellMiss++;
var buy = c.buyFc != null ? c.buyFc : c.buyPb;
if (buy != null) buySum += buy; else buyMiss++;
});
totals.style.display = list.length? '': 'none';
var note = '登録 ' + list.length + ' 件の合計です。';
var miss = [];
if (sellMiss) miss.push('販売価格なし ' + sellMiss + ' 件');
if (buyMiss) miss.push('買取価格なし ' + buyMiss + ' 件');
if (miss.length) note += '（' + miss.join('・') + ' は合計に含めていません）';
totals.innerHTML = '<div class="price-row"><span>販売価格の合計（フリマ相場）</span><b>' + yen(sellSum) + '</b></div>' +
'<div class="price-row"><span>買取価格の合計</span><b>' + yen(buySum) + '</b></div>' +
'<p class="muted small" style="margin:6px 0 0">' + note + '</p>';
}
// 引き継ぎURLは現在のリスト内容で常に更新する
var shareInput = document.getElementById('share-url');
if (shareInput && typeof location !== 'undefined') {
shareInput.value = location.origin + '/mylist/?c=' + list.map(function(x){ return encodeURIComponent(x); }).join(',');
}
// 「外す」の誤操作対策：削除直後は「元に戻す」を出す（確認ダイアログで
// 作業を止めない形。2026-12-22 社長指示でラブカから横展開）
var undo = document.getElementById('undo');
if (undo) {
if (lastRemoved && list.indexOf(lastRemoved) < 0) {
var removedName = (cards[lastRemoved] && cards[lastRemoved].name) || (boxes[lastRemoved] && boxes[lastRemoved].name) || lastRemoved;
undo.style.display = '';
undo.innerHTML = '「' + removedName + '」を外しました。<button class="btn ghost" type="button" data-undo="1" style="padding:4px 12px;font-size:12px;margin-left:8px">元に戻す</button>';
var undoBtns = undo.querySelectorAll('[data-undo]');
if (undoBtns.length) undoBtns[0].addEventListener('click', function(){
window.AikatsuMylist.toggle(lastRemoved);
lastRemoved = null;
render();
});
} else {
undo.style.display = 'none';
undo.innerHTML = '';
}
}
var sortbar = document.getElementById('sortbar');
if (sortbar) sortbar.style.display = list.length > 1 ? 'flex' : 'none';
results.innerHTML = sortedList(list).map(function(code){
var c = cards[code];
if (!c) return '';
var buy = c.buyFc != null ? c.buyFc : c.buyPb;
var buyLabel = c.buyFc != null ? '買取（フルコンプ）' : '買取目安';
return '<div class="card"><div class="card-top">' + thumb(c) + '<div class="card-main">' +
'<div class="name"><a href="'+c.url+'">'+c.name+'</a></div>' +
'<div class="code">'+c.cardCode+'</div>' +
'<span class="chip rarity">'+c.rarity+'</span><span class="chip">'+c.series+'</span></div></div>' +
'<div class="price-row"><span>フリマ相場</span><span><b>'+yen(c.furima)+'</b> '+(c.furima==null?'':chg(c.chg1))+'</span></div>' +
'<div class="price-row"><span>'+buyLabel+'</span><b>'+yen(buy)+'</b></div>' +
'<div style="margin-top:8px">'+(c.judgeKey==='none'?'':'<span class="badge '+c.judgeKey+'">'+c.judgeLabel+'</span> ') +
'<button class="btn ghost" type="button" data-remove="'+code+'" style="padding:4px 12px;font-size:12px">外す</button></div></div>';
}).join('');
results.querySelectorAll('[data-remove]').forEach(function(btn){
btn.addEventListener('click', function(){
lastRemoved = btn.getAttribute('data-remove');
window.AikatsuMylist.toggle(lastRemoved);
render();
});
});
}
// app.js（AikatsuMylist の定義）はレイアウト末尾で読み込まれるため、
// 初回描画は DOMContentLoaded まで遅延させる（実行順バグ修正 2026-12-07）。
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
else render();
})();
</script>`,
{ active: "mylist"});

// 関連カード内部リンク（2026-12-12 社長指示）: カード詳細ページから
// 同じキャラクター名・同じカード名のカード、同じ型番系（パラレル等の
// 仕様違い）、名前包含（例: グレイモン⊂メタルグレイモン）、同じ弾・
// 同じレアリティのカードへ内部リンクを張り、クロールとインデックスを
// 助ける。リンク先は公開カード（pubs）のみで、実在するページだけを指す。
// 同弾・同レアリティ枠は型番順の近傍を選ぶことで、人気カードへの集中
// ではなく全カードページへ被リンクが分散する形にする。
let relatedIndex = null;
function relatedCardsHtml(c) {
  const coreName = (name) => String(name ?? "").normalize("NFKC")
    .replace(/[（(][^）)]*[）)]/g, "").replace(/【[^】]*】/g, "")
    .replace(/\s+/g, "").trim();
  const PAREN_STOP = new Set(["サイン", "パラレル", "EX", "通常", "特典"]);
  const parenName = (name) => {
    const m = String(name ?? "").normalize("NFKC").match(/[（(]([^）)]+)[）)]/);
    const v = m ? m[1].replace(/\s+/g, "") : "";
    return PAREN_STOP.has(v) ? "" : v;
  };
  const setKey = (x) => x.pack_key ?? x.series ?? x.set_code ?? x.product ?? "";
  const variantKey = (x) => x.base_code ?? x.card_code ?? "";
  if (!relatedIndex) {
    const byCore = new Map(), byParen = new Map(), byVariant = new Map(),
      bySetRarity = new Map(), bySet = new Map(), coreSet = new Set();
    const push = (map, key, x) => {
      if (!key) return;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(x);
    };
    for (const x of pubs) {
      x._core = coreName(x.name);
      x._paren = parenName(x.name);
      push(byCore, x._core, x);
      push(byParen, x._paren, x);
      push(byVariant, variantKey(x), x);
      push(bySetRarity, `${setKey(x)}|${x.rarity ?? ""}`, x);
      push(bySet, setKey(x), x);
      if (x._core.length >= 3) coreSet.add(x._core);
    }
    const byCodeSort = (a, b) => String(a.code).localeCompare(String(b.code));
    for (const map of [byCore, byParen, byVariant, bySetRarity, bySet])
      for (const list of map.values()) list.sort(byCodeSort);
    const contains = new Map();
    const coreList = [...coreSet];
    for (const core of coreList) {
      const hits = coreList
        .filter((o) => o !== core && (o.includes(core) || core.includes(o)))
        .sort((a, b) => Math.abs(a.length - core.length) -
          Math.abs(b.length - core.length));
      if (hits.length) contains.set(core, hits.slice(0, 12));
    }
    relatedIndex = { byCore, byParen, byVariant, bySetRarity, bySet, contains };
  }
  const idx = relatedIndex;
  const picked = [], seen = new Set([c.code]);
  const takeNeighbors = (list, max) => {
    if (!list || list.length < 2) return;
    const pos = list.findIndex((x) => x.code === c.code);
    const order = [];
    if (pos < 0) order.push(...list);
    else for (let d = 1; d < list.length; d++) {
      order.push(list[(pos + d) % list.length]);
      if (d < list.length - d)
        order.push(list[(pos - d + list.length) % list.length]);
    }
    let added = 0;
    for (const x of order) {
      if (added >= max || picked.length >= 8) break;
      if (seen.has(x.code)) continue;
      seen.add(x.code);
      picked.push(x);
      added++;
    }
  };
  takeNeighbors(idx.byVariant.get(variantKey(c)), 4);
  takeNeighbors(idx.byCore.get(c._core), 6);
  if (c._paren && c._paren.length >= 2)
    takeNeighbors(idx.byParen.get(c._paren), 4);
  for (const other of idx.contains.get(c._core) ?? []) {
    if (picked.length >= 8) break;
    takeNeighbors(idx.byCore.get(other), 2);
  }
  takeNeighbors(idx.bySetRarity.get(`${setKey(c)}|${c.rarity ?? ""}`), 8);
  takeNeighbors(idx.bySet.get(setKey(c)), 8);
  if (!picked.length) return "";
  const sameName = c._core && (idx.byCore.get(c._core)?.length ?? 0) > 1;
  const label = sameName ? `${esc(c._core)}の関連カード` : "関連カード";
  return `<h2>${label}</h2>\n<div class="cards">${picked.map((x) =>
    cardHtml(x)).join("")}</div>\n`;
}

// ---------- カード個別 ----------
for (const c of pubs) {
const j = c.judge;
const bh = baseHist(c);
const prices = bh.map((h) => h.price).filter((p) => p != null && p > 0); // ¥0/価格なし記録を統計に入れない
const metaParts = [];
if (c.furima?.price > 0 && c.fstat?.count > 0) metaParts.push(`フリマ相場は${yen(c.furima.price)}（${c.furima.date}記録）`);
const metaBuy = c.buyFc?.price > 0 ? ["買取価格", c.buyFc] : c.buyPb?.price > 0 ? ["買取目安", c.buyPb] : null;
if (metaBuy) metaParts.push(`${metaBuy[0]}は${yen(metaBuy[1].price)}（${metaBuy[1].date}記録）`);
const metaDesc = metaParts.length
  ? `${c.name}（${c.card_code}）の値段・相場。${metaParts.join("、")}。価格推移と買い時判定、関連カードも掲載。`
  : `${c.name}（${c.card_code}）のフリマ相場・買取価格と価格推移、買い時判定。`;
page(`card/${slug(c.code)}/index.html`, `/card/${slug(c.code)}/`,
`${c.name}（${c.card_code}）の買取価格・フリマ相場`,
metaDesc,
`<h1>${esc(c.name)}</h1>
<p>${chipsHtml(c)}
<span class="chip">${esc(c.card_code)}</span>${c.part ? `<span class="chip">${esc(c.part)}</span>` : ""}</p>
<p>${thumbHtml(c, "card-photo")}</p>
<div class="grid2">
<div class="card"><div class="muted">フリマ相場（Yahoo!フリマ中央値）</div>
<div class="big-price">${c.furima ? yen(c.furima.price) : "—"}</div>
<div class="muted small">${c.fstat ? `平均 ${yen(c.fstat.mean)}／出品 ${c.fstat.count}件／${c.fstat.date}記録` : "出品なし"} ${chgBadge(changePct(c.hist.furima, 1), "前日比 ")}</div></div>
<div class="card"><div class="muted">買取価格（フルコンプ秋葉原店）</div>
<div class="big-price">${c.buyFc ? yen(c.buyFc.price) : "—"}</div>
<div class="muted small">${c.buyFc ? `${c.buyFc.date}記録` : ""} ${chgBadge(changePct(c.hist.fullcomp, 1), "前日比 ")}</div></div>
<div class="card"><div class="muted">買取目安（PRICE BASE）</div>
<div class="big-price">${c.buyPb ? yen(c.buyPb.price) : "—"}</div>
<div class="muted small">${c.buyPb ? `${c.buyPb.date}記録` : ""} ${chgBadge(changePct(c.hist.pricebase, 1), "前日比 ")}</div></div>
<div class="card"><div class="muted">買い時判定（${esc(SRC_LABEL[j.src])}ベース）</div>
${j.key === "none" ? "" : `<div style="margin:8px 0">${judgeBadge(j, ' style="font-size:16px;padding:3px 14px"')}</div>`}
<div class="muted small">${esc(j.reason || "")}</div></div>
<div class="card"><div class="muted">統計（${esc(SRC_LABEL[j.src])}）</div>
<div class="price-row"><span>最安</span><b>${prices.length ? yen(Math.min(...prices)) : "—"}</b></div>
<div class="price-row"><span>最高</span><b>${prices.length ? yen(Math.max(...prices)) : "—"}</b></div>
<div class="price-row"><span>日数加重平均</span><b>${yen(weightedAvg(bh))}</b></div>
<div class="price-row"><span>7日変動</span><span>${chgBadge(c.chg7) || "—"}</span></div>
<div class="price-row"><span>30日変動</span><span>${chgBadge(c.chg30) || "—"}</span></div></div>
</div>
<p class="muted small" style="margin-top:10px">フリマ相場はYahoo!フリマに出品中の価格（検索1ページ目、最大100件）の統計です。通常版とパラレル版は分けて集計しています。買取価格は出典ごとに併記しており、性質が異なるため単純比較はできません。</p>
<p style="margin-top:14px"><button class="btn ghost" type="button" data-mylist="${esc(c.code)}">☆ ポートフォリオに追加</button></p>
${priceCheckHtml(c)}${marketCommentary(c)}${relatedCardsHtml(c)}<h2>価格推移</h2>
<div class="panel">${priceChart([
{ label: "フリマ相場（中央値）", color: "#db2777", hist: c.hist.furima },
{ label: "買取価格（フルコンプ）", color: "#059669", hist: c.hist.fullcomp },
{ label: "買取目安（PRICE BASE）", color: "#2563eb", hist: c.hist.pricebase },
])}</div>
${c.fstats.length ? `<h2>フリマ相場の記録（Yahoo!フリマ）</h2>
<table><tr><th>記録日</th><th>平均</th><th>中央値</th><th>出品数</th></tr>
${[...c.fstats].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.mean)}</td><td>${yen(h.median)}</td><td>${h.count}件</td></tr>`).join("")}
</table>` : ""}
${c.hist.fullcomp.length ? `<h2>買取価格の記録（フルコンプ秋葉原店）</h2>
<table><tr><th>記録日</th><th>価格</th></tr>
${[...c.hist.fullcomp].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.price)}</td></tr>`).join("")}
</table>` : ""}
${c.hist.pricebase.length ? `<h2>買取目安の記録（PRICE BASE）</h2>
<table><tr><th>記録日</th><th>価格</th></tr>
${[...c.hist.pricebase].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.price)}</td></tr>`).join("")}
</table>` : ""}
<p class="muted small">価格は変化した日だけ記録しています。記録の無い日は前回記録と同価格です。観測開始 ${c.first_seen}／最終確認 ${c.last_seen}。出典：<a href="https://paypayfleamarket.yahoo.co.jp/" rel="nofollow">Yahoo!フリマ</a>（フリマ相場）、<a href="https://www.fullcomp.jp/akihabara/" rel="nofollow">フルコンプ秋葉原店</a>（買取価格）、<a href="https://price-base.com/useful/aikatu-kaitorilist" rel="nofollow">PRICE BASE</a>（買取目安）。</p>`);
}

// ---------- ランキング ----------
// 検索意図FAQ（2026-12-16）: 「一番高いカード」「買取価格」等の検索に、
// 実データで答える。最高額カードはランキング表の1位と同一カード・同一
// 出典系列の価格・記録日から取り、表示ラベルと出典を一致させる。
// 同名・同型番の別仕様と混線しないよう、型番＋パラレル／仕様まで明記する。
const faqCardLabel = (c) =>
  `${c.name}（${c.card_code}${c.parallel ? " パラレル" : ""}${c.variant ? "（" + c.variant + "）" : ""}）`;
const topFurimaCard = byFurimaDesc.find((c) => c.furima?.price > 0);
const topFurimaCount = topFurimaCard?.fstat &&
  topFurimaCard.fstat.date === topFurimaCard.furima.date &&
  topFurimaCard.fstat.count > 0
  ? `、出品${topFurimaCard.fstat.count}件` : "";
const topBuyFcCard = byBuyFcDesc.find((c) => c.buyFc?.price > 0);
const rankingFaqs = [];
if (topFurimaCard) rankingFaqs.push({
  q: "アイカツカードで一番高いカードは？",
  a: `当サイトの記録では、フリマ相場（Yahoo!フリマ出品価格の中央値）が最も高いのは「${faqCardLabel(topFurimaCard)}」で、${yen(topFurimaCard.furima.price)}（${topFurimaCard.furima.date}記録${topFurimaCount}）です。最新の順位はこのページのフリマ相場ランキングで確認できます。`,
  aHtml: `当サイトの記録では、フリマ相場（Yahoo!フリマ出品価格の中央値）が最も高いのは「<a href="/card/${slug(topFurimaCard.code)}/">${esc(faqCardLabel(topFurimaCard))}</a>」で、<b>${yen(topFurimaCard.furima.price)}</b>（${topFurimaCard.furima.date}記録${topFurimaCount}）です。最新の順位はこのページのフリマ相場ランキングで確認できます。`,
});
if (topBuyFcCard) rankingFaqs.push({
  q: "アイカツカードの買取価格はどこで確認できますか？",
  a: `このページの「買取価格（フルコンプ秋葉原店）」ランキングと、各カードページで確認できます。買取価格が最も高いのは「${faqCardLabel(topBuyFcCard)}」の${yen(topBuyFcCard.buyFc.price)}（${topBuyFcCard.buyFc.date}記録）です。PRICE BASEの「買取目安」も併記していますが、出典が異なるため金額は一致しません。`,
  aHtml: `このページの「買取価格（フルコンプ秋葉原店）」ランキングと、各カードページで確認できます。買取価格が最も高いのは「<a href="/card/${slug(topBuyFcCard.code)}/">${esc(faqCardLabel(topBuyFcCard))}</a>」の<b>${yen(topBuyFcCard.buyFc.price)}</b>（${topBuyFcCard.buyFc.date}記録）です。PRICE BASEの「買取目安」も併記していますが、出典が異なるため金額は一致しません。`,
});
rankingFaqs.push({
  q: "ランキングの価格はいつ更新されますか？",
  a: `価格は1日1回記録し、変化した日だけを履歴に残しています。表示価格は各記録日時点のもので、現在の価格・出品状況を保証するものではありません。購入・売却の際は各サービスの最新価格をご確認ください。収録は${pubs.length}種です。`,
});

const rankingFaqHtml = rankingFaqs.length ? `<h2>よくある質問</h2>
<div class="panel">${rankingFaqs.map((f) =>
`<h3 style="font-size:15px;margin:14px 0 6px">${esc(f.q)}</h3>
<p style="margin:0">${f.aHtml ?? esc(f.a)}</p>`).join("\n")}</div>` : "";
const rankingFaqLd = rankingFaqs.length ? `<script type="application/ld+json">${JSON.stringify({
  "@context": "https://schema.org", "@type": "FAQPage",
  mainEntity: rankingFaqs.map((f) => ({ "@type": "Question", name: f.q,
    acceptedAnswer: { "@type": "Answer", text: f.a } })),
}).replace(/</g, "\\u003c")}</script>
` : "";
page("ranking/index.html", "/ranking/", "アイカツカードで一番高いカード｜高額ランキング・買取価格・相場",
"アイカツカードで一番高いカードは？フリマ相場・買取価格の高額ランキング。値段の高い順に毎日記録。",
`<h1>高額ランキング</h1>
<h2>フリマ相場（中央値）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>フリマ相場</th><th>出品数</th><th>前日比</th><th>判定</th></tr>
${byFurimaDesc.filter((c) => c.furima).slice(0, 100).map((c, i) =>
`<tr><td><span class="rank-badge${i < 3 ? " r" + (i + 1) : ""}">${i + 1}</span></td><td>${thumbHtml(c, "thumb-s")}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a>${c.parallel ? ' <span class="chip">パラレル</span>' : ""}<div class="code small muted">${esc(c.card_code)}${c.variant ? "（" + esc(c.variant) + "）" : ""}</div></td><td>${esc(c.rarity || "—")}</td><td><b>${yen(c.furima.price)}</b></td><td>${c.fstat ? c.fstat.count + "件" : "—"}</td><td>${chgBadge(c.chg1) || "—"}</td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
<h2>買取価格（フルコンプ秋葉原店）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>買取価格</th><th>判定</th></tr>
${byBuyFcDesc.filter((c) => c.buyFc).slice(0, 100).map((c, i) =>
`<tr><td><span class="rank-badge${i < 3 ? " r" + (i + 1) : ""}">${i + 1}</span></td><td>${thumbHtml(c, "thumb-s")}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a>${c.parallel ? ' <span class="chip">パラレル</span>' : ""}<div class="code small muted">${esc(c.card_code)}${c.variant ? "（" + esc(c.variant) + "）" : ""}</div></td><td>${esc(c.rarity || "—")}</td><td><b>${yen(c.buyFc.price)}</b></td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
<h2>買取目安（PRICE BASE）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>買取目安</th><th>判定</th></tr>
${byBuyPbDesc.filter((c) => c.buyPb).slice(0, 100).map((c, i) =>
`<tr><td><span class="rank-badge${i < 3 ? " r" + (i + 1) : ""}">${i + 1}</span></td><td>${thumbHtml(c, "thumb-s")}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a>${c.parallel ? ' <span class="chip">パラレル</span>' : ""}<div class="code small muted">${esc(c.card_code)}${c.variant ? "（" + esc(c.variant) + "）" : ""}</div></td><td>${esc(c.rarity || "—")}</td><td><b>${yen(c.buyPb.price)}</b></td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
${rankingFaqHtml}`, { extraHead: rankingFaqLd });

// ---------- シリーズ・レアリティの一覧ハブ ----------
// /series/ と /rarity/ に index が無いとサーバが403を返し、ハブURLが死ぬため一覧ページを置く（2026-12-07 SEO診断）。
page("series/index.html", "/series/", "アイカツカード 弾・シリーズ別一覧｜買取価格・相場",
`アイカツカードのシリーズ一覧。全${seriesList.length}シリーズ、各シリーズの収録カードのフリマ相場・買取価格を観測中。`,
`<h1>シリーズ一覧</h1>
<p class="muted">収録カードをシリーズごとに見る。</p>
<div class="cards">${seriesList.map((p) =>
  `<div class="card"><div class="name"><a href="/series/${p.key}/">${esc(p.name)}</a></div><div class="muted">${p.members.length}種収録</div></div>`).join("")}</div>`);
page("rarity/index.html", "/rarity/", "アイカツカード レアリティ別一覧｜買取価格・相場",
`アイカツカードのレアリティ一覧。全${rarityList.length}種、各レアリティの収録カードのフリマ相場・買取価格を観測中。`,
`<h1>レアリティ一覧</h1>
<p class="muted">収録カードをレアリティごとに見る。</p>
<p>${rarityList.map(([r, ms]) =>
  `<a class="chip rarity" href="/rarity/${raritySlug(r)}/">${esc(r)}（${ms.length}）</a>`).join(" ")}</p>`);

// ---------- シリーズ別・レアリティ別 ----------
for (const p of seriesList) {
const members = [...p.members].sort((a, b) =>
(b.basePrice ?? 0) - (a.basePrice ?? 0));
page(`series/${p.key}/index.html`, `/series/${p.key}/`, `${p.name}｜アイカツカードの値段・買取価格一覧`,
`${p.name}のアイカツカード${members.length}種の値段一覧。フリマ相場・買取価格を高い順に毎日記録。一番高いカードと価格推移も掲載。`,
`<h1>${esc(p.name)}</h1>
<p class="muted">${members.length}種収録。価格の高い順。</p>
<div class="cards">${members.map((c, i) => cardHtml(c, i + 1)).join("")}</div>`);
}
for (const [r, members0] of rarityList) {
const members = [...members0].sort((a, b) =>
(b.basePrice ?? 0) - (a.basePrice ?? 0));
const rslug = raritySlug(r);
page(`rarity/${rslug}/index.html`, `/rarity/${rslug}/`,
`アイカツカード ${r} レアリティ｜値段・買取価格一覧`,
`アイカツカードのレアリティ${r}全${members.length}種の値段一覧。フリマ相場・買取価格を高い順に毎日記録。一番高い${r}カードも掲載。`,
`<h1>レアリティ ${esc(r)}</h1>
<p class="muted">${members.length}種収録。価格の高い順。</p>
<div class="cards">${members.map((c, i) => cardHtml(c, i + 1)).join("")}</div>`);
}

// ---------- 旧検索URLはカード一覧へ ----------
writePage("search/index.html", `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<title>カード一覧 | ${SITE}</title>
<link rel="canonical" href="${ORIGIN}/all-card/">
<link rel="icon" href="/favicon.ico?v=${ICON_V}" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=${ICON_V}">
<meta http-equiv="refresh" content="0; url=/all-card/">
</head><body><p><a href="/all-card/">カード一覧へ移動します</a></p></body></html>`);

// ---------- about / privacy / contact ----------
page("about/index.html", "/about/", "このサイトについて",
  `${SITE}の観測方法、価格データの出典、買い時判定の仕組み。`,
  `<h1>このサイトについて</h1>
<h2>${SITE}とは</h2>
<p>${SITE}は、データカードダス アイカツ！（アイカツ！アンコール＋旧シリーズ）のカード価格を毎日記録し、価格の推移・高騰下落トレンド・買い時を判定する個人運営の非公式観測サイトです。記録は${firstDate}に開始し、現在${recordDays}日分、収録は${pubs.length}種です。</p>
<h2>できること</h2>
<ul>
<li><a href="/all-card/">カード一覧</a>：検索・シリーズ/レアリティ絞り込み・価格/変動率ソート</li>
<li><a href="/chart-index/">アイカツ指数</a>：高額カード全体の相場の動きを指数で表示（<a href="/chart-index/about/">定義</a>）</li>
<li><a href="/mylist/">ポートフォリオ</a>：気になるカードを登録して、価格と合計をまとめて確認（端末内保存）</li>
</ul>
<h2>価格データの出典</h2>
<ul>
<li><b>フリマ相場</b>：<a href="https://paypayfleamarket.yahoo.co.jp/" rel="nofollow">Yahoo!フリマ</a>に出品中の価格の統計（平均・中央値・出品数）。カードごとに検索し、通常版とパラレル版を分けて集計しています。検索1ページ目（最大100件）が対象です</li>
<li><b>買取価格</b>：<a href="https://www.fullcomp.jp/akihabara/" rel="nofollow">フルコンプ秋葉原店</a>の買取表（アイカツ！アンコール）。同店が公表する実際の買取価格です</li>
<li><b>買取目安</b>：<a href="https://price-base.com/useful/aikatu-kaitorilist" rel="nofollow">PRICE BASE</a>の買取目安表。金額が明示されたカードのみ記録しています（「買取中！」のみの掲載は価格なしとして扱います）</li>
<li><b>カード画像</b>：PRICE BASEの掲載画像を参照表示しています</li>
</ul>
<p>価格は1日1回記録し、変化した日だけを履歴に残します。表示価格は記録時点のもので、現在の価格・在庫を保証するものではありません。購入・売却の際は各サービスの最新価格をご確認ください。</p>
<h2>収録範囲</h2>
<p>収録対象は、フルコンプ秋葉原店の買取表（アンコール全行）とPRICE BASE買取目安表（金額明示分）に載るカードです。アイカツは筐体から排出されるカードのため、未開封BOX・定価の相場は扱っていません。</p>
<h2>買い時判定</h2>
<ul>
<li>観測14日未満のカードは「観測中」と表示し、判定は出しません。記録の短いカードは常に最安値になってしまうためです。</li>
<li>判定は史上最安値との距離で決めます：最安から5%以内＝<b>買い時（最安圏）</b>／6〜15%＝<b>まずまず</b>／16〜30%＝<b>様子見</b>／31%以上＝<b>高値圏</b>。</li>
<li>判定のベースはフリマ相場（中央値）を優先し、無いカードは買取価格・買取目安の順で判定します（カードページに明記）。</li>
</ul>
<h2>免責</h2>
<p>当サイトの情報は価格観測を目的としたもので、投資・売買の助言ではありません。アイカツ！シリーズおよびデータカードダス アイカツ！の権利者とは関係のない非公式サイトです。</p>`);

page("privacy/index.html", "/privacy/", "プライバシーポリシー",
  `${SITE}のプライバシーポリシー。`,
  `<h1>プライバシーポリシー</h1>
<h2>取得する情報</h2>
<p>当サイトは、氏名・住所・メールアドレスなどの個人情報を取得するフォームを設置していません。ポートフォリオの登録内容は、お使いのブラウザのローカルストレージにのみ保存され、当サイトのサーバーへ送信されることはありません。</p>
<h2>Cookie・広告について</h2>
<p>当サイトでは、将来的に第三者配信の広告サービス（Google AdSense等）を利用する場合があります。その際、広告配信事業者はユーザーの興味に応じた広告を表示するためにCookieを使用することがあります。Cookieを無効にする方法や広告設定については、Googleの広告設定ページをご確認ください。</p>
<h2>アクセス解析について</h2>
<p>現在、アクセス解析ツールは導入していません。導入する場合は本ページを更新します。</p>
<h2>免責事項</h2>
<p>当サイトに掲載する価格情報は、出典元の公開価格を記録したもので、正確性・最新性を保証するものではありません。当サイトの情報を利用して生じた損害について、運営者は責任を負いかねます。</p>
<h2>著作権について</h2>
<p>当サイトは非公式サイトであり、アイカツ！シリーズおよびデータカードダス アイカツ！の権利者とは関係ありません。カード名・商品名などの権利は各権利者に帰属します。カード画像は出典元の掲載画像を参照表示しており、画像の権利も各権利者に帰属します。</p>`);

page("contact/index.html", "/contact/", "お問い合わせ",
  `${SITE}へのお問い合わせ。`,
  `<h1>お問い合わせ</h1>
<p>お問い合わせ：<a href="mailto:a84@muse.ai">a84@muse.ai</a></p>
<p>価格データの誤り・掲載内容に関するご指摘は、出典元の価格と照合のうえ、次回以降の記録で修正します。価格は1日1回の記録のため、現在の価格と異なる場合があります。あらかじめご了承ください。</p>
<p>権利者様からの掲載に関するご連絡がありましたら、内容を確認のうえ速やかに対応いたします。</p>
<p><a href="/about/">このサイトについて</a>／<a href="/">トップへ戻る</a></p>`);

page("pr/index.html", "/pr/", "PR表記",
  `${SITE}の広告・アフィリエイトプログラムに関する表記。`,
  `<h1>PR表記</h1>
<h2>広告について</h2>
<p>当サイトでは、第三者配信の広告サービス（Google AdSense）を利用しています。広告配信事業者は、ユーザーの興味に応じた広告を表示するためにCookieを使用することがあります。Cookieを無効にする方法や広告設定については、Googleの広告設定ページをご確認ください。</p>
<h2>アフィリエイトプログラムについて</h2>
<p>当サイトの「関連商品」などの一部リンクには、楽天アフィリエイトのアフィリエイトリンクが含まれています。リンク先の商品価格・在庫状況は変動しますので、最新の情報は各販売ページでご確認ください。関連商品の価格は${RAKUTEN_GOODS.checked_date || ""}時点の表示価格です。</p>
<h2>価格データとの関係</h2>
<p>広告の掲載やアフィリエイトによる収益・手数料の有無が、当サイトが記録する価格データ・指数・買い時判定に影響することはありません。価格は出典元の公開価格をそのまま記録しています。</p>`);


// ---------- その他ファイル ----------
// サイトアイコンを dist ルートへ配置する。
// アイコンは scripts/make_icon.py で生成する（仮アイコン）。
// リポジトリには base64 形式 (assets/icon/<name>.b64) で同梱し、
// ここで元のファイル名に戻す。
// ヘッダーバナー（やらおん式のキャラ絵ヘッダー、2026-12-09 社長指示）を
// dist/assets/header.webp へ配置する。
const HEADER_B64 = path.join(BASE, "assets", "header.webp.b64");
if (fs.existsSync(HEADER_B64)) {
  const dst = path.join(DIST, "assets");
  fs.mkdirSync(dst, { recursive: true });
  fs.writeFileSync(path.join(dst, "header.webp"),
    Buffer.from(fs.readFileSync(HEADER_B64, "utf8").replace(/\s+/g, ""), "base64"));
  for (const w of [800, 1200, 1600]) {
    const vf = path.join(BASE, "assets", `header-${w}.webp.b64`);
    if (fs.existsSync(vf)) fs.writeFileSync(path.join(dst, `header-${w}.webp`),
      Buffer.from(fs.readFileSync(vf, "utf8").replace(/\s+/g, ""), "base64"));
  }
}
const ICON_SRC = path.join(BASE, "assets", "icon");
if (fs.existsSync(ICON_SRC)) {
  for (const fn of fs.readdirSync(ICON_SRC)) {
    if (fn.endsWith(".b64")) {
      const b64 = fs.readFileSync(path.join(ICON_SRC, fn), "utf8");
      fs.writeFileSync(path.join(DIST, fn.slice(0, -4)),
        Buffer.from(b64.replace(/\s+/g, ""), "base64"));
    }
  }
}
// 自前配信のカード画像を dist へ復元する（ホロカ観測所と同方式）。
// リポジトリには base64 形式 (assets/card-img/<slug>.jpg.b64) で同梱し、
// ここで .jpg に戻す。収集器の selfhost ステップが生成する。
const CARD_IMG_SRC = path.join(BASE, "assets", "card-img");
if (fs.existsSync(CARD_IMG_SRC)) {
  const dst = path.join(DIST, "assets", "card-img");
  fs.mkdirSync(dst, { recursive: true });
  for (const fn of fs.readdirSync(CARD_IMG_SRC)) {
    if (fn.endsWith(".b64")) {
      const b64 = fs.readFileSync(path.join(CARD_IMG_SRC, fn), "utf8");
      fs.writeFileSync(path.join(dst, fn.slice(0, -4)),
        Buffer.from(b64.replace(/\s+/g, ""), "base64"));
    } else if (/\.(jpg|webp|png)$/.test(fn)) {
      fs.copyFileSync(path.join(CARD_IMG_SRC, fn), path.join(dst, fn));
    }
  }
  // カード/BOX画像のブラウザキャッシュ再検証（2026-12-09）:
  // Xserver のブラウザキャッシュ設定が画像に max-age=31536000（1年）を
  // 付けるため、差し替えた画像が訪問者のブラウザに届かない事故が起きた
  // （ホロカ hBP01-004-P）。画像URLは変えず（SEO配慮）、このディレクトリ
  // だけ .htaccess で再検証ありに上書きする（Xserver 公式仕様で
  // .htaccess の Cache-Control/Expires がパネル設定より優先される）。
  // 未変更時は Last-Modified の再検証で 304 になり転送は安い。
  fs.writeFileSync(path.join(dst, ".htaccess"),
    "<IfModule mod_headers.c>\n" +
    "  Header set Cache-Control \"no-cache\"\n" +
    "</IfModule>\n" +
    "<IfModule mod_expires.c>\n" +
    "  ExpiresActive On\n" +
    "  ExpiresDefault \"access plus 0 seconds\"\n" +
    "</IfModule>\n");
}
// IndexNow キーファイルを dist ルートへ配置する（Bing系検索エンジンへの即時通知用）。
writePage(`${INDEXNOW_KEY}.txt`, INDEXNOW_KEY);
writePage("site.webmanifest", JSON.stringify({
  name: SITE,
  short_name: "アイカツ観測所",
  start_url: "/",
  display: "standalone",
  background_color: "#fdf2f8",
  theme_color: "#ec4899",
  icons: [
    { src: `/icon-192.png?v=${ICON_V}`, sizes: "192x192", type: "image/png" },
    { src: `/icon-512.png?v=${ICON_V}`, sizes: "512x512", type: "image/png" },
    { src: `/icon-maskable-512.png?v=${ICON_V}`, sizes: "512x512", type: "image/png",
      purpose: "maskable" },
  ],
}, null, 2) + "\n");
writePage("style.css", CSS);
writePage("assets/app.js", APP_JS);
writePage("assets/cards-data.js", CARDS_DATA_JS);
writePage("404.html", layout({
  title: "ページが見つかりません", desc: "お探しのページは見つかりませんでした。",
  path: "/404.html",
  body: `<h1>ページが見つかりません</h1><p><a href="/">トップへ戻る</a>／<a href="/all-card/">カード一覧</a></p>`,
}));
writePage("robots.txt",
  `User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/sitemap.xml\n`);
writePage("ads.txt",
  "google.com, pub-9549524315892885, DIRECT, f08c47fec0942fa0\n");
// 存在しないURLが500になる問題の修正（2026-12-11品質チェックで発見、全サイト共通）。
// ルートに ErrorDocument が無いと Xserver 側で 500 になるため、生成した
// 404.html を明示的に紐付ける。
// PDCA 2026-12-14 GSC通知対応：親ディレクトリ（/card/等）にindexが無く403になっていた。
// .htaccessの301が本線、index.htmlは301が効かない環境向けフォールバック（サイトマップには入れない）。
for (const [dir, target, label] of [["card","/all-card/","カード一覧"], ["search","/all-card/","カード一覧"]]) {
  writePage(`${dir}/index.html`, `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<title>${label} | ${SITE}</title>
<link rel="canonical" href="${ORIGIN}${target}">
<meta http-equiv="refresh" content="0; url=${target}">
</head><body><p><a href="${target}">${label}へ移動します</a></p></body></html>`);
}
writePage(".htaccess", "RewriteEngine Off\n" +
  "ErrorDocument 404 /404.html\n" +
  "RedirectMatch 301 ^/card/?$ /all-card/\n" +
  "RedirectMatch 301 ^/search/?$ /all-card/\n" +
  "<IfModule mod_headers.c>\n" +
  "  <FilesMatch \"\\.webp$\">\n" +
  "    Header set Cache-Control \"public, max-age=604800\"\n" +
  "  </FilesMatch>\n" +
  "</IfModule>\n");
writePage("sitemap.xml",
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  sitemapUrls.map((u) => `<url><loc>${ORIGIN}${u}</loc><lastmod>${today}</lastmod></url>`).join("\n") +
  `\n</urlset>\n`);

console.log(`generated: ${sitemapUrls.length} pages (cards=${pubs.length}, series=${seriesList.length}, rarities=${rarityList.length}, indexMembers=${indexMembers.length}) -> ${DIST}`);

// ---------- リンク整合性ガード（PDCA 2026-12-07、全観測所共通） ----------
// 生成した全 HTML の内部リンク（href="/..."）が、生成物ファイルとして
// 実在するかを生成直後に総点検する。ハブページ欠落（/series/・/rarity/
// の 403）や、消えたカードページへのリンク残りは、社長の実機タップで
// 初めて発覚してきたため、ビルド時に機械検出する。本サイトは全種公開
// のため公開判定由来のリンク切れは起きないが、ハブ欠落の検出に使う。
{
  const htmlFiles = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".html")) htmlFiles.push(p);
    }
  };
  walk(DIST);
  const resolveInternal = (raw) => {
    const p = raw.split("#")[0].split("?")[0];
    if (!p) return true;
    if (p === "/") return fs.existsSync(path.join(DIST, "index.html"));
    const rel = p.replace(/^\//, "");
    if (p.endsWith("/")) return fs.existsSync(path.join(DIST, rel, "index.html"));
    if (rel.split("/").pop().includes("."))
      return fs.existsSync(path.join(DIST, rel));
    return fs.existsSync(path.join(DIST, rel, "index.html")) ||
      fs.existsSync(path.join(DIST, rel));
  };
  const deadLinks = new Map(); // href -> 参照元ページ数
  for (const f of htmlFiles) {
    const html = fs.readFileSync(f, "utf8");
    for (const m of html.matchAll(/href="(\/[^"]*)"/g)) {
      const href = m[1];
      if (href.startsWith("//")) continue;
      if (!resolveInternal(href)) {
        deadLinks.set(href, (deadLinks.get(href) || 0) + 1);
      }
    }
  }
  // ヒーロークラスガード（2026-12-10 文字重なりPDCA）: バナー専用
  // .hero（line-height:0）をテキスト要素が流用すると文字行が潰れて
  // 重なる。全ページで .hero はバナーの1件だけが正常（トップ限定の
  // 検査では詳細ページの価格ボックス流用を見逃したため全ページ検査）。
  let heroBad = 0;
  for (const f of htmlFiles) {
    const html = fs.readFileSync(f, "utf8");
    const uses = (html.match(/class="hero"/g) || []).length;
    if (uses > 1) { // 0件はリダイレクト専用ページ等で正常
      heroBad++;
      const l = `${path.relative(DIST, f)}: .hero 使用 ${uses} 件（バナーの1件が正常。テキストは .hero-panel 等の別クラスを使うこと）`;
      console.log(`::warning::[ヒーローガード] ${l}`);
      console.warn(`⚠⚠⚠ [ヒーローガード] ${l}`);
    }
  }
  console.log(`[ヒーローガード] 全${htmlFiles.length}ページ検査 / 異常 ${heroBad} ページ`);
  console.log(`[リンクガード] 内部リンク総点検: 対象 ${htmlFiles.length} ページ / リンク切れ ${deadLinks.size} 件`);
  if (deadLinks.size) {
    const list = [...deadLinks.entries()]
      .map(([h, n]) => `${h}（${n}ページから参照）`).join(", ");
    const l = `内部リンク切れ ${deadLinks.size} 件: ${list}`;
    console.log(`::warning::[リンクガード] ${l}`);
    console.warn(`⚠⚠⚠ [リンクガード] ${l}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
          `\n### ⚠ リンクガード警告\n- ${l}\n`);
      } catch { /* サマリー書き込み失敗はビルドを止めない */ }
    }
  }
}

// ---------- 本番ランキング404ガード（PDCA 2026-12-20） ----------
// アイプリランキング6〜8位のカードリンク3件が本番404だった欠陥の再発防止。
// 生成物内のリンク整合性（上記リンクガード）は正常でも、デプロイ同期漏れや
// slug変更（variant同定キーの変化でハッシュが変わる）で本番だけ404になる。
// 生成後に本番ランキングページのカードリンク上位30件を実測し、404があれば
// 警告する。デプロイ前は旧ランキングを見るため、404検出は「次回デプロイで
// 直るか」を確認する手がかりになる。ネットワーク失敗時は警告のみで止めない。
{
  try {
    const res = await fetch(`${ORIGIN}/ranking/`, { redirect: "follow" });
    if (res.ok) {
      const html = await res.text();
      const hrefs = [...new Set([...html.matchAll(/href="(\/card\/[^"]+)"/g)]
        .map((m) => m[1]))].slice(0, 30);
      const dead = [];
      for (const href of hrefs) {
        try {
          const r = await fetch(`${ORIGIN}${href}`,
            { method: "HEAD", redirect: "manual" });
          if (r.status === 404) dead.push(href);
        } catch { /* 個別失敗は無視 */ }
      }
      console.log(`[本番404ガード] ランキング上位${hrefs.length}件実測 / 404 ${dead.length} 件`);
      if (dead.length) {
        const l = `本番ランキングのカードリンク404 ${dead.length} 件: ${dead.join(", ")}（デプロイ同期漏れかslug変更の疑い。daily-update再実行で直るか確認）`;
        console.log(`::warning::[本番404ガード] ${l}`);
        console.warn(`⚠⚠⚠ [本番404ガード] ${l}`);
        if (process.env.GITHUB_STEP_SUMMARY) {
          try {
            fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
              `\n### ⚠ 本番404ガード警告\n- ${l}\n`);
          } catch { /* サマリー書き込み失敗はビルドを止めない */ }
        }
      }
    }
  } catch { /* 本番到達不可はビルドを止めない */ }
}
