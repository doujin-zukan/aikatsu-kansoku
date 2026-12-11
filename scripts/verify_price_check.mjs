// 割高・割安チェック機能の振る舞い検証ハーネス（ブラウザ無し・Node vm + 最小DOM）
// 使い方: node scripts/verify_price_check.mjs [distDir]（省略時は site-build/dist）
// 生成（node scripts/generate_site.mjs）の後に実行する回帰ガード。
// 検証内容:
//  1) 全カードページに「割高・割安チェック」見出しがあり、入力フォーム
//     （価格入力欄＋判定ボタン）か、判定できない旨のどちらかが出ること
//  2) フォームのあるページは data 属性に参照価格が埋め込まれていること
//  3) app.js がフォームを配線し、入力価格に対してフリマ相場・平均・
//     買取・最安との比較文（%は再計算と一致）を出すこと
//  4) 空入力・参照価格なしでは判定できない旨を出すこと
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const DIST = process.argv[2] || path.join(
  path.dirname(path.dirname(fileURLToPath(import.meta.url))),
  "site-build", "dist");
let failures = 0;
const ok = (cond, label) => {
  console.log((cond ? "PASS" : "FAIL") + "  " + label);
  if (!cond) failures++;
};

// ---------- 1) 全カードページの静的検査 ----------
const cardRoot = path.join(DIST, "card");
const slugs = fs.readdirSync(cardRoot).sort();
let formPages = 0, cannotPages = 0, badPages = [];
let sample = null; // sell と buy の両方があるページを実地テストに使う
for (const slug of slugs) {
  const html = fs.readFileSync(
    path.join(cardRoot, slug, "index.html"), "utf8");
  const hasHead = html.includes("<h2>割高・割安チェック</h2>");
  const hasForm = html.includes('class="panel price-check"') &&
    html.includes('id="price-check-input"') &&
    html.includes(">判定する</button>");
  const cannot = html.includes("割高・割安を判定できません");
  if (!hasHead || hasForm === cannot) { badPages.push(slug); continue; }
  if (hasForm) {
    formPages++;
    const attrs = {};
    const boxM = html.match(/<div class="panel price-check"([^>]*)>/);
    for (const m of (boxM ? boxM[1] : "").matchAll(/data-([\w-]+)="([^"]*)"/g)) {
      attrs[m[1]] = m[2];
    }
    const refs = ["sell", "avg", "buy", "min"]
      .filter((k) => attrs[k] != null && Number(attrs[k]) > 0);
    if (!refs.length) badPages.push(slug + "(参照価格なし)");
    if (!sample && attrs.sell && attrs.buy) sample = { slug, attrs };
  } else {
    cannotPages++;
  }
}
ok(badPages.length === 0,
  `全カード${slugs.length}ページに見出し＋（フォーム${formPages}／判定不可${cannotPages}）` +
  (badPages.length ? ` 異常: ${badPages.slice(0, 5).join(", ")}` : ""));
ok(!!sample, `フリマ相場と買取の両方があるサンプルページがある（${sample?.slug}）`);

// ---------- DOMスタブ ----------
function makeEl(tag = "div") {
  const el = {
    tagName: tag, className: "", children: [], _text: "",
    set textContent(v) { this._text = String(v); this.children = []; },
    get textContent() {
      return this._text + this.children.map((c) => c.textContent).join("");
    },
    appendChild(c) { this.children.push(c); return c; },
  };
  return el;
}
function runApp(attrs) {
  const appJs = fs.readFileSync(path.join(DIST, "assets/app.js"), "utf8");
  const form = makeEl("form");
  const input = makeEl("input"); input.value = "";
  const result = makeEl("div");
  let submitHandler = null;
  form.addEventListener = (t, f) => { if (t === "submit") submitHandler = f; };
  const box = makeEl("div");
  box.getAttribute = (n) => {
    const k = n.replace(/^data-/, "");
    return k in attrs ? attrs[k] : null;
  };
  box.querySelector = (sel) =>
    sel === ".price-check-form" ? form
      : sel === "#price-check-input" ? input
        : sel === ".price-check-result" ? result : null;
  const ctx = {
    console,
    localStorage: { getItem: () => null, setItem: () => {} },
    document: {
      querySelector: (s) => (s === "[data-price-check]" ? box : null),
      querySelectorAll: () => [],
      getElementById: () => null,
      createElement: (t) => makeEl(t),
      addEventListener: () => {},
      readyState: "complete",
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(appJs, ctx, { filename: "app.js" });
  return {
    submit(value) {
      input.value = String(value);
      if (!submitHandler) throw new Error("submit ハンドラ未配線");
      submitHandler({ preventDefault: () => {} });
      return result.textContent;
    },
  };
}
const pct = (price, base) => {
  const p = (price - base) / base * 100;
  return (p > 0 ? "+" : "") + p.toFixed(1) + "%";
};

// ---------- 2) 実データサンプルで判定 ----------
if (sample) {
  const a = sample.attrs;
  const sell = Number(a.sell), buy = Number(a.buy);
  const app = runApp(a);
  const cheap = Math.max(1, Math.floor(sell / 2));
  const outCheap = app.submit(cheap);
  ok(outCheap.includes("フリマ相場と比べてかなり割安"),
    `相場の半額（¥${cheap.toLocaleString()}）は「かなり割安」: ${outCheap.slice(0, 80)}`);
  ok(outCheap.includes(pct(cheap, sell)),
    `フリマ相場との差 ${pct(cheap, sell)} を表示`);
  if (a.avg) {
    ok(outCheap.includes(pct(cheap, Number(a.avg))),
      `平均との差 ${pct(cheap, Number(a.avg))} を表示`);
  }
  ok(outCheap.includes("¥" + buy.toLocaleString()),
    `買取価格 ¥${buy.toLocaleString()} との距離を表示`);
  const pricey = sell * 2;
  const outPricey = app.submit(pricey);
  ok(outPricey.includes("フリマ相場と比べてかなり割高") &&
     outPricey.includes(pct(pricey, sell)),
    `相場の2倍（¥${pricey.toLocaleString()}）は「かなり割高」${pct(pricey, sell)}`);
  const outSame = app.submit(sell);
  ok(outSame.includes("相場並み"), "相場と同額は「相場並み」");
  const outEmpty = app.submit("");
  ok(outEmpty.includes("判定したい価格を入力してください"),
    "空入力では入力を促す");
}

// ---------- 3) 参照価格が一部だけ／無い場合 ----------
{
  const buyOnly = runApp({ buy: "1000", "buy-label": "買取価格（フルコンプ）" });
  const out = buyOnly.submit(900);
  ok(out.includes("底値圏") && !out.includes("フリマ相場（中央値） ¥"),
    `買取のみのカードは買取基準で判定し、無い項目は出さない: ${out.slice(0, 80)}`);
  const none = runApp({});
  const outNone = none.submit(1000);
  ok(outNone.includes("判定できません"),
    "参照価格が無ければ判定できない旨を表示");
}

console.log(failures ? `\n== ${failures} FAIL ==` : "\n== ALL PASS ==");
process.exit(failures ? 1 : 0);
