#!/usr/bin/env python3
"""アイカツカード買取＆相場観測所 収集器。

データ源:
  - pricebase: PRICE BASE アイカツ買取目安表 (1ページ) を直接取得。
    金額が明示された行だけを観測対象にし、価格を記録する
    （「買取中！」のみの行は価格なし＝対象外。フルコンプ掲載分は
    そちらで拾う）。
  - fullcomp: フルコンプ秋葉原店のアイカツ！アンコール買取表
    (kaitori/16264) を直接取得。全行に買取価格が付くアンコールの
    主軸。表データは静的HTML内の JS 配列 (var tableData) に埋め
    込まれているため、正規表現で全行パースする。秋葉原店の買取表
    一覧に旧シリーズのアイカツ表は無い（2026-12-06 確認）ため、
    旧シリーズの買取は PRICE BASE が担う。
  - furima: Yahoo!フリマ (paypayfleamarket.yahoo.co.jp) の出品中
    価格の統計（平均・中央値・出品数）。対象は買取表2源の和集合
    （＝カードマスタ）の全カードで、カードごとに検索する。
    パラレル版と通常版はタイトル内の「パラレル／★」有無で分離
    する（価格帯が2桁違うため分離必須）。同一クエリで取れる
    通常／パラレルは1リクエストにまとめる。

同定キー (cards.code): 「シリーズ区分|型番|レアリティ|パラレル|
バリエーション」の複合キー。型番だけでは一意にならない
（年次違いの同型番、(第1弾)/(特典) 等の同型番バリエーション、
再録）ための設計（フェーズ1 STATUS.md 参照）。
ただしキーにカード名は含まれないため、寄せ（セクション由来の
シリーズ推定・レアリティ空違い等）は必ず名前一致を条件にする。
同一キーで名前が違う行は別バリアントとして variant に名前を
入れて分離し、衝突として集計・警告・runs 記録する
（PDCA 2026-12-17、ホロカ博衣こより SR 欠落の横展開。アイカツ
ではプロモ PA-005 等9件が年次シリーズ側へ吸収され欠落していた）。

価格記録は「変化した日だけ記録」方式。同一 (code, source) で
(price, stock) が前回記録と同一なら新規行を作らない。
furima_stats も (mean, median, count) が同一なら記録しない。

カード画像は selfhost ステップで自前配信に切り替えるものがある
（assets/card-img/<slug>.jpg.b64、ホロカ観測所と同方式）。
image_url が '/assets/%' のものは store_master の COALESCE により
収集側では絶対に上書きされない。
"""
import argparse
import datetime
import html as html_mod
import os
import re
import sqlite3
import statistics
import sys
import time
import unicodedata
import urllib.request
import urllib.error
import urllib.parse

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(BASE, "data", "kansoku.db")
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

PRICEBASE_URL = "https://price-base.com/useful/aikatu-kaitorilist"
FULLCOMP_URL = "https://www.fullcomp.jp/akihabara/kaitori/16264"
FURIMA_SEARCH = "https://paypayfleamarket.yahoo.co.jp/search/"

# フリマ検索のリクエスト間隔（秒）。取得時間と合わせて実効
# 約5〜6秒/件になる。人間の検索閲覧の範囲に収める設計値。
FURIMA_INTERVAL = 4.0

# PRICE BASE のセクション名 → (シリーズキー, 表示名)
SERIES_MAP = {
    "アイカツ！アンコール": ("encore", "アイカツ！アンコール"),
    "アイカツプラネット！": ("planet", "アイカツプラネット！"),
    "2012～2013シリーズ": ("y2012", "アイカツ！（2012～2013）"),
    "2014シリーズ": ("y2014", "アイカツ！（2014）"),
    "2015シリーズ": ("y2015", "アイカツ！（2015）"),
    "2016シリーズ": ("y2016", "アイカツ！（2016）"),
    "アイカツスターズ！": ("stars", "アイカツスターズ！"),
    "アイカツフレンズ！・オンパレード！": ("friends", "アイカツフレンズ！／オンパレード！"),
    "プロモ・限定カード": ("promo", "プロモ・限定カード"),
    "カードセット・付属品": ("set", "カードセット・付属品"),
    "高額カード": ("high", "高額カード"),
}
# シリーズ解決の優先順（先に処理したセクションのシリーズを正とする。
# プロモ・高額カードは他セクションとの重複掲載が多いため後ろ）
SECTION_ORDER = [
    "アイカツ！アンコール", "アイカツプラネット！",
    "2012～2013シリーズ", "2014シリーズ", "2015シリーズ",
    "2016シリーズ", "アイカツスターズ！",
    "アイカツフレンズ！・オンパレード！",
    "カードセット・付属品", "プロモ・限定カード", "高額カード",
]
SERIES_NAMES = {v[0]: v[1] for v in SERIES_MAP.values()}

RARITY_JP = {
    "ノーマル": "N", "レア": "R", "プレミアムレア": "PR",
    "アンコールレア": "ER", "キャンペーンレア": "CP",
}
CODE_TOKEN_RE = re.compile(r"^[A-Za-z0-9★][A-Za-z0-9★-]*-\S+$")

# 型番パースに失敗して捨てた行の記録（PDCA 2026-12-13、ラブカ
# LL! 表記欠落の横展開）。捨てた行は main() で stderr 警告＋
# runs(source='unparsed') に残し、無言で落とさない。
UNPARSED_CODES = []


def _record_unparsed(item):
    item = str(item).strip()
    if item and item not in UNPARSED_CODES:
        UNPARSED_CODES.append(item)


def _flush_unparsed(conn, today):
    if not UNPARSED_CODES:
        return
    note = "unparsed dropped: " + ",".join(UNPARSED_CODES[:50])
    print("WARNING " + note, file=sys.stderr)
    try:
        conn.execute(
            """INSERT OR REPLACE INTO runs
               (date, source, fetched, stored, note)
               VALUES (?, 'unparsed', ?, 0, ?)""",
            (today, len(UNPARSED_CODES), note))
        conn.commit()
    except Exception:
        pass


# 同一型番・同一レアリティで名前が違うバリアントの衝突記録
# （PDCA 2026-12-17、ホロカ博衣こより hBP04-012-SR 欠落の
# 横展開）。衝突は無言で上書き・吸収せず、分離した上で
# main() で stderr 警告＋runs(source='collision') に残す。
COLLISIONS = []


def _record_collision(item):
    item = str(item).strip()
    if item and item not in COLLISIONS:
        COLLISIONS.append(item)


def _flush_collisions(conn, today):
    if not COLLISIONS:
        return
    note = "name collisions separated: " + " / ".join(COLLISIONS[:50])
    print("WARNING " + note, file=sys.stderr)
    try:
        conn.execute(
            """INSERT OR REPLACE INTO runs
               (date, source, fetched, stored, note)
               VALUES (?, 'collision', ?, 0, ?)""",
            (today, len(COLLISIONS), note))
        conn.commit()
    except Exception:
        pass



def fetch(url, timeout=60):
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "ja,en;q=0.9",
    })
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", errors="ignore")


def norm(s):
    return unicodedata.normalize("NFKC", s or "").strip()


def make_key(series, card_code, rarity, parallel, variant):
    return "|".join([series, card_code, rarity or "",
                     "P" if parallel else "", variant or ""])


# variant のうち、別物のカードを示すもの（同一カード寄せの対象外）。
# 「キャラクターサイン入り」はサイン入りという別商品のため、同じ
# 型番・名前でも別カードとして残す。それ以外の variant（「第1弾」
# 「S.H.Figuarts特典」等）は PB の掲載タイトル由来の注記で、同一
# カードの別タイトル掲載があり得るため寄せ対象とする（2026-12-07
# ランキング重複 PDCA）。
IDENTITY_VARIANTS = {"キャラクターサイン入り"}


