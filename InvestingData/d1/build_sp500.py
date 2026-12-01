"""S&P 500 + 러셀 1000 합집합을 yfinance로 수집해 D1(stocks, op_income_history)용 SQL 파일을 만든다.
겹치는 종목은 1행만 두고 stocks.indices 에 소속 지수("S&P500 R1000")를 기록한다.

설치:  pip install yfinance pandas lxml requests
실행:  python build_sp500.py                 (전체 → sp500_data.sql)
       python build_sp500.py --limit 10      (앞 10종목만 테스트)
       python build_sp500.py --symbols AAPL MSFT GOOGL
적재:  npx wrangler d1 execute investing_stocks --remote --file=sp500_data.sql
       또는 python build_sp500.py --upload   (수집 후 바로 D1 적재)
       wrangler로 직접 적재할 땐 최초 1회 ADDED_COLS 열을 ALTER TABLE 로 추가해야 함
코스피 종목(currency='KRW')은 build_kospi.py 가 관리하며 여기서는 건드리지 않는다.
S&P 400·600 전용 종목은 build_sp1000.py 가 수집한다 (indices 태그는 두 스크립트 모두 4개 지수 기준).
"""
import argparse
import io
import logging
import math
import os
import re
import shutil
import sqlite3
import ssl
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timezone
from pathlib import Path

import certifi
import pandas as pd
import requests
import yfinance as yf

HERE = Path(__file__).resolve().parent
SP500_URL = "https://en.wikipedia.org/wiki/List_of_S%26P_500_companies"
R1000_URL = "https://en.wikipedia.org/wiki/List_of_Russell_1000_companies"
SP400_URL = "https://en.wikipedia.org/wiki/List_of_S%26P_400_companies"
SP600_URL = "https://en.wikipedia.org/wiki/List_of_S%26P_600_companies"
# 전체 수집 시 미국 종목 정리(prune)를 허용하는 지수별 최소 종목 수 (목록 파싱 이상 시 대량 삭제 방지)
MIN_COUNTS = {"S&P500": 450, "R1000": 900, "S&P400": 350, "S&P600": 500}
EXCHANGES = {"NMS": "NASDAQ", "NGM": "NASDAQ", "NCM": "NASDAQ", "NYQ": "NYSE",
             "ASE": "NYSE American", "PCX": "NYSE Arca", "BTS": "Cboe"}
# 한 회사가 두 클래스로 편입된 경우 제외할 쪽 (GOOGL·FOXA·NWSA만 유지)
SECONDARY_CLASSES = {"GOOG", "FOX", "NWS"}
# 워커 /stocks?all=1 캐시 버전이 MAX(updated_at)이라 같은 날 재적재도 구분되도록 시각 포함
RUN_AT = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

# 값이 없는 항목의 404 등은 None 으로 처리하므로 yfinance 자체 오류 로그는 숨김
logging.getLogger("yfinance").setLevel(logging.CRITICAL)


def _ca_bundle():
    """certifi + Windows 인증서 저장소(회사망 SSL 검사 루트 포함)를 합친 PEM 경로."""
    if sys.platform != "win32":
        return certifi.where()
    ctx = ssl.create_default_context()
    pems = [ssl.DER_cert_to_PEM_cert(c) for c in ctx.get_ca_certs(binary_form=True)]
    path = HERE / ".ca_bundle.pem"
    path.write_text(Path(certifi.where()).read_text(encoding="utf-8") + "\n" + "".join(pems),
                    encoding="utf-8")
    return str(path)


CA = _ca_bundle()
os.environ.setdefault("REQUESTS_CA_BUNDLE", CA)
os.environ.setdefault("CURL_CA_BUNDLE", CA)
try:
    from curl_cffi import requests as curl_requests
    # yfinance는 세션·crumb를 전역 싱글턴에 두므로 모든 스레드가 같은 세션을 써야 함
    YF_SESSION = curl_requests.Session(impersonate="chrome", verify=CA)
except ImportError:
    YF_SESSION = None


def _ticker(symbol):
    return yf.Ticker(symbol, session=YF_SESSION) if YF_SESSION else yf.Ticker(symbol)