# ---------- PRICE BASE ----------
def parse_pricebase_meta(meta):
    """meta 文字列から (型番, レアリティ, 年次) を取り出す。

    形式バリエーション: 'ER E1-30' / 'SEC U3-37' / 'ノーマル P-42' /
    'レア 01-51' / 'レア 14 06-49' / '15 PA-019' / '16 PA-003' /
    'プレミアムレア 32-★-★'。型番は末尾トークン、レアリティは
    先頭トークン（日本語ラベル or 英字コード）、年次は2桁数字
    トークン。型番が取れない行は (None, ...) を返す。
    """
    parts = norm(meta).split()
    if not parts:
        return None, None, None
    # 型番トークンは末尾とは限らない（2026-12-13 実測:
    # 'EP-019 N' の逆順表記4件が末尾前提で脱落していた）。
    code = None
    code_i = None
    for i, tok in enumerate(parts):
        if CODE_TOKEN_RE.match(tok) and any(
                ch.isdigit() or ch == "★" for ch in tok):
            code = tok.upper()
            code_i = i
            break
    if code is None:
        return None, None, None
    rarity = None
    year = None
    for tok in parts[:code_i] + parts[code_i + 1:]:
        if tok in RARITY_JP:
            rarity = RARITY_JP[tok]
        elif re.fullmatch(r"[A-Za-z]+\+?", tok):
            rarity = tok.upper()
        elif re.fullmatch(r"\d{2}", tok):
            year = tok
    return code, rarity, year


def clean_pb_name(title, rarity):
    """PRICE BASE のタイトルから (コーデ名, パラレル, バリエーション)。

    タイトル形式: 'コーデ名/キャラ名'、アンコール分は
    'コーデ名 ER（パラレル）' のようにレアリティ表記と
    （パラレル）が付き、旧シリーズは 'コーデ名(第1弾)/キャラ名'
    のようにバリエーション括弧が付く。
    """
    name = norm(title)
    parallel = "（パラレル）" in name or "(パラレル)" in name
    name = name.replace("（パラレル）", "").replace("(パラレル)", "")
    name = name.split("/")[0].strip()
    # 末尾のレアリティ表記（' ER' 等）を落とす
    if rarity:
        m = re.search(r"\s+" + re.escape(rarity) + r"$", name)
        if m:
            name = name[:m.start()].strip()
    # 末尾のバリエーション括弧
    variant = ""
    m = re.search(r"[（(]([^（）()]+)[）)]$", name)
    if m:
        variant = m.group(1).strip()
        name = name[:m.start()].strip()
    return name, parallel, variant


def infer_series(code, year):
    """高額カードセクション等でシリーズが決まらない行の推定。"""
    if year:
        if year in ("12", "13"):
            return "y2012"
        if year in ("14", "15", "16"):
            return "y20" + year
    if code:
        if code.startswith(("E1-", "EP-")):
            return "encore"
        if code.startswith("U"):
            return "planet"
        if code.startswith(("FJ", "OPR")):
            return "friends"
        if code.startswith(("SA-", "S")):
            return "stars"
    return "high"


def pb_full_image_url(url):
    """PRICE BASE 画像URLのサムネイル接尾辞（-206x300 等）を外し、
    原寸URLを返す。

    2026-12-07 画質対応（社長指摘）: PB ページの <img> は WordPress
    の生成サムネイル（-206x300 / -300x206 等）を指していて、その
    まま保存するとカードページで小さい画像が拡大表示されていた。
    原寸ファイルは接尾辞を外したURLに常時存在する（実測で確認）。
    selfhost 側の候補生成 (_pb_image_candidates) と同じ正規化を、
    保存時点でも行う。"""
    if not url:
        return url
    return re.sub(r"-\d+x\d+(?=\.[a-z]+$)", "", url)


# プレースホルダ画像の判定（PDCA 2026-12-09）。
# PRICE BASE は画像未掲載のカードに coming-soon.jpg（「Coming Soon」
# の文字入り画像）を差し込む。このURLは HTTP 200 で返るため、
# 「URL が空でない」「疎通する」だけの判定では画像ありと誤判定し、
# プレースホルダのままランキングに載る事故になった（04-48
# ドリーミーキャンディワンピ他8件）。プレースホルダは収集時点で
# 「画像なし（NULL）」として扱い、selfhost で実画像を用意する。
PLACEHOLDER_IMAGE_MARKERS = ("coming-soon", "coming_soon", "noimage",
                             "no-image", "no_image", "placeholder")


def is_placeholder_image(url):
    if not url:
        return False
    u = url.lower()
    return any(m in u for m in PLACEHOLDER_IMAGE_MARKERS)


def parse_pricebase(page_html):
    """全セクションを処理順に走査し、行リストを返す。

    各行: {section, series_hint, card_code, rarity, year, name,
    parallel, variant, price（金額明示が無ければ None）, image_url}
    """
    raw_sections = {}
    sections = re.split(
        r'<div[^>]*class="pack-section"[^>]*data-pack="([^"]*)"[^>]*>',
        page_html)
    for i in range(1, len(sections) - 1, 2):
        raw_sections[html_mod.unescape(sections[i]).strip()] = sections[i + 1]
    # 第1パス: セット商品の同梱品ブロックを特定する。
    # PRICE BASE はセット商品の行の直後に同梱カードを並べ、各カードの
    # 価格欄にもセット価格を繰り返し表示する（2026-12-08
    # チアフルパステル12枚にセット価格¥52,500が付いた混入の対策）。
    # 同梱カードとセット価格の対応を集め、第2パスで「そのカードに付いた
    # セット価格と同額の価格」だけを単品価格から除外する。別セクションに
    # ある同カードの正規の単品価格（異なる金額）は残す。
    inclusions = {}
    for body in raw_sections.values():
        cur_set_price = None
        for li in re.findall(r"<li>(.*?)</li>", body, re.S):
            title_m = re.search(
                r'class="price-list-title"[^>]*>(.*?)</p>', li, re.S)
            meta_m = re.search(
                r'class="price-list-meta"[^>]*>(.*?)</p>', li, re.S)
            price_m = re.search(
                r'class="price-list-price"[^>]*>(.*?)</p>', li, re.S)
            if not (title_m and meta_m):
                continue
            title = html_mod.unescape(
                re.sub(r"<[^>]+>", "", title_m.group(1))).strip()
            meta = html_mod.unescape(
                re.sub(r"<[^>]+>", "", meta_m.group(1))).strip()
            li_price = None
            if price_m:
                pm = re.search(r"[\d,]+", re.sub(
                    r"<[^>]+>", "", price_m.group(1)))
                if pm:
                    li_price = int(pm.group(0).replace(",", ""))
            li_code, _r, _y = parse_pricebase_meta(meta)
            if li_code is None:
                if li_price is not None and (
                        "同梱品" in title or "セット" in title):
                    cur_set_price = li_price
                continue
            if cur_set_price is not None and li_price is not None:
                if li_price == cur_set_price:
                    inclusions[li_code] = cur_set_price
                else:
                    cur_set_price = None
    for sec_name in raw_sections:
        if sec_name not in SERIES_MAP:
            # 未知セクションは丸ごと落ちるため必ず記録する
            _record_unparsed("pricebase unknown-section: " + sec_name)
    rows = []
    for sec_name in SECTION_ORDER:
        body = raw_sections.get(sec_name)
        if body is None:
            _record_unparsed("pricebase missing-section: " + sec_name)
            continue
        series, _disp = SERIES_MAP[sec_name]
        for li in re.findall(r"<li>(.*?)</li>", body, re.S):
            title_m = re.search(
                r'class="price-list-title"[^>]*>(.*?)</p>', li, re.S)
            meta_m = re.search(
                r'class="price-list-meta"[^>]*>(.*?)</p>', li, re.S)
            price_m = re.search(
                r'class="price-list-price"[^>]*>(.*?)</p>', li, re.S)
            if not (title_m and meta_m):
                _record_unparsed(
                    "pricebase no-title/meta section=%s li=%s"
                    % (sec_name, re.sub(r"<[^>]+>", " ", li)[:160]))
                continue
            title = html_mod.unescape(
                re.sub(r"<[^>]+>", "", title_m.group(1))).strip()
            meta = html_mod.unescape(
                re.sub(r"<[^>]+>", "", meta_m.group(1))).strip()
            price = None
            if price_m:
                ptxt = re.sub(r"<[^>]+>", "", price_m.group(1))
                pm = re.search(r"[\d,]+", ptxt)
                if pm:
                    price = int(pm.group(0).replace(",", ""))
            code, rarity, year = parse_pricebase_meta(meta)
            if code is None:
                # 型番が取れない行（セット・付属品等）は対象外だが
                # 無言で捨てない（2026-12-13 実測173件、大半は
                # セット商品。単品カードの新表記が混ざればここに
                # 出る）
                _record_unparsed(
                    "pricebase no-code section=%s title=%s meta=%s"
                    % (sec_name, title, meta))
                continue
            if price is not None and inclusions.get(code) == price:
                # セット同梱品に付いたセット価格は単品価格ではない。
                price = None
            name, parallel, variant = clean_pb_name(title, rarity)
            img_m = re.search(r'<img[^>]*src="([^"]+)"', li)
            img_url = pb_full_image_url(
                html_mod.unescape(img_m.group(1))) if img_m else None
            if is_placeholder_image(img_url):
                img_url = None
            rows.append({
                "section": sec_name, "series_hint": series,
                "card_code": code, "rarity": rarity, "year": year,
                "name": name, "parallel": parallel, "variant": variant,
                "price": price, "image_url": img_url,
            })
    return rows


# ---------- フルコンプ（秋葉原店・アンコール） ----------
FC_ROW_RE = re.compile(
    r'\[(\d+),\s*"([^"]*)",\s*"([^"]*)",\s*"([^"]*)",\s*"([^"]*)",'
    r'\s*"([^"]*)",\s*"([^"]*)",\s*"([^"]*)"\]')


def parse_fullcomp(page_html):
    rows = []
    for m in FC_ROW_RE.finditer(page_html):
        _no, part, _type, rar_raw, name_raw, _note, _x, price_s = m.groups()
        rar_jp = norm(rar_raw)  # 半角カナ→全角
        rarity = RARITY_JP.get(rar_jp, rar_jp)
        name_field = norm(name_raw)
        parallel = ("★" in name_field) or ("※パラレル" in name_field)
        code_m = re.search(r"\(([A-Za-z0-9★-]+)\)", name_field)
        if not code_m:
            _record_unparsed("fullcomp no-code: " + name_field[:160])
            continue
        card_code = code_m.group(1).upper()
        # 型番末尾にレアリティ表記がくっつく表記がある
        # （例: 'E1-35PR★' → 'E1-35'）
        suf = re.match(r"^(.+-\d+)(?:[A-Z]+★?|★)$", card_code)
        if suf:
            card_code = suf.group(1)
        name = re.sub(r"^【[^】]*】", "", name_field)
        name = re.sub(r"\([^()]*\)\s*(※パラレル)?\s*$", "", name).strip()
        price = int(price_s.replace(",", "")) if price_s.strip() else None
        rows.append({
            "series_hint": "encore", "card_code": card_code,
            "rarity": rarity, "name": name, "parallel": parallel,
            "variant": "", "part": part, "price": price,
            "image_url": None,
        })
    return rows


# ---------- キー解決（2源の和集合マスタ） ----------
def resolve_master(pb_rows, fc_rows):
    """買取2源の行から canonical key を確定し、マスタを返す。

    戻り値: {key: card_dict}, {key: {"pricebase": price,
    "fullcomp": price}}
    - PRICE BASE は金額明示行のみマスタ入りする（未掲載カードは
      フルコンプ側で拾う）。
    - 同一 (series, card_code, parallel, variant) でレアリティが
      片方だけ空の重複は、レアリティ付きの方へ寄せる。
    """
    cards = {}
    prices = {}

    def add(row, source):
        series = row["series_hint"]
        if series == "set":
            # セット・付属品セクションにも単品カードの重複掲載が
            # あるため、既存カードがあればそちらへ寄せる
            cand = set()
            for k, c in cards.items():
                # 名前一致を必須にする（PDCA 2026-12-17）: 同型番・
                # 同レアリティでも名前が違えば別バリアントであり、
                # 名前を見ずに寄せると片方が欠落する。
                if (c["card_code"] == row["card_code"]
                        and c["name"] == row["name"]
                        and c["parallel"] == (1 if row["parallel"] else 0)
                        and c["variant"] == row.get("variant", "")
                        and (not c["rarity"] or not row.get("rarity")
                             or c["rarity"] == row["rarity"])):
                    cand.add(c["series"])
            if len(cand) == 1:
                series = cand.pop()
        if series in ("high", "promo"):
            series = infer_series(row["card_code"], row.get("year"))
            if series == "high" and row["series_hint"] == "promo":
                series = "promo"
            # 推定できなかった行は、既存カード（シリーズセクション
            # 由来）に同一カードがあればそちらへ寄せる
            # （高額カードセクションは他セクションとの重複掲載）
            if series in ("high", "promo"):
                cand = set()
                for k, c in cards.items():
                    if (c["card_code"] == row["card_code"]
                            and c["name"] == row["name"]
                            and c["parallel"] == (1 if row["parallel"]
                                                  else 0)
                            and c["variant"] == row.get("variant", "")
                            and (not c["rarity"] or not row.get("rarity")
                                 or c["rarity"] == row["rarity"])):
                        cand.add(c["series"])
                if len(cand) == 1:
                    series = cand.pop()
        key = make_key(series, row["card_code"], row.get("rarity"),
                       row["parallel"], row.get("variant", ""))
        if key not in cards:
            # 同一カードの重複掲載寄せ: 型番＋名前＋パラレルが一致する
            # 既存カードが1つだけあれば、セクション由来のシリーズより
            # そちらを正とする（高額カード等の年次推定で別キー化する
            # のを防ぐ）。variant は寄せの条件にしない: PB が同一
            # カードを「(第1弾)」「(S.H.Figuarts特典)」の2タイトルで
            # 掲載し、variant 違いだけで別カード化してランキング重複
            # を起こしたため（2026-12-07）。ただし variant が別物を
            # 示す場合（IDENTITY_VARIANTS）は寄せない。
            same = [k for k, c in cards.items()
                    if c["card_code"] == row["card_code"]
                    and c["name"] == row["name"]
                    and c["parallel"] == (1 if row["parallel"] else 0)
                    and c["variant"] not in IDENTITY_VARIANTS
                    and row.get("variant", "") not in IDENTITY_VARIANTS
                    and (not c["rarity"] or not row.get("rarity")
                         or c["rarity"] == row["rarity"])]
            if len(same) == 1:
                key = same[0]
                series = cards[key]["series"]
        if key not in cards:
            # レアリティ空違いの既存キーがあればそちらへ寄せる
            alt = None
            for k, c in cards.items():
                p = k.split("|")
                if (p[0] == series and p[1] == row["card_code"]
                        and c["name"] == row["name"]
                        and p[3] == ("P" if row["parallel"] else "")
                        and p[4] == row.get("variant", "")
                        and (p[2] == "" or not row.get("rarity"))):
                    alt = k
                    break
            if alt:
                key = alt
        if key in cards and cards[key]["name"] != row["name"]:
            # 同一キー（シリーズ|型番|レアリティ|パラレル|variant）
            # で名前が違う＝別バリアント。無言で吸収せず、variant に
            # 名前を入れた別キーへ分離し衝突として記録する
            # （PDCA 2026-12-17）。
            _record_collision(
                "%s existing=%s incoming=%s"
                % (key, cards[key]["name"], row["name"]))
            sep_variant = ((row.get("variant", "") + "・")
                           if row.get("variant") else "") + row["name"]
            key = make_key(series, row["card_code"], row.get("rarity"),
                           row["parallel"], sep_variant)
            row = dict(row, variant=sep_variant)
        if key not in cards:
            cards[key] = {
                "code": key, "name": row["name"],
                "rarity": row.get("rarity"),
                "series": series,
                "series_name": SERIES_NAMES.get(series, series),
                "card_code": row["card_code"],
                "part": row.get("part"),
                "parallel": 1 if row["parallel"] else 0,
                "variant": row.get("variant", ""),
                "image_url": row.get("image_url"),
            }
            prices[key] = {}
        else:
            c = cards[key]
            if not c.get("image_url") and row.get("image_url"):
                c["image_url"] = row["image_url"]
            if not c.get("part") and row.get("part"):
                c["part"] = row["part"]
            if not c.get("rarity") and row.get("rarity"):
                # レアリティが判明したのでキーを作り直す
                new_key = make_key(series, row["card_code"],
                                   row["rarity"], row["parallel"],
                                   row.get("variant", ""))
                if new_key != key and new_key not in cards:
                    cards[new_key] = cards.pop(key)
                    cards[new_key]["code"] = new_key
                    cards[new_key]["rarity"] = row["rarity"]
                    prices[new_key] = prices.pop(key)
                    key = new_key
        if row.get("price") is not None:
            # 同一ソース内の重複掲載は先勝ち（シリーズセクションを
            # 高額カード・プロモより先に処理している）
            prices[key].setdefault(source, row["price"])
    # 正規版を先に処理する: 同一カードの別タイトル掲載
    # （「(第1弾)」「(S.H.Figuarts特典)」）は先勝ちで正規版の価格を
    # 採用するため、特典系バリエーションを同一セクション内で後回し
    # にする（PB の掲載順への依存を断ち、採用価格を確定させる。
    # 2026-12-07 ランキング重複の再発防止）。安定ソートのため
    # それ以外の順序は変わらない。
    def _pb_order(r):
        try:
            sec_i = SECTION_ORDER.index(r["section"])
        except ValueError:
            sec_i = len(SECTION_ORDER)
        return (sec_i, 1 if r.get("variant") == "S.H.Figuarts特典" else 0)
    pb_rows = sorted(pb_rows, key=_pb_order)
    for r in pb_rows:
        if r["price"] is not None:
            add(r, "pricebase")
    for r in fc_rows:
        add(r, "fullcomp")
    return cards, prices