QUOTE_SUMMARY_URL = "https://query2.finance.yahoo.com/v10/finance/quoteSummary/"
# t.info(2회)·추정치·내부자 요청 4회를 quoteSummary 1회로 합친다
INFO_MODULES = ["price", "financialData", "quoteType", "defaultKeyStatistics",
                "assetProfile", "summaryDetail"]
EXTRA_MODULES = ["earningsTrend", "netSharePurchaseActivity"]


def _raw(v):
    return v.get("raw") if isinstance(v, dict) and "raw" in v else v


def quote_summary(t):
    """(info 평탄화 dict, {기간: earningsTrend 항목}, 내부자 순매수 주식 수)."""
    params = {"modules": ",".join(INFO_MODULES + EXTRA_MODULES), "corsDomain": "finance.yahoo.com",
              "formatted": "false", "symbol": t.ticker}
    j = t._data.get_raw_json(QUOTE_SUMMARY_URL + t.ticker, params=params)
    res = ((j or {}).get("quoteSummary") or {}).get("result") or []
    if not res:
        raise ValueError("quoteSummary 없음")
    data = res[0]
    info = {}
    for m in INFO_MODULES:
        for k, v in (data.get(m) or {}).items():
            v = _raw(v)
            if v is not None and k not in info:
                info[k] = v
    trend = {x.get("period"): x for x in (data.get("earningsTrend") or {}).get("trend") or []}
    insider = _raw((data.get("netSharePurchaseActivity") or {}).get("netInfoShares"))
    return info, trend, insider


def _tr(trend, period, block, key, scale=1.0):
    return num(_raw(((trend.get(period) or {}).get(block) or {}).get(key)), scale)

STOCK_COLS = [
    "symbol", "name", "exchange", "indices", "currency", "sector", "industry", "market_cap", "fy0",
    "rev_est_0y", "rev_est_1y", "rev_growth_0y", "rev_growth_1y",
    "eps_growth_0y", "eps_growth_1y", "roe_ttm", "roe_est_0y", "roe_est_1y",
    "eps_est_0y", "eps_est_1y", "eps_rev_1m", "eps_rev_3m", "eps_up_30d", "eps_down_30d",
    "forward_pe", "pbr", "price", "high_52w", "low_52w",
    "chg_from_high", "chg_from_low", "chg_1m",
    "volume", "avg_vol_1y", "avg_vol_1w", "vol_chg",
    "inst_pct", "frgn_net_1m", "inst_net_1m", "frgn_net_3m", "inst_net_3m",
    "insider_net_6m", "short_pct", "div_yield", "op_last", "op_yoy", "updated_at",
]
# 최초 스키마 이후 추가된 열 (기존 D1 테이블에 ALTER TABLE 로 추가)
ADDED_COLS = ["indices", "currency", "frgn_net_1m", "inst_net_1m", "frgn_net_3m", "inst_net_3m"]
COL_TYPES = {c: "TEXT" for c in ("name", "exchange", "indices", "currency", "sector",
                                   "industry", "updated_at")}
COL_TYPES.update({c: "INTEGER" for c in ("fy0", "eps_up_30d", "eps_down_30d", "volume",
                                          "avg_vol_1y", "avg_vol_1w", "insider_net_6m")})


def _wiki_table(url, **kw):
    html = requests.get(url, headers={"User-Agent": "Mozilla/5.0"}, timeout=30, verify=CA).text
    return pd.read_html(io.StringIO(html), **kw)[0]


def sp500_symbols():
    df = _wiki_table(SP500_URL, attrs={"id": "constituents"})
    symbols = {s.replace(".", "-") for s in df["Symbol"].astype(str)}
    return sorted(symbols - SECONDARY_CLASSES)


def _one_class_symbols(url, name_col, prefer=()):
    """다중 클래스 회사는 1종목만: prefer에 있는 쪽 > 점 없는 티커 > 표 순서."""
    df = _wiki_table(url, match="Symbol")
    picked = {}
    for name, sym in zip(df[name_col].astype(str), df["Symbol"].astype(str)):
        sym = sym.strip().replace(".", "-")
        if not sym or sym.lower() == "nan":
            continue
        key = re.sub(r"\s*\((Class|Series|Common)[^)]*\)\s*$", "", name).strip().lower()
        rank = (sym not in prefer, "-" in sym)
        if key not in picked or rank < picked[key][0]:
            picked[key] = (rank, sym)
    return sorted(sym for _r, sym in picked.values())