# ---------- Yahoo!フリマ ----------
def furima_search(keyword):
    """検索1ページ目（最大100件）の出品 [(id, title, price)]。

    ヒット0件は HTTP 404 で返るため、出品なしとして [] を返す。
    """
    url = FURIMA_SEARCH + urllib.parse.quote(keyword)
    req = urllib.request.Request(url, headers={
        "User-Agent": UA, "Accept-Language": "ja"})
    try:
        with urllib.request.urlopen(req, timeout=40) as r:
            h = r.read().decode("utf-8", errors="ignore")
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return []
        raise
    items = {}
    for im in re.finditer(
            r'\{"id":"(z\d+)","title":"((?:[^"\\]|\\.)*)","price":(\d+)', h):
        title = im.group(2)
        if "\\u" in title:
            title = title.encode().decode("unicode_escape", errors="ignore")
        items[im.group(1)] = (title, int(im.group(3)))
    return [(i, t, p) for i, (t, p) in items.items()]


SET_WORDS = ("セット", "一式", "コンプリート", "まとめ売り", "まとめ")


def furima_stats_for(items, card):
    """出品リストから対象カード分を絞り、統計を返す。

    絞り込み: 型番がタイトルにあるものを主とし（アンコール等）、
    無ければコーデ名一致で拾う（旧シリーズ）。セット売り等の
    タイトルは除外。パラレルは「パラレル／★」有無で分離する。
    戻り値: (mean, median, count) / 出品なしは None。
    """
    code = card["card_code"]
    name = card["name"]
    code_hits = [it for it in items if code and code in norm(it[1])]
    if code_hits:
        pool = code_hits
    else:
        # 名前一致で拾う場合、別型番（アンコール再録 E1-xx 等）が
        # タイトルに明記された出品は別カードなので除外する
        pool = []
        for it in items:
            t = norm(it[1])
            if not (name and name in t):
                continue
            others = re.findall(r"[A-Z]{1,3}\d*-\d+", t)
            if any(o != code for o in others):
                continue
            pool.append(it)
    sel = []
    for _id, title, price in pool:
        t = norm(title)
        if any(w in t for w in SET_WORDS):
            continue
        is_par = ("パラレル" in t) or ("★" in t)
        if is_par != bool(card["parallel"]):
            continue
        sel.append(price)
    if not sel:
        return None
    return (round(statistics.mean(sel)), int(statistics.median(sel)),
            len(sel))


def furima_query(card):
    """カードの検索クエリ。アンコール／プラネットは型番＋コーデ名、
    旧シリーズは型番をタイトルに書く出品がほぼ無いためコーデ名。"""
    if card["series"] in ("encore", "planet"):
        return "%s %s" % (card["card_code"], card["name"])
    return card["name"]


# ---------- DB ----------
SCHEMA = """
CREATE TABLE IF NOT EXISTS cards (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  rarity TEXT,
  series TEXT,
  series_name TEXT,
  card_code TEXT,
  part TEXT,
  parallel INTEGER NOT NULL DEFAULT 0,
  variant TEXT,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  image_url TEXT
);
CREATE TABLE IF NOT EXISTS prices (
  code TEXT NOT NULL,
  source TEXT NOT NULL,
  date TEXT NOT NULL,
  price INTEGER,
  stock INTEGER,
  PRIMARY KEY (code, source, date)
);
CREATE TABLE IF NOT EXISTS furima_stats (
  code TEXT NOT NULL,
  date TEXT NOT NULL,
  mean INTEGER,
  median INTEGER,
  count INTEGER NOT NULL,
  PRIMARY KEY (code, date)
);
CREATE TABLE IF NOT EXISTS runs (
  date TEXT NOT NULL,
  source TEXT NOT NULL,
  fetched INTEGER NOT NULL,
  stored INTEGER NOT NULL,
  note TEXT,
  PRIMARY KEY (date, source)
);
"""


def record_run(conn, today, source, fetched, stored, note=""):
    prev = conn.execute(
        "SELECT fetched FROM runs WHERE source = ? AND date < ? "
        "ORDER BY date DESC LIMIT 1", (source, today)).fetchone()
    if prev and prev[0] and fetched < prev[0] * 0.5:
        note = (note + " WARN_FETCHED_DROP prev=%d" % prev[0]).strip()
        print("WARNING: %s fetched dropped sharply: prev=%d now=%d"
              % (source, prev[0], fetched), file=sys.stderr)
    conn.execute(
        """INSERT INTO runs (date, source, fetched, stored, note)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(date, source) DO UPDATE SET
             fetched = excluded.fetched,
             stored = MAX(runs.stored, excluded.stored),
             note = excluded.note""",
        (today, source, fetched, stored, note))
    conn.commit()


def reconcile_with_db(conn, cards, prices):
    """当日の解決キーを DB 既存キーへ寄せる（レアリティ空違い）。

    PB の meta 表記ゆれでレアリティが空になった日は、既存の
    レアリティ付きキーと別キーが生まれ同一カードが2レコード化
    する（実測 2026-12-17: y2016|PZ-006|R| 既存に対し当日解決は
    レアリティ空。従来は同型番プロモ行の吸収で偶然埋まっていた）。
    DB に無いキーで、シリーズ・型番・名前・パラレル・variant が
    一致しレアリティだけ違う（片方が空）既存カードが1件だけ
    あれば、そのキーへリマップする。名前が違うものは寄せない。
    """
    existing = conn.execute(
        "SELECT code, name, rarity, series, card_code, parallel,"
        " variant FROM cards").fetchall()
    by_identity = {}
    for code, name, rarity, series, card_code, parallel, variant in existing:
        by_identity.setdefault(
            (series, card_code, name, parallel, variant or ""),
            []).append((code, rarity))
    for key in list(cards):
        if any(code == key for code, _r in by_identity.get(
                (cards[key]["series"], cards[key]["card_code"],
                 cards[key]["name"], cards[key]["parallel"],
                 cards[key].get("variant", "")), [])):
            continue
        cands = [(code, rarity) for code, rarity in by_identity.get(
            (cards[key]["series"], cards[key]["card_code"],
             cards[key]["name"], cards[key]["parallel"],
             cards[key].get("variant", "")), [])
            if not rarity or not cards[key].get("rarity")]
        if len(cands) != 1:
            continue
        new_key, db_rarity = cands[0]
        if new_key in cards:
            continue
        card = cards.pop(key)
        card["code"] = new_key
        if db_rarity:
            card["rarity"] = db_rarity
        cards[new_key] = card
        if key in prices:
            prices.setdefault(new_key, {}).update(prices.pop(key))
    return cards, prices


def store_master(conn, cards, today):
    # 過去に保存されたプレースホルダURLの掃除（PDCA 2026-12-09）。
    # image_url は COALESCE で既存値が勝つため、parse 側で弾いても
    # 既存行のプレースホルダは残り続ける。ここで NULL に戻し、
    # selfhost が実画像を用意できる状態にする。
    for m in PLACEHOLDER_IMAGE_MARKERS:
        conn.execute(
            "UPDATE cards SET image_url = NULL"
            " WHERE LOWER(image_url) LIKE ?",
            ("%" + m + "%",))
    existing_names = dict(conn.execute(
        "SELECT code, name FROM cards").fetchall())
    for c in cards.values():
        if (c["code"] in existing_names
                and existing_names[c["code"]] != c["name"]):
            # DB既存行と名前が違う同一キーは別バリアントの衝突。
            # ON CONFLICT の name 上書きで既存カードを潰さず、
            # 記録してこの行の保存を止める（PDCA 2026-12-17）。
            _record_collision(
                "store %s existing=%s incoming=%s"
                % (c["code"], existing_names[c["code"]], c["name"]))
            continue
        conn.execute(
            """INSERT INTO cards (code, name, rarity, series, series_name,
                                  card_code, part, parallel, variant,
                                  first_seen, last_seen, image_url)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(code) DO UPDATE SET
                 name = excluded.name,
                 rarity = COALESCE(excluded.rarity, cards.rarity),
                 part = COALESCE(excluded.part, cards.part),
                 last_seen = excluded.last_seen,
                 image_url = COALESCE(cards.image_url,
                                      excluded.image_url)""",
            (c["code"], c["name"], c["rarity"], c["series"],
             c["series_name"], c["card_code"], c["part"], c["parallel"],
             c["variant"], today, today, c["image_url"]))
    conn.commit()


def store_price(conn, code, source, today, price, stock=None):
    """変化した日だけ記録。記録したら True。"""
    if price is None:
        return False
    prev = conn.execute(
        """SELECT price, stock FROM prices
           WHERE code = ? AND source = ? ORDER BY date DESC LIMIT 1""",
        (code, source)).fetchone()
    if prev and prev[0] == price and prev[1] == stock:
        return False
    conn.execute(
        """INSERT OR REPLACE INTO prices (code, source, date, price, stock)
           VALUES (?, ?, ?, ?, ?)""",
        (code, source, today, price, stock))
    return True


def collect_buy(today, conn):
    """買取2源を取得し、マスタと価格を保存する。マスタを返す。"""
    raw_dir = os.path.join(BASE, "data", "raw", today)
    os.makedirs(raw_dir, exist_ok=True)
    pb_html = fetch(PRICEBASE_URL)
    with open(os.path.join(raw_dir, "pricebase.html"), "w",
              encoding="utf-8") as f:
        f.write(pb_html)
    pb_rows = parse_pricebase(pb_html)
    pb_priced = [r for r in pb_rows if r["price"] is not None]
    print("pricebase: rows=%d priced=%d" % (len(pb_rows), len(pb_priced)),
          flush=True)
    fc_html = fetch(FULLCOMP_URL)
    with open(os.path.join(raw_dir, "fullcomp.html"), "w",
              encoding="utf-8") as f:
        f.write(fc_html)
    fc_rows = parse_fullcomp(fc_html)
    print("fullcomp: rows=%d" % len(fc_rows), flush=True)

    cards, prices = resolve_master(pb_rows, fc_rows)
    cards, prices = reconcile_with_db(conn, cards, prices)
    store_master(conn, cards, today)
    stored = {"pricebase": 0, "fullcomp": 0}
    fetched = {"pricebase": 0, "fullcomp": 0}
    for key, srcs in prices.items():
        for src, price in srcs.items():
            if price is not None:
                fetched[src] += 1
                if store_price(conn, key, src, today, price):
                    stored[src] += 1
    conn.commit()
    record_run(conn, today, "pricebase", fetched["pricebase"],
               stored["pricebase"],
               "rows=%d priced_rows=%d unpriced_not_in_master=%d"
               % (len(pb_rows), len(pb_priced),
                  len(pb_rows) - len(pb_priced)))
    record_run(conn, today, "fullcomp", fetched["fullcomp"],
               stored["fullcomp"], "rows=%d" % len(fc_rows))
    print("master: %d cards" % len(cards), flush=True)
    return cards


def collect_furima(today, conn, cards, limit=None,
                   interval=FURIMA_INTERVAL):
    """カードごとにフリマ検索し、相場統計を記録する。

    通常／パラレル等の同一クエリは1リクエストにまとめる。
    """
    groups = {}
    for c in cards.values():
        groups.setdefault(furima_query(c), []).append(c)
    queries = sorted(groups)
    if limit:
        queries = queries[:limit]
    print("furima: %d unique queries for %d cards (interval %.1fs)"
          % (len(queries), len(cards), interval), flush=True)
    stored = 0
    with_price = 0
    errors = 0
    for i, q in enumerate(queries):
        try:
            items = furima_search(q)
        except Exception as e:
            print("furima: query %r FAILED %s" % (q, e), file=sys.stderr,
                  flush=True)
            errors += 1
            items = []
            time.sleep(10)
        for c in groups[q]:
            st = furima_stats_for(items, c) if items else None
            if st is None:
                mean = median = None
                count = 0
            else:
                mean, median, count = st
                with_price += 1
            prev = conn.execute(
                """SELECT mean, median, count FROM furima_stats
                   WHERE code = ? ORDER BY date DESC LIMIT 1""",
                (c["code"],)).fetchone()
            if prev and tuple(prev) == (mean, median, count):
                continue
            conn.execute(
                """INSERT OR REPLACE INTO furima_stats
                   (code, date, mean, median, count)
                   VALUES (?, ?, ?, ?, ?)""",
                (c["code"], today, mean, median, count))
            stored += 1
            if count > 0:
                store_price(conn, c["code"], "furima", today, median,
                            count)
        conn.commit()
        if (i + 1) % 25 == 0:
            print("furima: %d/%d queries done (with_price=%d stored=%d "
                  "errors=%d)" % (i + 1, len(queries), with_price, stored,
                                  errors), flush=True)
        if i + 1 < len(queries):
            time.sleep(interval)
    record_run(conn, today, "furima", len(queries), stored,
               "cards_with_price=%d errors=%d interval=%.1fs"
               % (with_price, errors, interval))
    print("furima: done queries=%d cards_with_price=%d stored=%d "
          "errors=%d" % (len(queries), with_price, stored, errors),
          flush=True)
    return with_price


# ---------- 画像の自前配信 (selfhost) ----------
# ホロカ観測所と同方式：画像が無い／死んでいるカードの画像を
# PRICE BASE の掲載画像から取得して JPG 化し、リポジトリ同梱
# (assets/card-img/<slug>.jpg.b64) に切り替える。生成器が
# dist/assets/card-img/ へ復元して自前配信する。
# image_url が '/assets/%' のものは store_master 側でも絶対に
# 上書きしない（COALESCE で既存値が勝つ）。
# Pillow が無い環境（GitHub Actions 等）では何もせずスキップする。