def index_members():
    """{심볼: "S&P500 R1000"} 와 {지수: 종목 수}. 미국 지수 4개를 모두 태깅해
    build_sp500.py / build_sp1000.py 가 같은 종목에 같은 indices 를 쓰도록 한다."""
    lists = {"S&P500": sp500_symbols()}
    for tag, url, col in (("R1000", R1000_URL, "Company"),
                          ("S&P400", SP400_URL, "Security"),
                          ("S&P600", SP600_URL, "Security")):
        prefer = set().union(*lists.values())
        try:
            lists[tag] = _one_class_symbols(url, col, prefer)
        except Exception as exc:
            print("%s 목록 조회 실패: %s" % (tag, exc), file=sys.stderr)
            lists[tag] = []
    tags = {}
    for tag in ("S&P500", "S&P400", "S&P600", "R1000"):
        for s in lists[tag]:
            tags.setdefault(s, []).append(tag)
    return {s: " ".join(t) for s, t in tags.items()}, {k: len(v) for k, v in lists.items()}


def prune_sql(members, counts):
    """어느 미국 지수에도 없는 USD 종목 삭제 SQL. 지수 목록 하나라도 이상하면 빈 문자열."""
    if any(counts.get(k, 0) < n for k, n in MIN_COUNTS.items()):
        print("지수 목록 일부 이상 → 미국 종목 정리 생략: %s" % counts, file=sys.stderr)
        return ""
    keep = ", ".join(sql_val(s) for s in sorted(members))
    return ("\nDELETE FROM stocks WHERE COALESCE(currency, 'USD') = 'USD'"
            " AND symbol NOT IN (%s);" % keep
            + "\nDELETE FROM op_income_history WHERE symbol NOT IN (SELECT symbol FROM stocks);")


def us_build(members):
    def build(s, tries=5):
        row, ops = fetch_with_retry(s, tries)
        row["indices"] = members.get(s)
        return to_sql(row, ops)
    return build


def num(v, scale=1.0):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if math.isnan(f) or math.isinf(f):
        return None
    return f * scale


def pct_change(a, b):
    a, b = num(a), num(b)
    return (a / b - 1) * 100 if a is not None and b else None


# 한 종목의 요청 3개(quoteSummary·일봉·손익)를 동시에 보낸다
_SUB_POOL = ThreadPoolExecutor(max_workers=24)