CARD_IMG_DIR = os.path.join(BASE, "assets", "card-img")
# GitHub連携の1ファイル上限の目安。b64 がこれを超える画像は
# 品質・サイズを落として収める（push 不能になるため）。
B64_LIMIT = 87000


def image_slug(code):
    return re.sub(r"[^a-z0-9-]", "_", code.lower())


def fetch_bytes(url):
    """curl でバイナリ取得し (HTTPステータス, バイト列) を返す。
    通信自体の失敗は (0, b"")。"""
    import subprocess
    try:
        proc = subprocess.run(
            ["curl", "-s", "--max-time", "60", "-A", "Mozilla/5.0",
             "-w", "\n%{http_code}", url],
            capture_output=True, timeout=90)
    except Exception:
        return 0, b""
    body, _, code = proc.stdout.rpartition(b"\n")
    try:
        status = int(code.strip())
    except ValueError:
        return 0, b""
    return status, body


def _encode_jpg_b64(im, quality):
    import base64
    import io
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=quality)
    return base64.encodebytes(buf.getvalue())


def _save_selfhost(code, data):
    """画像バイト列を JPG 化して assets/card-img/<slug>.jpg.b64 に
    保存し、自前配信パスを返す。"""
    import io
    from PIL import Image
    im = Image.open(io.BytesIO(data))
    im.load()
    if im.width < 50 or im.height < 50:
        raise ValueError("image too small: %sx%s" % (im.width, im.height))
    if im.mode != "RGB":
        im = im.convert("RGB")
    b64 = _encode_jpg_b64(im, 82)
    if len(b64) > B64_LIMIT:
        for q in (78, 72, 66, 60):
            b64 = _encode_jpg_b64(im, q)
            if len(b64) <= B64_LIMIT:
                break
    if len(b64) > B64_LIMIT:
        w, h = im.size
        for scale in (0.9, 0.8, 0.7, 0.6, 0.5):
            small = im.resize((int(w * scale), int(h * scale)),
                              Image.LANCZOS)
            b64 = _encode_jpg_b64(small, 66)
            if len(b64) <= B64_LIMIT:
                break
    os.makedirs(CARD_IMG_DIR, exist_ok=True)
    path = os.path.join(CARD_IMG_DIR, image_slug(code) + ".jpg.b64")
    with open(path, "wb") as f:
        f.write(b64)
    return "/assets/card-img/%s.jpg" % image_slug(code)


def _fetch_working(candidates):
    """候補URLを順に取得し、最初に 200 で画像として開けたものの
    (URL, バイト列) を返す。全滅時は (None, saw_status)。
    saw_status は「1件でもHTTP応答があったか」。"""
    saw_status = False
    for url in candidates:
        if not url:
            continue
        status, data = fetch_bytes(url)
        if status:
            saw_status = True
        if status != 200 or not data:
            continue
        try:
            import io
            from PIL import Image
            im = Image.open(io.BytesIO(data))
            im.load()
            if im.width < 50 or im.height < 50:
                continue
        except Exception:
            continue
        return url, data, saw_status
    return None, None, saw_status


def _url_status(url):
    """URL の HTTP ステータスを返す。接続自体に失敗したら None
    （一時的な障害とみなし、そのカードには触らない判断に使う）。"""
    import subprocess
    out = subprocess.run(
        ["curl", "-sI", "-A", "Mozilla/5.0", "--max-time", "25",
         "-o", "/dev/null", "-w", "%{http_code}", url],
        capture_output=True, text=True).stdout.strip()
    return int(out) if out.isdigit() and out != "000" else None


def pb_image_index(pb_html):
    """PRICE BASE ページの全行（金額なし行を含む）から
    (型番, パラレル) → [(名前, 画像URL)] の索引を作る。

    parse_pricebase が meta 解釈に失敗して落とす行（例:
    ' EP-019 N'）があるため、li 単位の走査で補完する。
    """
    index = {}

    def add(row):
        if not row.get("image_url") or not row.get("card_code"):
            return
        if is_placeholder_image(row["image_url"]):
            return
        key = (row["card_code"], bool(row["parallel"]))
        index.setdefault(key, []).append((row["name"], row["image_url"]))

    for row in parse_pricebase(pb_html):
        add(row)
    for li in re.findall(r"<li>(.*?)</li>", pb_html, re.S):
        title_m = re.search(
            r'class="price-list-title"[^>]*>(.*?)</p>', li, re.S)
        meta_m = re.search(
            r'class="price-list-meta"[^>]*>(.*?)</p>', li, re.S)
        img_m = re.search(r'<img[^>]*src="([^"]+)"', li)
        if not (title_m and meta_m and img_m):
            continue
        meta = html_mod.unescape(
            re.sub(r"<[^>]+>", "", meta_m.group(1))).strip()
        m = re.match(r"^([A-Za-z0-9]+-\d+)\s+([A-Z]+)$", meta)
        if not m:
            continue
        title = html_mod.unescape(
            re.sub(r"<[^>]+>", "", title_m.group(1))).strip()
        name, parallel, _variant = clean_pb_name(title, m.group(2))
        add({"card_code": m.group(1), "name": name,
             "parallel": parallel,
             "image_url": html_mod.unescape(img_m.group(1))})
    return index


def _pb_image_candidates(card, index):
    """カードに対応する PRICE BASE 画像URL候補（フルサイズ優先）。

    ファイル名に型番・レアリティが含まれ、パラレル版は _p1 を
    含むことを検証してから採用する（別カードの画像を掴まない
    ためのガード）。"""
    cc = (card["card_code"] or "").lower()
    rar = (card["rarity"] or "").lower()
    if not cc:
        return []
    name_norm = norm(card["name"]).replace("＆", "&")
    scored = []
    for name, url in index.get((card["card_code"],
                                bool(card["parallel"])), []):
        fn = url.rsplit("/", 1)[-1].lower()
        if cc not in fn:
            continue
        if rar and not re.search(
                r"[_-]" + re.escape(rar) + r"([_.-]|$)", fn):
            continue
        if ("_p1" in fn) != bool(card["parallel"]):
            continue
        scored.append((norm(name).replace("＆", "&") == name_norm, url))
    scored.sort(key=lambda t: not t[0])
    out = []
    for _eq, url in scored:
        full = re.sub(r"-\d+x\d+(?=\.[a-z]+$)", "", url)
        for cand in (full, url):
            if cand not in out:
                out.append(cand)
    return out


def _official_image_candidates(card):
    """公式カードリスト（card.aikatsu.net）の画像URL候補。

    旧シリーズ（型番 NN-NN 形式）は全種が
    cardlist/images/cardlist/cardimg/<型番>.png で公開されている
    （2026-12-09 実測）。PRICE BASE に画像が無いカードの第一の
    供給元にする。フレンズ／オンパレード／プラネットはカテゴリ
    番号が型番から一意に決まらないため対象外（必要時に手動で
    用意する）。
    """
    cc = (card["card_code"] or "").strip()
    if re.fullmatch(r"\d{2}-\d+", cc):
        return ["https://card.aikatsu.net/cardlist/images/cardlist/"
                "cardimg/%s.png" % cc]
    return []


def selfhost_images(conn, today, pb_html=None):
    """画像が NULL のカードと、リモートURLが死んでいるカード、
    プレースホルダURLのカードを実画像の自前配信へ切り替える。

    供給元は公式カードリスト（旧シリーズの型番パターン）と
    PRICE BASE（フルコンプ買取表には画像が無い。PB は金額なし行
    にも画像があるが、画像未掲載カードにはプレースホルダしか
    無いため、その場合は公式側が供給元になる）。
    どの候補からも取得できないカードはそのまま（NULL は
    プレースホルダ表示になる）にして、件数だけ報告する。
    """
    try:
        from PIL import Image  # noqa: F401
    except ImportError:
        print("selfhost: Pillow not available, skipped", file=sys.stderr)
        return 0
    if pb_html is None:
        raw_path = os.path.join(BASE, "data", "raw", today,
                                "pricebase.html")
        if os.path.exists(raw_path):
            with open(raw_path, encoding="utf-8") as f:
                pb_html = f.read()
        else:
            pb_html = fetch(PRICEBASE_URL)
    index = pb_image_index(pb_html)
    stats = {"saved": 0, "alive": 0, "unresolved": 0, "error": 0}
    rows = conn.execute(
        "SELECT code, card_code, name, rarity, parallel, image_url"
        " FROM cards").fetchall()
    for code, card_code, name, rarity, parallel, url in rows:
        if url and url.startswith("/assets/"):
            if os.path.exists(os.path.join(
                    CARD_IMG_DIR, image_slug(code) + ".jpg.b64")):
                continue
        elif url and not is_placeholder_image(url):
            st = _url_status(url)
            if st is None or st == 200:
                stats["alive"] += 1
                continue
        card = {"card_code": card_code, "name": name,
                "rarity": rarity, "parallel": parallel}
        cands = _official_image_candidates(card)
        cands += _pb_image_candidates(card, index)
        got_url, data, _saw = _fetch_working(cands)
        if got_url is None:
            stats["unresolved"] += 1
            print("selfhost: no image found for %s (%s)"
                  % (code, card_code), file=sys.stderr)
            continue
        try:
            new_path = _save_selfhost(code, data)
        except Exception as e:
            print("selfhost: save failed %s (%s)" % (code, e),
                  file=sys.stderr)
            stats["error"] += 1
            continue
        conn.execute("UPDATE cards SET image_url = ? WHERE code = ?",
                     (new_path, code))
        stats["saved"] += 1
    conn.commit()
    print("selfhost: saved=%d alive=%d unresolved=%d error=%d"
          % (stats["saved"], stats["alive"], stats["unresolved"],
             stats["error"]), flush=True)
    return stats["saved"]



# ---------- 画像の全件自前配信 (selfhost_all, 2026-12-12 社長指示) ----------
# リモート画像を全件、自前サーバー配信へ切り替える。
# - 同定は複合キー: code 自体が型番+レアリティ(+パラレル/バリアント/
#   シリーズ)を含み、保存ファイル名は code の slug。型番単独では扱わない。
# - 取得元URLは収集時に商品ブロック/買取表の行(商品名+型番+レアリティ)
#   と紐付けてDBへ保存されたものだけを使う。同一URLを別名義
#   (名前・レアリティ違い)の複数カードが共有する場合は混線の疑いとして
#   載せず未取得に倒す。汎用画像・プレースホルダ・SOLD OUTスタンプも除外。
# - 解像度は落とさない。WebP quality=88 で圧縮のみ行う
#   (原画がWebPでそれより小さい場合は原画バイト列をそのまま使う)。
# - 保存は assets/card-img/<slug>.webp (バイナリ)。生成器が dist へ複写。
#   既存の <slug>.jpg.b64 自前画像はそのまま維持する。
# - 取得できないものは image_url を変えず未取得として件数・コードを記録する
#   (壊れたURLや他カード画像で埋めない。ランキングからは外さない)。
# - GitHub Actions では保存した画像をその場で commit/push する
#   (ワークフローの git add 対象外リポジトリでも翌日消えないため。
#   失敗しても収集・生成・デプロイは止めない)。

SELFHOST_KIND = "aikatsu"
_CARD_IMG_DIR_ALL = os.path.join(BASE, "assets", "card-img")
_GENERIC_MARKERS = ("coming-soon", "coming_soon", "noimage", "no-image",
                    "no_image", "placeholder", "llocg0000")


def _slug_all(code):
    return re.sub(r"[^a-z0-9-]", "_", str(code).lower())


def _ensure_pillow():
    try:
        from PIL import Image  # noqa: F401
        return True
    except ImportError:
        pass
    # GitHub Actions (ラブカ) には Pillow が無いため、その場で入れる。
    import subprocess
    try:
        subprocess.run([sys.executable, "-m", "pip", "install", "--quiet",
                        "pillow"], timeout=300, check=True)
        from PIL import Image  # noqa: F401
        return True
    except Exception as e:
        print("selfhost_all: Pillow unavailable (%s), skipped" % e,
              file=sys.stderr)
        return False


def _selfhost_candidates(row):
    """row=(code,name,rarity,series,image_url,table) の候補URL列。"""
    code, name, rarity, series, url, table = row
    cands = []
    if SELFHOST_KIND == "horoka" and table == "cards":
        model = code.rsplit("-", 1)[0]
        off = official_candidate_url(series, model, rarity)
        if off:
            cands.append(off)
        if rarity == "P":
            cands.append("https://hololive-official-cardgame.com/"
                         "wp-content/images/cardlist/hPR/%s_P.png" % model)
        if url:
            cands.append(url)
        # 公式に無い分はカードラボ買取/販売のスタンプ無し版を試す
        nm = decoded_image_name(url) if url and "c-labo" in url else None
        if not nm and model and rarity:
            nm = "product/%s_%s.png" % (model, rarity)
        if nm:
            cands += kaitori_variant_urls(nm)[:1]
            cands += clabo_variant_urls(nm)[:1]
            d = direct_image_url(nm)
            if d:
                cands.append(d)
    elif SELFHOST_KIND == "aikatsu":
        if url:
            cands.append(url)
        # 画像なし/プレースホルダ時の公式候補 (旧シリーズ型番 NN-NN)
        parts = str(code).split("|")
        cc = parts[1] if len(parts) > 1 else ""
        if re.fullmatch(r"\d{2}-\d+", cc or ""):
            cands.append("https://card.aikatsu.net/cardlist/images/"
                         "cardlist/cardimg/%s.png" % cc)
    else:  # rabuka
        if url and "/_/" in url:
            nm = decoded_image_name(url)
            if nm:
                cands.append("https://www.c-labo-online.jp/data/c-labo/"
                             + nm)
        if url:
            cands.append(url)
    out = []
    for u in cands:
        if not u or u in out:
            continue
        low = u.lower()
        if any(m in low for m in _GENERIC_MARKERS):
            continue
        if "534f4c44204f5554" in low:  # SOLD OUT スタンプ入り
            continue
        out.append(u)
    return out


def _fetch_encode(task):
    """1件取得+圧縮。(row, status, payload) を返す。
    status: ok / unresolved / error。payload は ok 時 dict。"""
    row, cands = task
    code, name, rarity, series, url, table = row
    import hashlib
    import io
    last_status = None
    for cand in cands:
        try:
            req = urllib.request.Request(
                urllib.parse.quote(cand, safe=":/?&=%#"),
                headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=45) as resp:
                data = resp.read()
                last_status = resp.status
        except Exception as e:
            last_status = getattr(e, "code", None) or str(e)[:60]
            continue
        try:
            from PIL import Image
            im = Image.open(io.BytesIO(data))
            im.load()
        except Exception:
            last_status = "not-image"
            continue
        w, h = im.size
        if w < 150 or h < 150 or not (0.45 <= w / h <= 2.2):
            last_status = "bad-size %dx%d" % (w, h)
            continue
        digest = hashlib.sha256(data).hexdigest()
        if im.format == "WEBP" and len(data) <= 130000:
            return row, "ok", {"ext": "webp", "data": data, "w": w, "h": h,
                               "src": cand, "sha": digest,
                               "orig_bytes": len(data)}
        rgb = im.convert("RGB")
        if max(rgb.size) > 1200:
            # 巨大原画 (2756px等) のみ表示速度のため長辺1200pxへ。
            # 通常カード (〜640px) の解像度は落とさない。
            r = 1200 / max(rgb.size)
            rgb = rgb.resize((int(rgb.width * r), int(rgb.height * r)),
                             Image.LANCZOS)
        buf = io.BytesIO()
        rgb.save(buf, "WEBP", quality=88, method=4)
        enc = buf.getvalue()
        return row, "ok", {"ext": "webp", "data": enc, "w": w, "h": h,
                           "src": cand, "sha": digest,
                           "orig_bytes": len(data)}
    return row, "unresolved", {"last": last_status, "cands": cands}