def collect(symbol):
    t = _ticker(symbol)
    f_qs = _SUB_POOL.submit(quote_summary, t)
    f_hist = _SUB_POOL.submit(_safe, lambda: t.history(period="1y", auto_adjust=False))
    f_inc = _SUB_POOL.submit(_safe, lambda: t.income_stmt)
    try:
        info, trend, insider = f_qs.result()
    finally:
        hist, inc = f_hist.result(), f_inc.result()
    if not info.get("longName") and not info.get("shortName"):
        raise ValueError("info 없음")

    price = num(info.get("currentPrice") or info.get("regularMarketPrice"))
    close = hist["Close"].dropna() if hist is not None and not hist.empty else None
    vol = hist["Volume"].dropna() if hist is not None and not hist.empty else None
    if price is None and close is not None and len(close):
        price = num(close.iloc[-1])
    high, low = num(info.get("fiftyTwoWeekHigh")), num(info.get("fiftyTwoWeekLow"))
    bvps = num(info.get("bookValue"))
    eps0 = _tr(trend, "0y", "earningsEstimate", "avg")
    eps1 = _tr(trend, "+1y", "earningsEstimate", "avg")

    fy0 = None
    if info.get("lastFiscalYearEnd"):
        fy0 = datetime.fromtimestamp(info["lastFiscalYearEnd"], tz=timezone.utc).year + 1

    avg1y = num(vol.mean()) if vol is not None and len(vol) else None
    avg1w = num(vol.tail(5).mean()) if vol is not None and len(vol) else None

    row = {
        "symbol": symbol,
        "name": info.get("longName") or info.get("shortName"),
        "exchange": EXCHANGES.get(info.get("exchange"), info.get("exchange")),
        "currency": "USD",
        "sector": info.get("sector"),
        "industry": info.get("industry"),
        "market_cap": num(info.get("marketCap"), 1e-6),
        "fy0": fy0,
        "rev_est_0y": _tr(trend, "0y", "revenueEstimate", "avg", 1e-6),
        "rev_est_1y": _tr(trend, "+1y", "revenueEstimate", "avg", 1e-6),
        "rev_growth_0y": _tr(trend, "0y", "revenueEstimate", "growth", 100),
        "rev_growth_1y": _tr(trend, "+1y", "revenueEstimate", "growth", 100),
        "eps_growth_0y": _tr(trend, "0y", "earningsEstimate", "growth", 100),
        "eps_growth_1y": _tr(trend, "+1y", "earningsEstimate", "growth", 100),
        "roe_ttm": num(info.get("returnOnEquity"), 100),
        "roe_est_0y": eps0 / bvps * 100 if eps0 is not None and bvps and bvps > 0 else None,
        "roe_est_1y": eps1 / bvps * 100 if eps1 is not None and bvps and bvps > 0 else None,
        "eps_est_0y": eps0,
        "eps_est_1y": eps1,
        "eps_rev_1m": pct_change(_tr(trend, "0y", "epsTrend", "current"),
                                 _tr(trend, "0y", "epsTrend", "30daysAgo")),
        "eps_rev_3m": pct_change(_tr(trend, "0y", "epsTrend", "current"),
                                 _tr(trend, "0y", "epsTrend", "90daysAgo")),
        "eps_up_30d": _tr(trend, "0y", "epsRevisions", "upLast30days"),
        "eps_down_30d": _tr(trend, "0y", "epsRevisions", "downLast30days"),
        "forward_pe": num(info.get("forwardPE")),
        "pbr": num(info.get("priceToBook")),
        "price": price,
        "high_52w": high,
        "low_52w": low,
        "chg_from_high": pct_change(price, high),
        "chg_from_low": pct_change(price, low),
        "chg_1m": pct_change(close.iloc[-1], close.iloc[-21]) if close is not None and len(close) > 21 else None,
        "volume": num(vol.iloc[-1]) if vol is not None and len(vol) else None,
        "avg_vol_1y": avg1y,
        "avg_vol_1w": avg1w,
        "vol_chg": pct_change(avg1w, avg1y),
        "inst_pct": num(info.get("heldPercentInstitutions"), 100),
        "insider_net_6m": num(insider),
        "short_pct": num(info.get("shortPercentOfFloat"), 100),
        "div_yield": num(info.get("trailingAnnualDividendYield"), 100),
        "updated_at": RUN_AT,
    }

    ops = []
    if inc is not None and not inc.empty and "Operating Income" in inc.index:
        for col, v in inc.loc["Operating Income"].items():
            v = num(v, 1e-6)
            if v is not None:
                ops.append((pd.Timestamp(col).year, v))
    ops = sorted(ops)[-5:]
    last = ops[-1][1] if ops else None
    prev = ops[-2][1] if len(ops) > 1 else None
    row["op_last"] = last
    row["op_yoy"] = (last / prev - 1) * 100 if last is not None and prev and prev > 0 else None
    return row, ops


def _safe(fn):
    try:
        return fn()
    except Exception:
        return None


def sql_val(v):
    if v is None:
        return "NULL"
    if isinstance(v, str):
        return "'" + v.replace("'", "''") + "'"
    if isinstance(v, float) and v.is_integer() and abs(v) > 1e6:
        return str(int(v))
    return repr(round(v, 4)) if isinstance(v, float) else str(v)


def to_sql(row, ops):
    out = ["INSERT OR REPLACE INTO stocks (%s) VALUES (%s);" % (
        ", ".join(STOCK_COLS), ", ".join(sql_val(row.get(c)) for c in STOCK_COLS))]
    sym = sql_val(row["symbol"])
    out.append("DELETE FROM op_income_history WHERE symbol = %s;" % sym)
    if ops:
        out.append("INSERT INTO op_income_history (symbol, fiscal_year, operating_income) VALUES %s;"
                   % ", ".join("(%s, %d, %s)" % (sym, y, sql_val(v)) for y, v in ops))
    return "\n".join(out)


def fetch_with_retry(symbol, tries=5):
    for i in range(tries):
        try:
            return collect(symbol)
        except Exception as exc:
            err = exc
            limited = "Rate limited" in str(exc) or "Too Many Requests" in str(exc)
            time.sleep((30 if limited else 2) * (i + 1))
    raise err


def parse_args(default_out, workers=4):
    ap = argparse.ArgumentParser()
    ap.add_argument("--symbols", nargs="*")
    ap.add_argument("--limit", type=int)
    ap.add_argument("--workers", type=int, default=workers)
    ap.add_argument("--out", default=str(HERE / default_out))
    ap.add_argument("--upload", action="store_true", help="저장 후 wrangler로 원격 D1에 적재")
    ap.add_argument("--log", help="콘솔 출력을 이 파일에도 덧붙임")
    args = ap.parse_args()
    if args.log:
        logf = open(args.log, "a", encoding="utf-8")
        sys.stdout = _Tee(sys.__stdout__, logf)
        sys.stderr = _Tee(sys.__stderr__, logf)
    return args


def schema_sql():
    return "\n".join(
        ["CREATE TABLE IF NOT EXISTS stocks (",
         "  symbol TEXT PRIMARY KEY,",
         ",\n".join("  %s %s" % (c, COL_TYPES.get(c, "REAL")) for c in STOCK_COLS[1:]),
         ");",
         "CREATE TABLE IF NOT EXISTS op_income_history (",
         "  symbol TEXT NOT NULL, fiscal_year INTEGER NOT NULL, operating_income REAL,",
         "  PRIMARY KEY (symbol, fiscal_year)",
         ");"])