def _git_commit_assets():
    """Actions 上で assets/card-img の新規画像を commit/push する。"""
    if os.environ.get("GITHUB_ACTIONS") != "true":
        return
    if os.environ.get("SELFHOST_NO_GIT_COMMIT"):
        return
    import subprocess

    def run(*a):
        return subprocess.run(a, cwd=BASE, capture_output=True,
                              text=True, timeout=1800)
    try:
        run("git", "config", "user.name", "github-actions[bot]")
        run("git", "config", "user.email",
            "41898282+github-actions[bot]@users.noreply.github.com")
        run("git", "add", "assets/card-img")
        if run("git", "diff", "--cached", "--quiet").returncode == 0:
            return
        r = run("git", "commit", "-m",
                "selfhost card images (auto)")
        if r.returncode != 0:
            print("selfhost_all: git commit failed: %s"
                  % (r.stdout + r.stderr)[-500:], file=sys.stderr)
            return
        run("git", "pull", "--rebase", "origin", "main")
        r = run("git", "push", "origin", "HEAD:main")
        print("selfhost_all: git push assets rc=%d" % r.returncode,
              flush=True)
        if r.returncode != 0:
            print((r.stdout + r.stderr)[-500:], file=sys.stderr)
    except Exception as e:
        print("selfhost_all: git commit/push failed (%s)" % e,
              file=sys.stderr)


def selfhost_all(conn, today):
    if not _ensure_pillow():
        return 0
    limit = int(os.environ.get("SELFHOST_LIMIT") or 0)
    if not limit and os.environ.get("GITHUB_ACTIONS") == "true":
        # 初回一括で日次ジョブをタイムアウトさせないための上限。
        # 残りは翌日以降の実行で続きから取得する (取得済みは kept)。
        limit = 1600
    workers = int(os.environ.get("SELFHOST_WORKERS") or 6)
    rows = []
    for code, name, rarity, series, url in conn.execute(
            "SELECT code, name, rarity, %s, image_url FROM cards "
            "ORDER BY (SELECT MAX(price) FROM prices "
            "WHERE prices.code = cards.code) DESC"
            % ("series" if SELFHOST_KIND != "aikatsu" else "series")):
        rows.append((code, name, rarity, series, url, "cards"))
    if SELFHOST_KIND != "aikatsu":
        for code, name, url in conn.execute(
                "SELECT code, name, image_url FROM boxes"):
            rows.append((code, name, None, None, url, "boxes"))
    # 同一URLを別名義で共有するものは混線疑いとして除外
    by_url = {}
    for r in rows:
        if r[4] and r[4].startswith("http"):
            by_url.setdefault(r[4], set()).add((r[1], r[2]))
    shared_bad = {u for u, s in by_url.items() if len(s) > 1}
    tasks = []
    kept = 0
    for r in rows:
        code, name, rarity, series, url, table = r
        slug = _slug_all(code)
        if url and url.startswith("/assets/"):
            # 既存自前画像: ファイル実在を確認できれば維持。
            # 実在しなければ再取得対象に回す (候補は公式等から再構成)。
            fn = os.path.join(_CARD_IMG_DIR_ALL,
                              url.rsplit("/", 1)[-1])
            if os.path.exists(fn) or os.path.exists(fn + ".b64"):
                kept += 1
                continue
            r = (code, name, rarity, series, None, table)
        elif url in shared_bad:
            print("selfhost_all: shared-url skipped %s %s %s"
                  % (code, name, url), file=sys.stderr)
            continue
        cands = _selfhost_candidates(r)
        if SELFHOST_KIND == "aikatsu" and not cands:
            continue
        tasks.append((r, cands))
    if limit:
        tasks = tasks[:limit]
    print("selfhost_all: targets=%d kept=%d shared_bad=%d"
          % (len(tasks), kept, len(shared_bad)), flush=True)
    os.makedirs(_CARD_IMG_DIR_ALL, exist_ok=True)
    saved = unresolved = dup_hash = 0
    seen_hash = {}
    unresolved_list = []
    from concurrent.futures import ThreadPoolExecutor, as_completed
    done = 0
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [ex.submit(_fetch_encode, t) for t in tasks]
        for fut in as_completed(futs):
            row, status, payload = fut.result()
            code, name, rarity, series, url, table = row
            done += 1
            if status != "ok":
                unresolved += 1
                unresolved_list.append((code, name, rarity,
                                        payload.get("last")))
                continue
            prev = seen_hash.get(payload["sha"])
            if prev and prev != (name, rarity):
                dup_hash += 1
                unresolved += 1
                unresolved_list.append((code, name, rarity,
                                        "dup-hash with %s" % (prev,)))
                continue
            seen_hash[payload["sha"]] = (name, rarity)
            slug = _slug_all(code)
            path = os.path.join(_CARD_IMG_DIR_ALL,
                                slug + "." + payload["ext"])
            with open(path, "wb") as f:
                f.write(payload["data"])
            conn.execute(
                "UPDATE %s SET image_url = ? WHERE code = ?" % table,
                ("/assets/card-img/%s.%s" % (slug, payload["ext"]), code))
            saved += 1
            if saved % 100 == 0:
                conn.commit()
            if done % 500 == 0:
                print("selfhost_all: progress %d/%d saved=%d unresolved=%d"
                      % (done, len(tasks), saved, unresolved), flush=True)
    conn.commit()
    for code, name, rarity, why in unresolved_list[:50]:
        print("selfhost_all: unresolved %s %s %s (%s)"
              % (code, name, rarity, why), file=sys.stderr)
    note = ("saved=%d kept=%d unresolved=%d dup_hash=%d shared_bad=%d"
            % (saved, kept, unresolved, dup_hash, len(shared_bad)))
    try:
        conn.execute(
            """INSERT INTO runs (date, source, fetched, stored, note)
               VALUES (?, 'selfhost_all', ?, ?, ?)
               ON CONFLICT(date, source) DO UPDATE SET
                 fetched = excluded.fetched,
                 stored = excluded.stored, note = excluded.note""",
            (today, len(tasks), saved, note))
        conn.commit()
    except Exception:
        pass
    print("selfhost_all: " + note, flush=True)
    if saved:
        _git_commit_assets()
    return saved


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source",
                    choices=["pricebase", "fullcomp", "buy", "furima",
                             "all", "selfhost"])
    ap.add_argument("--date", default=None)
    ap.add_argument("--furima-limit", type=int, default=None,
                    help="フリマ検索クエリ数の上限（テスト用）")
    ap.add_argument("--furima-interval", type=float,
                    default=FURIMA_INTERVAL)
    args = ap.parse_args()
    today = args.date or datetime.datetime.now(
        datetime.timezone(datetime.timedelta(hours=9))).strftime("%Y-%m-%d")

    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.executescript(SCHEMA)

    failed = []
    cards = None
    if args.source in ("pricebase", "fullcomp", "buy", "furima", "all"):
        try:
            cards = collect_buy(today, conn)
        except Exception as e:
            print("buy: FAILED %s" % e, file=sys.stderr)
            failed.append("buy")
    if args.source in ("furima", "all"):
        try:
            collect_furima(today, conn, cards, limit=args.furima_limit,
                           interval=args.furima_interval)
        except Exception as e:
            print("furima: FAILED %s" % e, file=sys.stderr)
            failed.append("furima")
    if args.source in ("buy", "all", "selfhost"):
        try:
            selfhost_all(conn, today)
        except Exception as e:
            # 画像の自前配信は失敗しても収集全体は止めない
            print("selfhost: FAILED %s" % e, file=sys.stderr)
    _flush_unparsed(conn, today)
    _flush_collisions(conn, today)
    conn.close()
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