def run_all(symbols, build, workers, retry_wait=30):
    """build(심볼, tries) -> SQL 문자열을 병렬 실행하고 실패분은 단일 작업으로 재시도."""
    results, failed = {}, []
    n, t0 = len(symbols), time.time()
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(build, s): s for s in symbols}
        for i, f in enumerate(as_completed(futs), 1):
            s = futs[f]
            el = time.time() - t0
            prog = "[%d/%d %3d%% 경과 %s 남은 %s]" % (
                i, n, i * 100 // n, _mmss(el), _mmss(el / i * (n - i)))
            try:
                results[s] = f.result()
                print("%s %s OK" % (prog, s))
            except Exception as exc:
                failed.append(s)
                print("%s %s 실패: %s" % (prog, s, exc), file=sys.stderr)

    if failed:
        print("실패 %d종목 재시도 (단일 작업)" % len(failed))
        time.sleep(retry_wait)
        retry, failed = failed, []
        for i, s in enumerate(retry, 1):
            try:
                results[s] = build(s, tries=3)
                print("[재시도 %d/%d] %s OK" % (i, len(retry), s))
            except Exception as exc:
                failed.append(s)
                print("[재시도 %d/%d] %s 실패: %s" % (i, len(retry), s, exc), file=sys.stderr)
    return results, failed


def finish(args, schema, results, failed):
    body = "\n\n".join(results[s] for s in sorted(results))
    Path(args.out).write_text(schema.rstrip() + "\n\n" + body + "\n", encoding="utf-8")
    print("저장: %s (성공 %d, 실패 %d)" % (args.out, len(results), len(failed)))
    if failed:
        print("실패 종목:", " ".join(failed))
    if args.upload:
        # D1은 SQL 오류를 D1_RESET_DO로만 알려주므로 로컬 SQLite로 먼저 검증
        try:
            sqlite3.connect(":memory:").executescript(Path(args.out).read_text(encoding="utf-8"))
        except sqlite3.Error as exc:
            print("SQL 검증 실패, 적재 중단: %s" % exc, file=sys.stderr)
            sys.exit(1)
        sys.exit(upload(args.out))


def main():
    args = parse_args("sp500_data.sql")
    members, counts = index_members()
    # S&P400/600 전용 종목은 build_sp1000.py 가 수집
    mine = sorted(s for s, t in members.items() if "S&P500" in t or "R1000" in t)
    symbols = [s.upper() for s in args.symbols] if args.symbols else mine
    if args.limit:
        symbols = symbols[: args.limit]
    print("대상 %d종목 (S&P500 %d, R1000 %d, 합집합 %d)"
          % (len(symbols), counts["S&P500"], counts["R1000"], len(mine)))

    schema = schema_sql()
    dup = ", ".join(sql_val(s) for s in sorted(SECONDARY_CLASSES))
    schema += "\nDELETE FROM stocks WHERE symbol IN (%s);" % dup
    schema += "\nDELETE FROM op_income_history WHERE symbol IN (%s);" % dup
    if not args.symbols and not args.limit:
        schema += prune_sql(members, counts)
    results, failed = run_all(symbols, us_build(members), args.workers)
    finish(args, schema, results, failed)


def upload(sql_path):
    npx = shutil.which("npx")
    if not npx:
        print("npx를 찾을 수 없습니다 (Node.js 설치 필요)", file=sys.stderr)
        return 1
    env = dict(os.environ)
    # 회사망 SSL 검사 루트를 Node가 신뢰하도록
    env["NODE_OPTIONS"] = (env.get("NODE_OPTIONS", "") + " --use-system-ca").strip()
    # 작업 스케줄러 등 콘솔 없는 실행에서 입력 대기로 멈추지 않도록 비대화형 강제
    env["CI"] = "1"
    env["WRANGLER_SEND_METRICS"] = "false"
    base = [npx, "--yes", "wrangler", "d1", "execute", "investing_stocks", "--remote", "--yes"]

    def wrangler(arg, timeout, echo):
        """wrangler 실행 → (exit code, 출력). 시간 초과 시 프로세스 트리 종료 후 exit -1."""
        p = subprocess.Popen(base + [arg], cwd=str(HERE.parent), env=env,
                             stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, encoding="utf-8", errors="replace")
        # npx.cmd만 죽이면 하위 node가 파이프를 잡고 있어 트리째 종료
        expired = []

        def kill():
            expired.append(1)
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)], capture_output=True)

        timer = threading.Timer(timeout, kill)
        timer.start()
        out = []
        try:
            for line in p.stdout:
                out.append(line)
                if echo:
                    print(line, end="")
            rc = p.wait()
        finally:
            timer.cancel()
        if expired:
            out.append("\n%d초 시간 초과로 강제 종료" % timeout)
            rc = -1
        return rc, "".join(out)

    # 기존 테이블에 없는 추가 열만 ALTER (wrangler 호출마다 수 초씩 걸려 먼저 1회 조회)
    rc, out = wrangler("--command=SELECT name FROM pragma_table_info('stocks')", 300, False)
    missing = [c for c in ADDED_COLS if '"%s"' % c not in out] if rc == 0 else ADDED_COLS
    print("추가 열 확인: %s" % (", ".join(missing) or "모두 있음"))
    for c in missing:
        rc, out = wrangler("--command=ALTER TABLE stocks ADD COLUMN %s %s"
                           % (c, COL_TYPES.get(c, "REAL")), 300, False)
        # --yes 로 자동 승인된 npx 설치 안내(새 wrangler 버전 등)는 로그에 남김
        for line in out.splitlines():
            if line.lower().startswith("npm warn"):
                print(line)
        if rc and "duplicate column" not in out:
            print("ALTER TABLE %s 실패 (exit %d):\n%s" % (c, rc, out[-2000:]), file=sys.stderr)
            return rc or 1
    arg = "--file=%s" % sql_path
    print("적재:", " ".join(base[1:] + [arg]))
    rc, _ = wrangler(arg, 1800, True)
    if rc:
        print("적재 실패 (exit %d)" % rc, file=sys.stderr)
    return rc


class _Tee:
    def __init__(self, *streams):
        self.streams = streams

    def write(self, s):
        for st in self.streams:
            st.write(s)
            st.flush()

    def flush(self):
        for st in self.streams:
            st.flush()


def _mmss(sec):
    sec = int(sec)
    return "%02d:%02d" % (sec // 60, sec % 60)


if __name__ == "__main__":
    main()
