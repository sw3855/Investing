/**
 * investing-proxy-worker.js
 *
 * TradingView 내부 API 호출을 브라우저(CheckTradingViewForecast.html)에서
 * 사용할 수 있도록 CORS 헤더를 붙여 중계하는 Cloudflare Worker.
 *
 * 브라우저는 보안(CORS) 정책상 symbol-search.tradingview.com /
 * scanner.tradingview.com / api.stlouisfed.org(FRED) /
 * api.db.nomics.world(DBnomics) / ac.stock.naver.com(네이버 증권) 를 직접 호출하지
 * 못하므로 이 Worker 가 프록시 역할을 한다. (KOSIS HTML 의 CORS 프록시와 동일 개념)
 *
 * ── 배포 방법 ──────────────────────────────────────────────
 *  1) https://dash.cloudflare.com  →  Workers & Pages  →  Create Worker
 *  2) 생성된 편집기에 이 파일 내용을 붙여넣고 Deploy
 *  3) 발급된 주소(예: https://tv-proxy.<계정>.workers.dev)를 확인
 *  4) HTML 툴의 "CORS 프록시" 칸에 아래 형식으로 입력
 *        https://tv-proxy.<계정>.workers.dev/?url=
 *
 *  (또는 wrangler 사용:  wrangler deploy investing-proxy-worker.js)
 *
 * 사용 형식:
 *   GET  https://<worker>/?url=<encodeURIComponent(대상 TradingView URL)>
 *
 * ── FRED API 키 설정 (환경변수 FRED_API_KEY) ───────────────
 *  FRED(api.stlouisfed.org) 요청은 API 키가 필요하다. 키를 클라이언트(HTML)에
 *  노출하지 않도록 Worker 환경변수로 등록하면, 프록시가 요청에 자동으로 주입한다.
 *  1) https://fred.stlouisfed.org 에서 무료 API 키 발급
 *  2) 이 Worker → Settings → Variables and Secrets →
 *       Variable name: FRED_API_KEY, Value: <발급받은 키> (Secret 권장) → Deploy
 *     (wrangler:  wrangler secret put FRED_API_KEY )
 *  설정하면 클라이언트가 api_key 없이 보낸 FRED 요청에 워커가 키를 채워 넣는다.
 *
 * ── 즐겨찾기(Favorites) 저장을 위한 KV 설정 ────────────────
 *  즐겨찾기는 Cloudflare KV 에 사용자별 JSON 으로 저장한다.
 *  1) 대시보드: Workers & Pages → KV → Create namespace
 *       (이름 예: investing_favorites)
 *  2) 이 Worker → Settings → Variables → KV Namespace Bindings
 *       Variable name(바인딩 이름): FAVORITES
 *       KV namespace: 위에서 만든 investing_favorites 선택
 *  (wrangler 사용 시 wrangler.toml 예)
 *       [[kv_namespaces]]
 *       binding = "FAVORITES"
 *       id = "<네임스페이스 ID>"
 *
 *  즐겨찾기 API (계정 ID + 공유 키 인증):
 *    계정 ID 는 쿼리(?account=), 공유 키는 요청 헤더 X-Fav-Key 로 전달한다.
 *    X-Fav-Key 에는 공유 키 대신 GET/등록/키변경 응답의 token(세션 토큰)을 넣어도 된다.
 *    토큰 서명 비밀값: 환경변수 SESSION_SECRET (없으면 FAV_SALT 사용).
 *    같은 계정 ID + 키를 입력하면 어느 기기에서든 같은 목록을 공유한다.
 *    GET    https://<worker>/favorites?account=<id>            → {favorites:[...], folders:[...], gurus:[...], exists}
 *    POST   https://<worker>/favorites?account=<id>&register=1  → 계정 등록(중복 시 409)
 *    POST   https://<worker>/favorites?account=<id>&pw_op=reset  → 관리자에게 비밀번호 리셋 요청 등록(미등록 404, 관리자 계정 403)
 *    POST   https://<worker>/favorites?account=<id>&pw_op=change → 본문 {newKey} 로그인 상태에서 공유 키 변경
 *    POST   https://<worker>/favorites?account=<id>&folder_op=create → 본문 {folder} 빈 폴더 생성
 *    POST   https://<worker>/favorites?account=<id>&folder_op=rename → 본문 {folder,newFolder} 폴더 이름 변경
 *    POST   https://<worker>/favorites?account=<id>&folder_op=reorder → 본문 {order:[folder,...]} 폴더 순서 변경
 *    POST   https://<worker>/favorites?account=<id>&reorder=1 → 본문 {folder,order:[symbol,...]} 폴더 내 순서 변경
 *    POST   https://<worker>/favorites?account=<id>            → 본문 {symbol,name,folder} 추가/이동
 *    POST   https://<worker>/favorites?account=<id>&guru_op=add → 본문 {cik,ko,name,firm} 13F 대가 즐겨찾기 등록
 *    POST   https://<worker>/favorites?account=<id>&pref_op=set → 본문 {earncal_folder} 사용자 설정 저장
 *    POST   https://<worker>/favorites?account=<id>&trend_op=set → 본문 {trends:{key:[[ts1,p1,ts2,p2],...]}} 차트 추세선 저장(빈 배열=삭제)
 *    POST   https://<worker>/favorites?account=<id>&d1f_op=set|del → 본문 {name, flt, sort} 종목 DB 필터 저장/삭제
 *    POST   https://<worker>/favorites?account=<id>&fgm_op=set → 본문 {date:"YYYY-MM-DD", memo, score} 공포·탐욕 차트 마킹(빈 memo=삭제)
 *    DELETE https://<worker>/favorites?account=<id>&guru=<cik>  → 13F 대가 즐겨찾기 삭제
 *    DELETE https://<worker>/favorites?account=<id>&symbol=..  → 해당 심볼 삭제
 *    DELETE https://<worker>/favorites?account=<id>&folder=..  → 폴더와 그 안의 종목 삭제
 *    DELETE https://<worker>/favorites?account=<id>            → (symbol 없이) 계정 전체 삭제
 *           (30일간 deleted:<id> 로 백업, 같은 ID·공유 키로 register=1 하면 복원)
 *
 * ── Gemini AI 기업 평가 (POST /gemini) ─────────────────────
 *  평가 프롬프트(Evaluation_Prompt.md 내용)를 시스템 지시로 사용해 제미나이가
 *  Google 검색 그라운딩으로 최신 실적·공시를 수집하여 기업을 채점한다.
 *  API 키는 요청 헤더 X-Gemini-Key 로 전달하거나 Worker 환경변수 GEMINI_API_KEY 로 설정한다.
 *    POST https://<worker>/gemini   본문 {company:"삼성전자"}
 *      → { text:"<마크다운 분석>", sources:[{title,uri}, ...] }
 *
 *  ● 평가 프롬프트는 워커 코드에 넣지 않고 KV 에 파일로 바인딩한다.
 *    1) 대시보드: Workers & Pages → KV → Create namespace
 *         (이름 예: investing_prompts)
 *    2) 이 Worker → Settings → Variables → KV Namespace Bindings
 *         Variable name(바인딩 이름): PROMPTS
 *         KV namespace: 위에서 만든 investing_prompts 선택
 *    3) Evaluation_Prompt.md 내용을 'evaluation' 키 값으로 업로드한다.
 *         (wrangler:  wrangler kv:key put --binding=PROMPTS "evaluation" \
 *                       --path=Evaluation_Prompt.md )
 *         (또는 대시보드 KV 화면에서 Key=evaluation, Value=파일내용 붙여넣기)
 *    (wrangler.toml 예)
 *         [[kv_namespaces]]
 *         binding = "PROMPTS"
 *         id = "<네임스페이스 ID>"
 *
 *  ● AI 평가 접근 제어 (로그인 + 관리자 허가)
 *    - /gemini 는 즐겨찾기 계정으로 로그인해야 하며(계정 ID ?account=, 공유 키 X-Fav-Key),
 *      관리자 계정 또는 관리자가 허가한 계정만 사용할 수 있다.
 *    - 관리자 계정 ID 는 FAVORITES KV 의 'ai_admin' 키에 저장된다(최초 1회 '이성원'으로 시드).
 *      관리자를 바꾸려면 KV 의 'ai_admin' 값을 수정한다.
 *    - 허용 계정 목록은 FAVORITES KV 의 'ai_access' 키(JSON 배열)에 저장된다.
 *    - 관리자 전용 관리 API:
 *        GET    /ai-access?account=<admin>            → { admin, allowed:[...], accounts:[...], resetRequests:[{account,at}], aiRequests:[{account,at}] }
 *        POST   /ai-access?account=<admin>  본문 {target} → 계정 접근 허가(해당 계정의 AI 사용 요청도 제거)
 *        POST   /ai-access?account=<admin>&op=reset_pw 본문 {target} → 해당 계정 공유 키를 무작위 6자리 숫자로 리셋 → {tempKey}
 *        DELETE /ai-access?account=<admin>&target=..   → 계정 접근 취소
 *        DELETE /ai-access?account=<admin>&reset_req=.. → 비밀번호 리셋 요청 거절
 *        DELETE /ai-access?account=<admin>&ai_req=..    → AI 사용 요청 거절
 *    - 일반 계정용:
 *        POST   /ai-access?account=<user>&op=request   → AI 사용 요청 등록(관리자 승인 대기)
 *
 * ── 거시경제 자료실 (/macro-doc) ────────────────────────────
 *  관리자(ai_admin) 계정만 HTML 리포트를 등록/삭제할 수 있고, 열람은 누구나 가능하다.
 *  자료는 FAVORITES KV 에 저장한다(macrodoc_index, macrodoc:<id>).
 *    GET    /macro-doc                         → { docs:[{id,title,updatedAt}, ...] }
 *    GET    /macro-doc?id=<id>                 → { id, title, html, updatedAt }
 *    POST   /macro-doc?account=<admin>  본문 {title,html} → 등록/갱신(같은 제목=갱신)
 *    DELETE /macro-doc?account=<admin>&id=<id> → 자료 삭제
 *
 *  시세 일괄 조회(헤더 지수·즐겨찾기 가격):
 *    GET    /quotes?symbols=NASDAQ:AAPL,KRX:005930  → { quotes:{SYMBOL:{close,change,change_abs,premarket_*,postmarket_* (close,change,open,high,low),market_cap_basic,fundamental_currency_code,earnings_release_*}}, at }
 *    (최대 300개, 대문자로 정규화. 없는 심볼은 결과에서 빠짐)
 *
 *  클리블랜드 연준 인플레이션 나우캐스트(헤더 지표, 전년비 %):
 *    GET    /nowcast                           → { series:{PCE:{month,date,close,change}, CPI:{...}}, at }
 *
 *  FOMC 일정(연준)·미국 증시 휴장일과 조기 폐장일(NYSE). 7일마다 공식 페이지를 다시 확인해 FAVORITES KV 'market_calendar' 에 연도별로 쌓는다:
 *    GET    /market-calendar                   → { fomc:{'2027':['2027-01-27',...]}, nyse:{'2027':{"Good Friday":'2027-03-26',...}}, early:{'2027':['2027-11-26']}, at:{fomc,nyse,early} }
 *    (nyse 값 null = 그 해 휴장 없음)
 *
 *  FINRA 장외 공매도 비율(%, DIX·DPI 용). 날짜 최대 10개, symbol 을 빼면 지수 5종(SPX·NDX·DJI·RUT·SOX):
 *    GET    /shortvol?days=20261221,20261222&symbol=AAPL → { days:{'20261221':{AAPL:45.1}, '20261225':null}, error? }
 *    (null = 미게시·휴장, 조회에 실패한 날짜는 days 에서 빠지고 error 에 사유)
 *
 *  미국 시가총액 순위:
 *    GET    /mcap-top?n=20                     → { data:[{s, d:[...]}], columns:[...] }
 *    GET    /mcap-history?weeks=520            → { weeks:[{d:'YYYY-MM-DD', r:[[symbol, mcap], ...]}] }
 *  주간 스냅샷(TOP 50)은 FAVORITES KV 의 'mcaphist:<연도>' 키에 주(금요일 날짜) 단위로 쌓인다.
 *    - Cron Trigger '0 22 * * 5'(금요일 장마감 후)를 등록하면 매주 확정 스냅샷을 기록한다.
 *    - /mcap-top 조회 시 이번 주 스냅샷이 없거나 미확정이면 보충 기록한다.
 *
 * ── 종목 데이터 (D1) ──────────────────────────────────────
 *  1) Workers & Pages → D1 → Create database (예: investing_stocks)
 *  2) npx wrangler d1 execute investing_stocks --remote --file=d1/stocks_sample.sql
 *  3) 이 Worker → Settings → Bindings → D1 database, Variable name: STOCKS_DB
 *    GET /stocks                → {symbols:[{symbol,name}]}
 *    GET /stocks?symbol=GOOGL   → {stock:{...}, op_income:[{fiscal_year,operating_income}]}
 */
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Fav-Key, X-Gemini-Key",
  "Access-Control-Max-Age": "86400",
};

// 모델 목록 조회 없이 Gemini 4 Hydrogen 모델을 고정 사용한다.
const GEMINI_FIXED_MODEL = "gemini-4-hydrogen";

// Google Gemini 호출은 회사망/엣지 경로에 따라 "User location is not supported"
// 오류가 날 수 있다. GEMINI_RELAY_URL(예: Vercel 미국 고정 함수)이 설정돼 있으면
// 그 릴레이를 통해 호출해 항상 지원 지역에서 나가도록 한다. 없으면 직접 호출.
const GEMINI_DIRECT_BASE = "https://generativelanguage.googleapis.com/v1beta/";

async function geminiFetch(env, endpoint, method, payload, apiKey) {
  const relayUrl = env && env.GEMINI_RELAY_URL;
  if (relayUrl) {
    // 릴레이 경유: API 키는 릴레이(Vercel) 쪽에 있으므로 워커는 보내지 않는다.
    return fetch(relayUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-relay-secret": (env && env.GEMINI_RELAY_SECRET) || "",
      },
      body: JSON.stringify({ endpoint, method, payload: payload || null }),
    });
  }
  // 직접 호출(하위 호환)
  const sep = endpoint.includes("?") ? "&" : "?";
  const url =
    GEMINI_DIRECT_BASE + endpoint + sep + "key=" + encodeURIComponent(apiKey || "");
  const init = { method };
  if (method === "POST") {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(payload || {});
  }
  return fetch(url, init);
}

// "models/gemini-2.5-flash" → 205, "gemini-4-hydrogen" → 400 처럼 버전 비교용 점수를 만든다.
function _modelVersionScore(name) {
  const m = String(name || "").match(/gemini-(\d+)(?:\.(\d+))?/);
  if (!m) return -1;
  return parseInt(m[1], 10) * 100 + parseInt(m[2] || "0", 10);
}

// 모델 목록 조회를 생략하고 고정 모델을 반환한다.
async function resolveLatestModel(env, apiKey) {
  return GEMINI_FIXED_MODEL;
}

// 평가 프롬프트(Evaluation_Prompt.md)는 워커 코드에 넣지 않고 PROMPTS(KV)에
// 파일로 바인딩한다. 아래 키 값으로 저장된 텍스트를 런타임에 읽어 사용한다.
const EVALUATION_PROMPT_KEY = "evaluation";
// 프롬프트가 아직 KV 에 없을 때 안내할 오류 문구
const PROMPT_MISSING_MSG =
  "평가 프롬프트가 설정되지 않았습니다. Worker 의 PROMPTS(KV) 바인딩에 " +
  "'evaluation' 키로 Evaluation_Prompt.md 내용을 업로드하세요.";
// 같은 아이솔레이트 내 반복 KV 읽기를 줄이기 위한 메모리 캐시
let _promptCache = null;

// PROMPTS(KV)에서 평가 프롬프트 텍스트를 읽어온다. 없으면 null.
async function getEvaluationPrompt(env) {
  if (_promptCache) return _promptCache;
  if (!env || !env.PROMPTS) return null;
  let text = null;
  try {
    text = await env.PROMPTS.get(EVALUATION_PROMPT_KEY);
  } catch {
    text = null;
  }
  if (text && text.trim()) {
    _promptCache = text;
    return text;
  }
  return null;
}

function buildGeminiBody(evaluationPrompt, company, model) {
  const versionScore = _modelVersionScore("gemini-" + model.replace(/^gemini-/, ""));
  const searchTool =
    versionScore >= 200 || versionScore < 0
      ? { google_search: {} }
      : { google_search_retrieval: {} };
  const generationConfig = { temperature: 0.4 };
  if (versionScore >= 300) {
    generationConfig.thinkingConfig = { thinkingLevel: "low" };
  } else if (versionScore >= 205) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }
  return {
    body: {
      systemInstruction: { parts: [{ text: evaluationPrompt }] },
      contents: [{
        role: "user",
        parts: [{ text: "다음 종목을 평가 기준에 따라 분석해줘: " + company }],
      }],
      tools: [searchTool],
      generationConfig,
    },
    searchTool,
    generationConfig,
  };
}

// 즐겨찾기 저장 한도(계정별) 및 문자열 길이 제한 (악용 방지)
const FAV_MAX_ITEMS = 300;
const FAV_MAX_LEN = 200;
// 계정별 폴더 개수 상한
const FAV_MAX_FOLDERS = 100;
// 공유 키 해시에 사용하는 고정 솔트 (레인보우 테이블 완화용)
const FAV_SALT = "investing-fav-v1";
// 세션 토큰: "~tok.<만료ms>.<HMAC>". 서명에 keyHash 를 포함해 키 변경/리셋 시 자동 무효화된다.
const SESSION_TOKEN_PREFIX = "~tok.";
const SESSION_TTL_MS = 24 * 3600 * 1000;
// 계정 삭제 시 레코드를 deleted:<account> 로 보관하는 기간 (같은 키로 재등록하면 복원)
const FAV_DELETED_PREFIX = "deleted:";
const FAV_DELETED_TTL_DAYS = 30;
const FAV_DELETED_TTL_SEC = FAV_DELETED_TTL_DAYS * 86400;

// AI 평가 접근 제어: 관리자 계정·허용 계정 목록을 FAVORITES KV 에 저장한다.
//  - ai_admin : 관리자 계정 ID (없으면 아래 기본값으로 최초 1회 시드)
//  - ai_access: 허용 계정 ID 목록(JSON 배열)
const AI_ADMIN_KEY = "ai_admin";
const AI_ADMIN_DEFAULT = "이성원";
const AI_ACCESS_KEY = "ai_access";
// 비밀번호 리셋 요청 목록(JSON 배열 [{account, at}]). 관리자가 승인해야 리셋된다.
const PW_RESET_REQ_KEY = "pw_reset_requests";
const PW_RESET_REQ_MAX = 200;
// AI 사용 요청 목록(JSON 배열 [{account, at}]). 관리자가 허가하면 제거된다.
const AI_REQ_KEY = "ai_access_requests";
const AI_REQ_MAX = 200;
const PW_FAIL_MAX = 10;
// 거시경제 자료실: 관리자가 등록한 HTML 리포트를 FAVORITES KV 에 저장한다.
//  - macrodoc_index : 자료 목록(JSON 배열 [{id,title,updatedAt}])
//  - macrodoc:<id>  : 개별 자료({id,title,html,updatedAt})
const MACRO_DOC_INDEX_KEY = "macrodoc_index";
const MACRO_DOC_PREFIX = "macrodoc:";
const MACRO_DOC_MAX_LEN = 3 * 1024 * 1024; // 자료 1건 최대 3MB
const MACRO_DOC_MAX_ITEMS = 100;
// 같은 아이솔레이트 내 반복 KV 읽기를 줄이기 위한 관리자 계정 캐시
let _adminCache = null;

// 프록시를 허용할 대상 호스트 (오픈 프록시 악용 방지)
const ALLOWED_HOSTS = [
  "symbol-search.tradingview.com",
  "scanner.tradingview.com",
  "api.stlouisfed.org",
  // DBnomics: ISM PMI 등 거시경제 지표 시계열 (API 키 불필요, 무료)
  "api.db.nomics.world",
  // SEC EDGAR: 13F 대가 포트폴리오(제출 목록/보유내역 XML)
  "data.sec.gov",
  "www.sec.gov",
  // CNN Business: 공포·탐욕 지수(Fear & Greed Index) 데이터
  "production.dataviz.cnn.io",
  // multpl.com: S&P 500 PER·Shiller PE·배당수익률·국채금리·인플레이션 등 시장/거시 지표
  "www.multpl.com",
  // 네이버 증권 자동완성: 한글 회사명 -> KRX 종목코드(예: 삼성전자 -> 005930)
  "ac.stock.naver.com",
  // 네이버 증권 실시간 시세: TradingView 비로그인 시세가 KRX 20분·미국 15분 지연이라 현재가에 사용
  "polling.finance.naver.com",
  // Yahoo Finance: 지수 일봉 OHLC 시계열(캔들 차트용, v8 chart API)
  "query1.finance.yahoo.com",
  "query2.finance.yahoo.com",
  // Nasdaq: 실적 발표 예정일(잠정실적만 있는 종목 보완용)
  "api.nasdaq.com",
  // FINRA Reg SHO 일별 공매도 거래량(DIX 계산용, CNMSshvolYYYYMMDD.txt)
  "cdn.finra.org",
];

function isAllowed(hostname) {
  return ALLOWED_HOSTS.includes(hostname) || hostname.endsWith(".tradingview.com");
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      fetchMcapScan(MCAP_MAX_N).then((data) => recordMcapSnapshot(env, data, true))
    );
  },

  async fetch(request, env, ctx) {
    // CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const reqUrl = new URL(request.url);

    // ── 즐겨찾기 API (Cloudflare KV 저장) ──
    if (reqUrl.pathname === "/favorites") {
      return handleFavorites(request, env, reqUrl).catch(storageError);
    }

    // ── AI 평가 접근 권한 관리 (관리자 전용) ──
    if (reqUrl.pathname === "/ai-access") {
      return handleAiAccess(request, env, reqUrl).catch(storageError);
    }

    // ── 거시경제 자료실 (읽기는 누구나, 등록/삭제는 관리자 전용) ──
    if (reqUrl.pathname === "/macro-doc") {
      return handleMacroDoc(request, env, reqUrl).catch(storageError);
    }

    // ── Gemini AI 기업 평가 ──
    if (reqUrl.pathname === "/gemini") {
      return handleGemini(request, env, reqUrl).catch(storageError);
    }

    // ── 시세 일괄 조회 (TradingView 스캐너 global/scan) ──
    if (reqUrl.pathname === "/quotes") {
      return handleQuotes(request, ctx, reqUrl);
    }

    // ── PCE·CPI 나우캐스트 (클리블랜드 연준) ──
    if (reqUrl.pathname === "/nowcast") {
      return handleNowcast(request, ctx);
    }

    // ── FOMC 일정·미국 증시 휴장일 (연준·NYSE 공식 페이지) ──
    if (reqUrl.pathname === "/market-calendar") {
      return handleMarketCalendar(request, env, ctx);
    }

    // ── 미국 시가총액 상위 종목 (TradingView 스캐너, 고정 쿼리) ──
    if (reqUrl.pathname === "/mcap-top") {
      return handleMcapTop(request, env, ctx, reqUrl);
    }
    if (reqUrl.pathname === "/mcap-history") {
      return handleMcapHistory(request, env, reqUrl);
    }

    // ── 지수 구성종목 + 종가 (DIX 계산용: S&P 500 / 나스닥 100) ──
    if (reqUrl.pathname === "/index-members") {
      return handleIndexMembers(request, ctx);
    }

    // ── FINRA 장외 공매도 비율 (DIX·DPI) ──
    if (reqUrl.pathname === "/shortvol") {
      return handleShortVol(request, ctx, reqUrl);
    }

    // ── 종목 데이터 (D1 바인딩 STOCKS_DB) ──
    if (reqUrl.pathname === "/stocks") {
      return handleStocks(request, env, reqUrl);
    }

    if (request.method !== "GET") {
      return new Response("Only GET is allowed", {
        status: 405,
        headers: CORS_HEADERS,
      });
    }

    const target = reqUrl.searchParams.get("url");
    if (!target) {
      return new Response("Missing 'url' query parameter", {
        status: 400,
        headers: CORS_HEADERS,
      });
    }

    let targetUrl;
    try {
      targetUrl = new URL(target);
    } catch {
      return new Response("Invalid target URL", {
        status: 400,
        headers: CORS_HEADERS,
      });
    }

    if (targetUrl.protocol !== "https:" || !isAllowed(targetUrl.hostname)) {
      return new Response("Target host is not allowed", {
        status: 403,
        headers: CORS_HEADERS,
      });
    }

    // FRED(api.stlouisfed.org) 요청은 API 키를 클라이언트에 노출하지 않도록
    // Worker 환경변수(FRED_API_KEY)로 서버에서 주입한다. 클라이언트는 키를
    // 비워 보내거나 생략하며, 여기서 실제 키로 채운다.
    if (targetUrl.hostname === "api.stlouisfed.org") {
      const envKey = env && env.FRED_API_KEY;
      if (envKey) {
        targetUrl.searchParams.set("api_key", envKey);
      }
    }

    const upstreamHeaders = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
      Accept: "application/json",
    };
    // TradingView 는 Origin/Referer 를 확인하므로 해당 호스트에만 붙인다.
    // (FRED 등 다른 API 에는 불필요하고 오히려 방해가 될 수 있음)
    if (targetUrl.hostname.endsWith(".tradingview.com")) {
      upstreamHeaders["Origin"] = "https://www.tradingview.com";
      upstreamHeaders["Referer"] = "https://www.tradingview.com/";
    }
    // SEC EDGAR 는 연락처가 포함된 명시적 User-Agent 를 요구한다(미준수 시 403).
    // SEC 권장 형식: "Company/App Name email@domain".
    if (targetUrl.hostname.endsWith(".sec.gov")) {
      upstreamHeaders["User-Agent"] =
        "InvestingDataTool admin@investing-data-tool.example";
      upstreamHeaders["Accept-Encoding"] = "gzip, deflate";
    }
    // CNN 공포·탐욕 지수 API 는 정상 브라우저처럼 보이는 요청만 허용한다.
    // (User-Agent 만 브라우저면 되고, Origin 을 붙이면 오히려 차단될 수 있다)
    if (targetUrl.hostname === "production.dataviz.cnn.io") {
      upstreamHeaders["Accept"] = "application/json, text/plain, */*";
      upstreamHeaders["Accept-Language"] = "en-US,en;q=0.9";
    }
    if (targetUrl.hostname === "cdn.finra.org") {
      upstreamHeaders["Accept"] = "text/plain, */*";
    }
    if (targetUrl.hostname === "api.nasdaq.com") {
      upstreamHeaders["Accept"] = "application/json, text/plain, */*";
      upstreamHeaders["Accept-Language"] = "en-US,en;q=0.9";
      upstreamHeaders["Origin"] = "https://www.nasdaq.com";
      upstreamHeaders["Referer"] = "https://www.nasdaq.com/";
    }

    let upstream;
    try {
      upstream = await fetch(targetUrl.toString(), {
        method: "GET",
        headers: upstreamHeaders,
        // Yahoo 차트 응답은 짧게 캐시해 반복 조회로 인한 429를 줄인다.
        ...(targetUrl.hostname.endsWith(".yahoo.com")
          ? { cf: { cacheTtl: 60, cacheEverything: true } }
          : {}),
        // FINRA 일별 파일은 게시 후 바뀌지 않는다. 미게시(403/404)는 짧게만 캐시한다.
        ...(targetUrl.hostname === "cdn.finra.org"
          ? { cf: { cacheEverything: true,
                    cacheTtlByStatus: { "200-299": 86400, "403": 600, "404": 600 } } }
          : {}),
      });
    } catch (err) {
      return new Response("Upstream fetch failed: " + err, {
        status: 502,
        headers: CORS_HEADERS,
      });
    }

    const body = await upstream.arrayBuffer();
    const headers = new Headers(CORS_HEADERS);
    headers.set(
      "Content-Type",
      upstream.headers.get("Content-Type") || "application/json; charset=utf-8"
    );
    // 종목을 조회할 때마다 같은 일별 파일을 다시 받지 않도록 브라우저에도 캐시한다.
    if (targetUrl.hostname === "cdn.finra.org" && upstream.status === 200) {
      headers.set("Cache-Control", "public, max-age=86400");
    }
    return new Response(body, { status: upstream.status, headers });
  },
};

// ===================== 즐겨찾기(Favorites) =====================

function jsonResponse(obj, status = 200) {
  const headers = new Headers(CORS_HEADERS);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(obj), { status, headers });
}

function storageError(err) {
  console.error("storage: " + err);
  return jsonResponse({ error: "저장소 오류로 처리하지 못했습니다. 잠시 후 다시 시도하세요." }, 503);
}

// 읽기 실패를 빈 목록으로 바꾸면 이후 저장이 기존 데이터를 지우므로 예외를 그대로 올린다.
async function loadKvArray(env, key) {
  const arr = JSON.parse((await env.FAVORITES.get(key)) || "[]");
  return Array.isArray(arr) ? arr : [];
}

// ===================== 종목 데이터 (D1) =====================

// GET /stocks → {symbols:[...]}, GET /stocks?symbol=GOOGL → {stock, op_income:[...]}
// 주 1회 갱신 데이터라 캐시. 키에 데이터 버전(최신 updated_at·행 수)을 넣어 적재 직후엔 자동 무효화
const STOCKS_ALL_TTL = 6 * 3600; // 초
let stocksAllMem = null; // { ver, at, body }

async function stocksAll(db, request) {
  const v = await db
    .prepare("SELECT MAX(updated_at) AS u, COUNT(*) AS n FROM stocks")
    .first();
  const ver = (v && v.u ? v.u : "") + "_" + (v ? v.n : 0);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    // no-cache: 브라우저가 저장하되 매번 ETag 로 재확인한다.
    "Cache-Control": "no-cache",
    ETag: 'W/"v3-' + encodeURIComponent(ver) + '"',
    ...CORS_HEADERS,
  };
  if ((request.headers.get("If-None-Match") || "").includes(headers.ETag)) {
    return new Response(null, { status: 304, headers });
  }
  const fresh = (body) => new Response(body, { headers });

  if (stocksAllMem && stocksAllMem.ver === ver && Date.now() - stocksAllMem.at < STOCKS_ALL_TTL * 1000) {
    return fresh(stocksAllMem.body);
  }
  const cache = caches.default;
  const cacheKey = new Request("https://cache.local/stocks-all-v3?v=" + encodeURIComponent(ver));
  const hit = await cache.match(cacheKey);
  let body;
  if (hit) {
    body = await hit.text();
  } else {
    // op_last·op_yoy는 수집 스크립트가 미리 계산해 저장, 히스토리는 상세 조회(?symbol=)에서 받음
    const { results } = await db
      .prepare("SELECT * FROM stocks ORDER BY market_cap DESC")
      .all();
    body = JSON.stringify({ rows: results });
    await cache.put(
      cacheKey,
      new Response(body, { headers: { "Cache-Control": "public, max-age=" + STOCKS_ALL_TTL } })
    );
  }
  stocksAllMem = { ver, at: Date.now(), body };
  return fresh(body);
}

// GET /stocks?all=1 → {rows:[...전 종목 + op_last, op_yoy]}
async function handleStocks(request, env, reqUrl) {
  if (request.method !== "GET") {
    return jsonResponse({ error: "method not allowed" }, 405);
  }
  const db = env && env.STOCKS_DB;
  if (!db) {
    return jsonResponse({ error: "D1 바인딩(STOCKS_DB)이 설정되지 않았습니다." }, 500);
  }
  const symbol = (reqUrl.searchParams.get("symbol") || "").trim().toUpperCase();
  try {
    if (reqUrl.searchParams.get("all") === "1") {
      return await stocksAll(db, request);
    }
    if (!symbol) {
      const { results } = await db
        .prepare("SELECT symbol, name FROM stocks ORDER BY symbol")
        .all();
      return jsonResponse({ symbols: results });
    }
    if (!/^[A-Z0-9.\-]{1,12}$/.test(symbol)) {
      return jsonResponse({ error: "invalid symbol" }, 400);
    }
    const [stock, hist] = await db.batch([
      db.prepare("SELECT * FROM stocks WHERE symbol = ?1").bind(symbol),
      db
        .prepare(
          "SELECT fiscal_year, operating_income FROM op_income_history WHERE symbol = ?1 ORDER BY fiscal_year"
        )
        .bind(symbol),
    ]);
    if (!stock.results.length) {
      return jsonResponse({ error: "not found" }, 404);
    }
    return jsonResponse({ stock: stock.results[0], op_income: hist.results });
  } catch (e) {
    return jsonResponse({ error: "D1 조회 실패: " + (e && e.message) }, 500);
  }
}

// ===================== 미국 시가총액 순위 =====================

const MCAP_COLUMNS = [
  "name", "description", "close", "change", "market_cap_basic",
  "currency", "sector", "logoid",
];
const MCAP_MAX_N = 50;
const MCAP_CACHE_TTL = 60; // 초

const MCAP_HIST_PREFIX = "mcaphist:";
const MCAP_HIST_MAX_WEEKS = 520;
const MCAP_HIST_CACHE_TTL = 600; // 초
// 같은 아이솔레이트에서 이미 기록/확인한 주("YYYY-MM-DD:final")
let _mcapSnapChecked = "";

const TV_SCAN_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json",
  Origin: "https://www.tradingview.com",
  Referer: "https://www.tradingview.com/",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
};

// 스캐너 /scan 은 POST 전용이라 범용 프록시 대신 고정 본문만 보내는 엔드포인트로 둔다.
async function fetchMcapScan(n) {
  const body = {
    // is_primary: 동일 기업의 복수 주식(GOOG/GOOGL, BRK.A/B)과 해외기업 ADR 을 제외
    filter: [
      { left: "type", operation: "in_range", right: ["stock", "dr"] },
      { left: "is_primary", operation: "equal", right: true },
      // 장외(OTC) 우선주 예탁증권(MTPDL 등)이 기업 전체 시총으로 잡혀 섞이는 것을 제외
      { left: "typespecs", operation: "has_none_of", right: ["preferred"] },
      { left: "exchange", operation: "not_in_range", right: ["OTC"] },
    ],
    markets: ["america"],
    columns: MCAP_COLUMNS,
    sort: { sortBy: "market_cap_basic", sortOrder: "desc" },
    range: [0, n],
  };
  const upstream = await fetch("https://scanner.tradingview.com/america/scan", {
    method: "POST",
    headers: TV_SCAN_HEADERS,
    body: JSON.stringify(body),
  });
  if (!upstream.ok) throw new Error("upstream HTTP " + upstream.status);
  const data = await upstream.json();
  return Array.isArray(data.data) ? data.data : [];
}

// ===================== 시세 일괄 조회 (/quotes) =====================

const QUOTE_COLUMNS = ["close", "change", "change_abs",
  "premarket_close", "premarket_change", "postmarket_close", "postmarket_change",
  "premarket_open", "premarket_high", "premarket_low",
  "postmarket_open", "postmarket_high", "postmarket_low",
  // 히트맵 시총·실적 달력용(종목별 개별 스캐너 요청을 없애기 위해 함께 조회)
  "market_cap_basic", "fundamental_currency_code",
  "earnings_release_next_date", "earnings_release_date", "earnings_publication_type_fq"];
const QUOTE_MAX_SYMBOLS = 300;
const QUOTE_CACHE_TTL = 20; // 초
const QUOTE_SYMBOL_RE = /^[A-Z0-9_.!&-]{1,32}:[A-Z0-9_.!&\/-]{1,48}$/;

async function handleQuotes(request, ctx, reqUrl) {
  if (request.method !== "GET") {
    return jsonResponse({ error: "method not allowed" }, 405);
  }
  // 스캐너는 소문자 심볼을 찾지 못하므로 대문자로 정규화한다.
  const symbols = [...new Set(
    (reqUrl.searchParams.get("symbols") || "")
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter((s) => QUOTE_SYMBOL_RE.test(s))
  )].slice(0, QUOTE_MAX_SYMBOLS).sort();
  if (!symbols.length) return jsonResponse({ quotes: {}, at: Date.now() });

  const digest = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(symbols.join(",")));
  const hex = [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  const cache = caches.default;
  const cacheKey = new Request("https://cache.local/quotes?h=" + hex);
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let data;
  try {
    const upstream = await fetch("https://scanner.tradingview.com/global/scan", {
      method: "POST",
      headers: TV_SCAN_HEADERS,
      body: JSON.stringify({ symbols: { tickers: symbols }, columns: QUOTE_COLUMNS }),
    });
    if (!upstream.ok) throw new Error("upstream HTTP " + upstream.status);
    data = await upstream.json();
  } catch (err) {
    return jsonResponse({ error: "upstream fetch failed: " + err }, 502);
  }
  const quotes = {};
  for (const it of Array.isArray(data && data.data) ? data.data : []) {
    const d = (it && it.d) || [];
    if (!it.s || typeof d[0] !== "number") continue;
    const q = {};
    QUOTE_COLUMNS.forEach((c, i) => { q[c] = d[i] ?? null; });
    quotes[it.s] = q;
  }
  const resp = jsonResponse({ quotes, at: Date.now() });
  resp.headers.set("Cache-Control", "public, max-age=" + QUOTE_CACHE_TTL);
  if (ctx) ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  return resp;
}

// ===================== 인플레이션 나우캐스트 (/nowcast) =====================

const NOWCAST_URL =
  "https://www.clevelandfed.org/-/media/files/webcharts/inflationnowcasting/nowcast_year.json";
const NOWCAST_SERIES = { PCE: "PCE Inflation", CPI: "CPI Inflation" };
const NOWCAST_CACHE_TTL = 3600; // 초
const NOWCAST_TAIL_BYTES = 200 * 1024;

// 원본(약 8MB)은 월 오름차순이고 Range 를 지원하지 않아, 흘려 읽으며 끝부분(최근 몇 달)만 남긴다.
async function readTail(resp, maxBytes) {
  const reader = resp.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    while (size - chunks[0].length >= maxBytes) size -= chunks.shift().length;
  }
  const buf = new Uint8Array(size);
  let pos = 0;
  for (const c of chunks) {
    buf.set(c, pos);
    pos += c.length;
  }
  return new TextDecoder().decode(buf);
}

// 월별로 추정치가 새로 시작하므로 전일 대비 변동은 같은 달 안에서만 계산한다.
function parseNowcast(text) {
  const out = {};
  for (const block of text.split(/"subcaption":\s*"/).slice(1)) {
    const month = block.slice(0, block.indexOf('"')).replace(/-(\d)$/, "-0$1");
    for (const part of block.split(/"seriesname":\s*"/).slice(1)) {
      const label = part.slice(0, part.indexOf('"'));
      const key = Object.keys(NOWCAST_SERIES).find((k) => NOWCAST_SERIES[k] === label);
      if (!key) continue;
      const pts = [...part.matchAll(
        /"value":\s*"(-?[\d.]+)"[^{}]*"tooltext":\s*"[^"{]*\{br\}(\d\d\/\d\d)\{br\}/g)];
      if (!pts.length) continue;
      const last = pts[pts.length - 1];
      const prev = pts[pts.length - 2];
      out[key] = {
        month,
        date: last[2],
        close: Number(last[1]),
        change: prev ? Number(last[1]) - Number(prev[1]) : null,
      };
    }
  }
  return out;
}

async function handleNowcast(request, ctx) {
  if (request.method !== "GET") {
    return jsonResponse({ error: "method not allowed" }, 405);
  }
  const cache = caches.default;
  const cacheKey = new Request("https://cache.local/nowcast?v=1");
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let series;
  try {
    const upstream = await fetch(NOWCAST_URL, {
      headers: { "User-Agent": TV_SCAN_HEADERS["User-Agent"], Accept: "application/json" },
    });
    if (!upstream.ok) throw new Error("upstream HTTP " + upstream.status);
    series = parseNowcast(await readTail(upstream, NOWCAST_TAIL_BYTES));
    if (!series.PCE || !series.CPI) throw new Error("unexpected data format");
  } catch (err) {
    return jsonResponse({ error: "upstream fetch failed: " + err }, 502);
  }
  const resp = jsonResponse({ series, at: Date.now() });
  resp.headers.set("Cache-Control", "public, max-age=" + NOWCAST_CACHE_TTL);
  if (ctx) ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  return resp;
}

// ===================== FOMC 일정·미국 증시 휴장일 (/market-calendar) =====================

const MARKET_CAL_KEY = "market_calendar";
const MARKET_CAL_REFRESH_MS = 7 * 86400 * 1000;
const MARKET_CAL_CACHE_TTL = 6 * 3600; // 초
const MARKET_CAL_RETRY_TTL = 3600; // 초
const MARKET_CAL_SOURCES = {
  fomc: {
    url: "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm",
    parse: parseFomcCalendar,
  },
  nyse: { url: "https://www.nyse.com/trade/hours-calendars", parse: parseNyseHolidays },
  early: { url: "https://www.nyse.com/trade/hours-calendars", parse: parseNyseEarlyCloses },
};
const CAL_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun",
  "jul", "aug", "sep", "oct", "nov", "dec"];
const CAL_WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

// 없는 날짜면 null
function calDate(year, monthName, day) {
  const m = CAL_MONTHS.indexOf(monthName.trim().slice(0, 3).toLowerCase());
  const d = new Date(Date.UTC(Number(year), m, Number(day)));
  return m >= 0 && d.getUTCMonth() === m ? d : null;
}

const calIso = (d) => d.toISOString().slice(0, 10);

// 정례회의("27-28", "Apr/May 30-1")의 2일차만 모은다. 서면 의결·임시 회의는 형식이 달라 제외된다.
function parseFomcCalendar(html) {
  const out = {};
  const parts = html.split(/(\d{4}) FOMC Meetings/);
  for (let i = 1; i < parts.length; i += 2) {
    const days = [];
    for (const m of parts[i + 1].matchAll(
      /fomc-meeting__month[^>]*>\s*<strong>([^<]+)<[\s\S]*?fomc-meeting__date[^>]*>([^<]+)</g)) {
      const range = m[2].trim().match(/^\d{1,2}-(\d{1,2})\*?$/);
      const d = range && calDate(parts[i], m[1].split("/").pop(), range[1]);
      if (d) days.push(calIso(d));
    }
    if (days.length >= 6) out[parts[i]] = days.sort();
  }
  if (!Object.keys(out).length) throw new Error("unexpected FOMC page format");
  // 다음 해 첫 회의는 목록이 아니라 각주로만 공지된다.
  const note = html.match(/meeting is scheduled for\s+([A-Z][a-z]+)\s+\d{1,2}-(\d{1,2}),\s+(\d{4})/);
  const next = note && !out[note[3]] && calDate(note[3], note[1], note[2]);
  if (next) out[note[3]] = [calIso(next)];
  return out;
}

function parseNyseHolidays(html) {
  const table = (html.match(/<table[\s\S]*?<\/table>/g) || []).find((t) => t.includes("Good Friday"));
  if (!table) throw new Error("unexpected NYSE page format");
  const rows = [...table.matchAll(/<tr[\s\S]*?<\/tr>/g)].map((tr) =>
    [...tr[0].matchAll(/<t[hd](?:\s[^>]*)?>([\s\S]*?)<\/t[hd]>/g)].map((c) =>
      c[1]
        .replace(/<sup[\s\S]*?<\/sup>/g, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/&#x27;|&#39;|&rsquo;|’/g, "'")
        .replace(/&amp;/g, "&")
        .replace(/\s+/g, " ")
        .trim()));
  const out = {};
  (rows[0] || []).forEach((year, col) => {
    if (!/^20\d\d$/.test(year)) return;
    const days = {};
    for (const r of rows.slice(1)) {
      const cell = r[col] || "";
      if (/^[-–—]+$/.test(cell)) {
        days[r[0]] = null;
        continue;
      }
      const m = cell.match(/^([A-Z][a-z]+day), ([A-Z][a-z]+) (\d{1,2})/);
      const d = m && calDate(year, m[2], m[3]);
      // NYSE 표에 오타가 있어(2028년 "Tuesday, July 5") 요일이 맞는 날짜만 쓴다.
      if (d && CAL_WEEKDAYS[d.getUTCDay()] === m[1].toLowerCase()) days[r[0]] = calIso(d);
    }
    if (Object.keys(days).length >= 6) out[year] = days;
  });
  if (!Object.keys(out).length) throw new Error("unexpected NYSE table format");
  return out;
}

// 조기 폐장(현지 13:00)은 표가 아니라 각주 문장에만 있다.
function parseNyseEarlyCloses(html) {
  const found = {};
  const bad = new Set();
  for (const note of html.matchAll(/close early at 1:00 p\.m\.([^<]*)/g)) {
    for (const m of note[1].matchAll(/(?:([A-Z][a-z]+day), )?([A-Z][a-z]+) (\d{1,2}), (20\d\d)/g)) {
      const d = calDate(m[4], m[2], m[3]);
      const wd = d && CAL_WEEKDAYS[d.getUTCDay()];
      if (!d || wd === "saturday" || wd === "sunday" || (m[1] && m[1].toLowerCase() !== wd)) {
        bad.add(m[4]);
      } else {
        (found[m[4]] ||= new Set()).add(calIso(d));
      }
    }
  }
  // 날짜 오타가 있는 해는 통째로 빼서 클라이언트가 규칙 계산을 쓰게 한다.
  const out = {};
  for (const [year, days] of Object.entries(found)) {
    if (!bad.has(year)) out[year] = [...days].sort();
  }
  if (!Object.keys(out).length) throw new Error("unexpected NYSE early close format");
  return out;
}

async function handleMarketCalendar(request, env, ctx) {
  if (request.method !== "GET") {
    return jsonResponse({ error: "method not allowed" }, 405);
  }
  const cache = caches.default;
  const cacheKey = new Request("https://cache.local/market-calendar?v=2");
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const kv = env && env.FAVORITES;
  let saved = null;
  let readFailed = false;
  try {
    saved = kv ? JSON.parse((await kv.get(MARKET_CAL_KEY)) || "null") : null;
  } catch (err) {
    readFailed = true;
    console.warn("market-calendar kv: " + err);
  }
  const cal = { fomc: {}, nyse: {}, early: {}, at: {}, ...saved };
  const now = Date.now();
  let changed = false;
  let failed = readFailed;
  await Promise.all(Object.entries(MARKET_CAL_SOURCES).map(async ([key, src]) => {
    if (now - (cal.at[key] || 0) < MARKET_CAL_REFRESH_MS) return;
    try {
      const upstream = await fetch(src.url, {
        headers: { "User-Agent": TV_SCAN_HEADERS["User-Agent"], Accept: "text/html" },
      });
      if (!upstream.ok) throw new Error("upstream HTTP " + upstream.status);
      // 공식 페이지에서 빠진 지난 연도는 저장된 값을 유지한다.
      Object.assign(cal[key], src.parse(await upstream.text()));
      cal.at[key] = now;
      changed = true;
    } catch (err) {
      failed = true;
      console.warn("market-calendar " + key + ": " + err);
    }
  }));
  if (changed && kv && !readFailed) await kv.put(MARKET_CAL_KEY, JSON.stringify(cal));

  const resp = jsonResponse(cal);
  resp.headers.set("Cache-Control",
    "public, max-age=" + (failed ? MARKET_CAL_RETRY_TTL : MARKET_CAL_CACHE_TTL));
  if (ctx) ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  return resp;
}

// ===================== 지수 구성종목 (/index-members) =====================

// TradingView 스캐너의 지수 구성종목 심볼셋
const INDEX_SYMBOLSETS = {
  SPX: "SYML:SP;SPX",
  NDX: "SYML:NASDAQ;NDX",
  DJI: "SYML:DJ;DJI",
  RUT: "SYML:TVC;RUT",
  SOX: "SYML:NASDAQ;SOX",
};
const INDEX_MEMBERS_TTL = 6 * 3600; // 초

async function handleIndexMembers(request, ctx) {
  if (request.method !== "GET") {
    return jsonResponse({ error: "method not allowed" }, 405);
  }
  const cache = caches.default;
  const cacheKey = new Request("https://cache.local/index-members?v=2");
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const out = {};
  try {
    await Promise.all(Object.entries(INDEX_SYMBOLSETS).map(async ([key, set]) => {
      const upstream = await fetch("https://scanner.tradingview.com/america/scan", {
        method: "POST",
        headers: TV_SCAN_HEADERS,
        body: JSON.stringify({
          symbols: { symbolset: [set] },
          columns: ["name", "close"],
          range: [0, 2500],
        }),
      });
      if (!upstream.ok) throw new Error(key + " upstream HTTP " + upstream.status);
      const data = await upstream.json();
      const members = {};
      for (const it of Array.isArray(data && data.data) ? data.data : []) {
        const d = (it && it.d) || [];
        if (typeof d[0] === "string" && typeof d[1] === "number" && d[1] > 0) {
          members[d[0]] = d[1];
        }
      }
      out[key] = members;
    }));
  } catch (err) {
    return jsonResponse({ error: "upstream fetch failed: " + err }, 502);
  }
  const resp = jsonResponse({ ...out, at: Date.now() });
  resp.headers.set("Cache-Control", "public, max-age=" + INDEX_MEMBERS_TTL);
  if (ctx) ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  return resp;
}

// ===================== FINRA 장외 공매도 비율 (/shortvol) =====================

const SHORTVOL_MAX_DAYS = 10;

// 미게시(휴장/장 마감 전)면 null
async function fetchFinraDay(ymd) {
  const upstream = await fetch(
    "https://cdn.finra.org/equity/regsho/daily/CNMSshvol" + ymd + ".txt",
    {
      headers: { "User-Agent": TV_SCAN_HEADERS["User-Agent"], Accept: "text/plain, */*" },
      cf: {
        cacheEverything: true,
        cacheTtlByStatus: { "200-299": 86400, "403": 600, "404": 600 },
      },
    }
  );
  if (upstream.status === 403 || upstream.status === 404) return null;
  const text = await upstream.text();
  if (!upstream.ok || !text.startsWith("Date|Symbol")) {
    throw new Error("FINRA 응답 오류 (HTTP " + upstream.status + ")");
  }
  return text;
}

const shortPct = (short, total) =>
  total > 0 ? Math.round((short / total) * 100000) / 1000 : null;

// 열 순서: Date|Symbol|ShortVolume|ShortExemptVolume|TotalVolume|Market
function stockShortPct(text, symbol) {
  const p = text.indexOf("|" + symbol + "|");
  if (p < 0) return null;
  const c = text.slice(p + 1, text.indexOf("\n", p)).split("|");
  return shortPct(Number(c[1]), Number(c[3]));
}

// 현재가로 가중한 지수별 비율
function indexShortPcts(text, members) {
  const acc = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("|") + 1;
    const hits = members.get(line.slice(i, line.indexOf("|", i)));
    if (!hits) continue;
    const c = line.split("|");
    for (const [key, price] of hits) {
      const a = (acc[key] ||= [0, 0]);
      a[0] += Number(c[2]) * price;
      a[1] += Number(c[4]) * price;
    }
  }
  const out = {};
  for (const [key, [s, t]] of Object.entries(acc)) if (t > 0) out[key] = shortPct(s, t);
  return out;
}

async function handleShortVol(request, ctx, reqUrl) {
  if (request.method !== "GET") {
    return jsonResponse({ error: "method not allowed" }, 405);
  }
  const days = [...new Set((reqUrl.searchParams.get("days") || "").split(","))]
    .filter((d) => /^20\d{6}$/.test(d))
    .slice(0, SHORTVOL_MAX_DAYS);
  const symbol = reqUrl.searchParams.get("symbol") || "";
  if (!days.length || (symbol && !/^[A-Z][A-Z0-9/]{0,9}$/.test(symbol))) {
    return jsonResponse({ error: "invalid days or symbol" }, 400);
  }

  const members = new Map();
  if (!symbol) {
    const resp = await handleIndexMembers(request, ctx);
    const data = await resp.json();
    if (!resp.ok) return jsonResponse(data, resp.status);
    for (const key of Object.keys(INDEX_SYMBOLSETS)) {
      const list = Object.entries(data[key] || {});
      if (!list.length) return jsonResponse({ error: "지수 구성종목(" + key + ")이 비어 있습니다." }, 502);
      for (const [sym, price] of list) {
        // FINRA 는 클래스주를 BRK/B 로 표기한다(TradingView 는 BRK.B).
        const s = sym.replaceAll(".", "/");
        if (!members.has(s)) members.set(s, []);
        members.get(s).push([key, price]);
      }
    }
  }

  const out = {};
  let error;
  await Promise.all(days.map(async (ymd) => {
    try {
      const text = await fetchFinraDay(ymd);
      if (text === null) out[ymd] = null;
      else out[ymd] = symbol ? { [symbol]: stockShortPct(text, symbol) } : indexShortPcts(text, members);
    } catch (err) {
      error = String((err && err.message) || err);
    }
  }));
  return jsonResponse({ days: out, error }, Object.keys(out).length ? 200 : 502);
}

// 스냅샷이 속한 주의 금요일 날짜와, 금요일 장마감(21:00 UTC) 이후인지(확정) 여부
function mcapWeekInfo(now) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dow = d.getUTCDay();
  d.setUTCDate(d.getUTCDate() + (dow === 6 ? -1 : dow === 0 ? -2 : 5 - dow));
  return {
    fri: d.toISOString().slice(0, 10),
    final: now.getTime() >= d.getTime() + 21 * 3600 * 1000,
  };
}

// force=false 면 이번 주 스냅샷이 없거나, 미확정→확정으로 바뀔 때만 기록한다.
async function recordMcapSnapshot(env, data, force) {
  const kv = env && env.FAVORITES;
  if (!kv || !Array.isArray(data) || !data.length) return false;
  const now = new Date();
  const { fri, final } = mcapWeekInfo(now);
  const today = now.toISOString().slice(0, 10);
  const mark = fri + ":" + final + ":" + today;
  if (!force && _mcapSnapChecked === mark) return false;
  const key = MCAP_HIST_PREFIX + fri.slice(0, 4);
  const bucket = JSON.parse((await kv.get(key)) || "{}") || {};
  const prev = bucket[fri];
  // 미확정 스냅샷은 하루 한 번 갱신해 표시 날짜(기록일)를 최신으로 유지
  const prevDay = prev && prev.t ? new Date(prev.t).toISOString().slice(0, 10) : "";
  if (!force && prev && (prev.f || (!final && prevDay === today))) {
    _mcapSnapChecked = mark;
    return false;
  }
  const iMc = MCAP_COLUMNS.indexOf("market_cap_basic");
  const rows = data
    .map((it) => [it.s, Math.round(Number((it.d || [])[iMc]) || 0)])
    .filter((r) => r[0] && r[1] > 0);
  if (!rows.length) return false;
  bucket[fri] = { t: now.getTime(), f: final, r: rows };
  await kv.put(key, JSON.stringify(bucket));
  _mcapSnapChecked = mark;
  return true;
}

async function handleMcapTop(request, env, ctx, reqUrl) {
  if (request.method !== "GET") {
    return jsonResponse({ error: "method not allowed" }, 405);
  }
  let n = parseInt(reqUrl.searchParams.get("n") || "20", 10);
  if (!Number.isFinite(n)) n = 20;
  n = Math.max(1, Math.min(MCAP_MAX_N, n));

  const cache = caches.default;
  const cacheKey = new Request("https://cache.local/mcap-top?n=" + n);
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let data;
  try {
    data = await fetchMcapScan(MCAP_MAX_N);
  } catch (err) {
    return jsonResponse({ error: "upstream fetch failed: " + err }, 502);
  }
  if (ctx) {
    ctx.waitUntil(recordMcapSnapshot(env, data, false).catch(() => false));
  }
  const resp = jsonResponse({
    columns: MCAP_COLUMNS,
    data: data.slice(0, n),
    at: Date.now(),
  });
  resp.headers.set("Cache-Control", "public, max-age=" + MCAP_CACHE_TTL);
  await cache.put(cacheKey, resp.clone());
  return resp;
}

async function handleMcapHistory(request, env, reqUrl) {
  if (request.method !== "GET") {
    return jsonResponse({ error: "method not allowed" }, 405);
  }
  if (!env || !env.FAVORITES) {
    return jsonResponse({ error: "KV 바인딩(FAVORITES)이 설정되지 않았습니다." }, 500);
  }
  let weeks = parseInt(reqUrl.searchParams.get("weeks") || String(MCAP_HIST_MAX_WEEKS), 10);
  if (!Number.isFinite(weeks)) weeks = MCAP_HIST_MAX_WEEKS;
  weeks = Math.max(1, Math.min(MCAP_HIST_MAX_WEEKS, weeks));

  const cache = caches.default;
  // 응답 형식이 바뀔 때 v 를 올려 배포 전 캐시를 무효화
  const cacheKey = new Request("https://cache.local/mcap-history?v=3&weeks=" + weeks);
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const lastYear = new Date().getUTCFullYear();
  const years = [];
  for (let y = lastYear - Math.ceil(weeks / 52); y <= lastYear; y++) years.push(y);
  const raws = await Promise.all(
    years.map((y) => env.FAVORITES.get(MCAP_HIST_PREFIX + y).catch(() => null))
  );
  const list = [];
  for (const raw of raws) {
    let bucket;
    try {
      bucket = JSON.parse(raw || "{}") || {};
    } catch {
      continue;
    }
    for (const [d, v] of Object.entries(bucket)) {
      if (!v || !Array.isArray(v.r)) continue;
      // 금요일 마감 전 스냅샷은 실제 기록일로 표시
      let shown = d;
      if (!v.f && v.t) {
        const td = new Date(v.t).toISOString().slice(0, 10);
        if (td < d) shown = td;
      }
      // 필터 추가 전 기록된 OTC 우선주(MTPDL 등)는 읽을 때 제외
      const rows = v.r.filter((r) => Array.isArray(r) && !String(r[0]).startsWith("OTC:"));
      list.push({ d: shown, f: !!v.f, r: rows });
    }
  }
  list.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
  const resp = jsonResponse({ weeks: list.slice(-weeks) });
  // 첫 스냅샷 기록 직후 조회가 빈 결과로 캐시되지 않도록 데이터가 있을 때만 캐시
  if (list.length) {
    resp.headers.set("Cache-Control", "public, max-age=" + MCAP_HIST_CACHE_TTL);
    await cache.put(cacheKey, resp.clone());
  }
  return resp;
}

// ===================== AI 평가 접근 제어 =====================

// 관리자 계정 ID 를 FAVORITES KV(ai_admin)에서 읽어온다.
// 키가 없으면 기본값(AI_ADMIN_DEFAULT)으로 최초 1회 시드해 KV 에 등록한다.
async function getAdminAccount(env) {
  if (_adminCache) return _adminCache;
  if (!env || !env.FAVORITES) return AI_ADMIN_DEFAULT;
  const value = await env.FAVORITES.get(AI_ADMIN_KEY);
  if (value && value.trim()) {
    _adminCache = value.trim();
    return _adminCache;
  }
  // 미등록 상태면 기본 관리자 계정을 KV 에 등록(시드)한다.
  try {
    await env.FAVORITES.put(AI_ADMIN_KEY, AI_ADMIN_DEFAULT);
  } catch {
    // 쓰기 실패해도 기본값으로 동작
  }
  _adminCache = AI_ADMIN_DEFAULT;
  return _adminCache;
}

// FAVORITES KV 에 저장된 허용 계정 목록을 읽어온다.
async function loadAiAccess(env) {
  if (!env || !env.FAVORITES) return [];
  return loadKvArray(env, AI_ACCESS_KEY);
}

async function saveAiAccess(env, list) {
  await env.FAVORITES.put(AI_ACCESS_KEY, JSON.stringify(list));
}

async function loadResetRequests(env) {
  const arr = await loadKvArray(env, PW_RESET_REQ_KEY);
  return arr.filter((r) => r && typeof r.account === "string");
}

async function saveResetRequests(env, list) {
  await env.FAVORITES.put(PW_RESET_REQ_KEY, JSON.stringify(list));
}

async function loadAiRequests(env) {
  const arr = await loadKvArray(env, AI_REQ_KEY);
  return arr.filter((r) => r && typeof r.account === "string");
}

async function saveAiRequests(env, list) {
  await env.FAVORITES.put(AI_REQ_KEY, JSON.stringify(list));
}

// 등록된 모든 계정 ID 목록을 반환한다. (KV 의 'fav:<account>' 키를 나열)
// 관리자 화면에서 접근 허가 대상 계정을 검색·선택할 때 사용한다.
async function listAllAccounts(env) {
  if (!env || !env.FAVORITES) return [];
  const out = [];
  let cursor;
  try {
    // KV list 는 한 번에 최대 1000개. 커서로 여러 번 순회한다(안전 상한 20회).
    for (let i = 0; i < 20; i++) {
      const res = await env.FAVORITES.list({ prefix: "fav:", cursor });
      for (const k of res.keys || []) {
        const name = (k.name || "").slice(4); // "fav:" 접두어 제거
        if (name) out.push(name);
      }
      if (res.list_complete) break;
      cursor = res.cursor;
      if (!cursor) break;
    }
  } catch {
    // 조회 실패 시 빈 목록
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

// 계정 자격 증명(계정 ID + 공유 키)을 즐겨찾기 레코드로 검증.
// 성공 시 record, 실패 시 null. (즐겨찾기 로그인과 동일한 자격 사용)
async function verifyCredentials(env, account, authKey) {
  if (!env || !env.FAVORITES) return null;
  if (!isValidAccount(account)) return null;
  if (typeof authKey !== "string" || authKey.length < 4) return null;
  let record = null;
  try {
    const raw = await env.FAVORITES.get("fav:" + account);
    if (raw) record = JSON.parse(raw);
  } catch {
    record = null;
  }
  if (!(await credentialMatches(env, account, record, authKey))) return null;
  return record;
}

async function hmacHex(secret, msg) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function sessionSecret(env) {
  return (env && env.SESSION_SECRET) || FAV_SALT;
}

async function makeSessionToken(env, account, keyHash) {
  const exp = Date.now() + SESSION_TTL_MS;
  const sig = await hmacHex(sessionSecret(env), `${account}:${exp}:${keyHash}`);
  return `${SESSION_TOKEN_PREFIX}${exp}.${sig}`;
}

async function verifySessionToken(env, account, keyHash, token) {
  if (typeof token !== "string" || !token.startsWith(SESSION_TOKEN_PREFIX)) return false;
  const [expStr, sig] = token.slice(SESSION_TOKEN_PREFIX.length).split(".");
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now() || !sig) return false;
  const want = await hmacHex(sessionSecret(env), `${account}:${exp}:${keyHash}`);
  return timingSafeEqual(want, sig);
}

// 관리자는 리셋 수단이 없으므로 잠그지 않는다.
async function isAccountLocked(env, account, record) {
  if (!record || (record.failCount | 0) < PW_FAIL_MAX) return false;
  return account !== (await getAdminAccount(env));
}

// authKey 는 공유 키 원문 또는 세션 토큰. 일반 계정은 원문 키 오입력 횟수를 기록하고 PW_FAIL_MAX 회에서 잠근다.
async function credentialMatches(env, account, record, authKey) {
  if (!record || !record.keyHash) return false;
  if (await isAccountLocked(env, account, record)) return false;
  if (await verifySessionToken(env, account, record.keyHash, authKey)) return true;
  const authHash = await sha256Hex(FAV_SALT + ":" + authKey);
  const ok = timingSafeEqual(record.keyHash, authHash);
  const isToken = authKey.startsWith(SESSION_TOKEN_PREFIX);
  if (ok && record.failCount) {
    delete record.failCount;
    await env.FAVORITES.put("fav:" + account, JSON.stringify(record));
  } else if (!ok && !isToken && account !== (await getAdminAccount(env))) {
    record.failCount = (record.failCount | 0) + 1;
    await env.FAVORITES.put("fav:" + account, JSON.stringify(record));
  }
  return ok;
}

// AI 평가 사용 권한: 관리자이거나 허용 목록에 포함되면 true.
async function isAiAuthorized(env, account) {
  const admin = await getAdminAccount(env);
  if (account === admin) return true;
  const list = await loadAiAccess(env);
  return list.includes(account);
}

/**
 * GET/POST/DELETE /ai-access  (관리자 전용)
 *   인증: 계정 ID(?account=) + 공유 키(X-Fav-Key). 계정이 관리자(ai_admin) 여야 한다.
 *   GET                 → { admin, allowed:[...] }
 *   POST   본문 {target} → 해당 계정에 AI 평가 접근 허가
 *   DELETE ?target=..   → 해당 계정의 접근 허가 취소
 */
async function handleAiAccess(request, env, reqUrl) {
  if (!env || !env.FAVORITES) {
    return jsonResponse({ error: "KV 바인딩(FAVORITES)이 설정되지 않았습니다." }, 500);
  }
  const account = reqUrl.searchParams.get("account") || "";
  const authKey = request.headers.get("X-Fav-Key") || "";
  const record = await verifyCredentials(env, account, authKey);
  const admin = await getAdminAccount(env);

  // 일반 계정의 AI 사용 요청 (로그인 필요)
  if (request.method === "POST" && reqUrl.searchParams.get("op") === "request") {
    if (!record) {
      return jsonResponse({ error: "로그인이 필요합니다." }, 401);
    }
    if (await isAiAuthorized(env, account)) {
      return jsonResponse({ allowed: true });
    }
    const requests = await loadAiRequests(env);
    if (!requests.some((r) => r.account === account)) {
      if (requests.length >= AI_REQ_MAX) {
        return jsonResponse({ error: "요청이 너무 많습니다. 잠시 후 다시 시도하세요." }, 429);
      }
      requests.push({ account, at: Date.now() });
      await saveAiRequests(env, requests);
    }
    return jsonResponse({ requested: true });
  }

  if (!record || account !== admin) {
    return jsonResponse({ error: "관리자만 접근할 수 있습니다." }, 403);
  }

  if (request.method === "GET") {
    return jsonResponse({
      admin,
      allowed: await loadAiAccess(env),
      accounts: await listAllAccounts(env),
      resetRequests: await loadResetRequests(env),
      aiRequests: await loadAiRequests(env),
    });
  }

  if (request.method === "POST" && reqUrl.searchParams.get("op") === "reset_pw") {
    let payload;
    try {
      payload = await request.json();
    } catch {
      return jsonResponse({ error: "invalid json body" }, 400);
    }
    const target = cleanStr(payload && payload.target);
    if (!isValidAccount(target)) {
      return jsonResponse({ error: "리셋할 계정 ID가 올바르지 않습니다." }, 400);
    }
    if (target === admin) {
      return jsonResponse({ error: "관리자 계정은 리셋할 수 없습니다." }, 403);
    }
    const kvKey = "fav:" + target;
    const targetRecord = JSON.parse((await env.FAVORITES.get(kvKey)) || "null");
    const requests = (await loadResetRequests(env)).filter((r) => r.account !== target);
    await saveResetRequests(env, requests);
    if (!targetRecord) {
      return jsonResponse({ error: "등록되지 않은 계정입니다.", resetRequests: requests }, 404);
    }
    const tempKey = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
    targetRecord.keyHash = await sha256Hex(FAV_SALT + ":" + tempKey);
    delete targetRecord.failCount;
    await env.FAVORITES.put(kvKey, JSON.stringify(targetRecord));
    return jsonResponse({ reset: true, tempKey, resetRequests: requests });
  }

  if (request.method === "POST") {
    let payload;
    try {
      payload = await request.json();
    } catch {
      return jsonResponse({ error: "invalid json body" }, 400);
    }
    const target = cleanStr(payload && payload.target);
    if (!isValidAccount(target)) {
      return jsonResponse(
        { error: "허가할 계정 ID가 올바르지 않습니다.", allowed: await loadAiAccess(env) },
        400
      );
    }
    if (target === admin) {
      return jsonResponse(
        { error: "관리자 계정은 이미 접근 가능합니다.", allowed: await loadAiAccess(env) },
        400
      );
    }
    const list = await loadAiAccess(env);
    if (!list.includes(target)) {
      if (list.length >= 500) {
        return jsonResponse({ error: "허용 계정이 너무 많습니다.", allowed: list }, 400);
      }
      list.push(target);
      await saveAiAccess(env, list);
    }
    const aiRequests = (await loadAiRequests(env)).filter((r) => r.account !== target);
    await saveAiRequests(env, aiRequests);
    return jsonResponse({ allowed: list, aiRequests });
  }

  if (request.method === "DELETE") {
    const resetReq = reqUrl.searchParams.get("reset_req");
    if (resetReq !== null) {
      const requests = (await loadResetRequests(env)).filter((r) => r.account !== resetReq);
      await saveResetRequests(env, requests);
      return jsonResponse({ resetRequests: requests });
    }
    const aiReq = reqUrl.searchParams.get("ai_req");
    if (aiReq !== null) {
      const aiRequests = (await loadAiRequests(env)).filter((r) => r.account !== aiReq);
      await saveAiRequests(env, aiRequests);
      return jsonResponse({ aiRequests });
    }
    const target = cleanStr(reqUrl.searchParams.get("target"));
    let list = await loadAiAccess(env);
    list = list.filter((a) => a !== target);
    await saveAiAccess(env, list);
    return jsonResponse({ allowed: list });
  }

  return jsonResponse({ error: "method not allowed" }, 405);
}

// ===================== 거시경제 자료실 =====================

// 등록된 자료 목록(인덱스)을 KV 에서 읽어온다.
async function loadMacroIndex(env) {
  if (!env || !env.FAVORITES) return [];
  return loadKvArray(env, MACRO_DOC_INDEX_KEY);
}

async function saveMacroIndex(env, list) {
  await env.FAVORITES.put(MACRO_DOC_INDEX_KEY, JSON.stringify(list));
}

/**
 * GET/POST/DELETE /macro-doc
 *   GET                       → { docs:[{id,title,updatedAt}, ...] }  (인증 불필요)
 *   GET  ?id=<id>             → { id, title, html, updatedAt }        (인증 불필요)
 *   POST 본문 {title, html}   → 자료 등록/갱신(같은 제목이면 갱신)      (관리자 전용)
 *   DELETE ?id=<id>           → 자료 삭제                              (관리자 전용)
 *   등록/삭제 인증: 계정 ID(?account=) + 공유 키(X-Fav-Key), 관리자(ai_admin)만 허용.
 */
async function handleMacroDoc(request, env, reqUrl) {
  if (!env || !env.FAVORITES) {
    return jsonResponse({ error: "KV 바인딩(FAVORITES)이 설정되지 않았습니다." }, 500);
  }

  // ── 읽기(GET): 인증 불필요 ──
  if (request.method === "GET") {
    const id = cleanStr(reqUrl.searchParams.get("id"));
    if (id) {
      let doc = null;
      try {
        const raw = await env.FAVORITES.get(MACRO_DOC_PREFIX + id);
        if (raw) doc = JSON.parse(raw);
      } catch {
        doc = null;
      }
      if (!doc) return jsonResponse({ error: "자료를 찾을 수 없습니다." }, 404);
      return jsonResponse(doc);
    }
    return jsonResponse({ docs: await loadMacroIndex(env) });
  }

  // ── 쓰기/삭제: 관리자 전용 ──
  const account = reqUrl.searchParams.get("account") || "";
  const authKey = request.headers.get("X-Fav-Key") || "";
  const record = await verifyCredentials(env, account, authKey);
  const admin = await getAdminAccount(env);
  if (!record || account !== admin) {
    return jsonResponse({ error: "관리자만 자료를 등록/삭제할 수 있습니다." }, 403);
  }

  if (request.method === "POST") {
    let payload;
    try {
      payload = await request.json();
    } catch {
      return jsonResponse({ error: "invalid json body" }, 400);
    }
    const title = cleanStr(payload && payload.title);
    const html =
      payload && typeof payload.html === "string" ? payload.html : "";
    if (!title) {
      return jsonResponse(
        { error: "자료 제목이 필요합니다.", docs: await loadMacroIndex(env) },
        400
      );
    }
    if (!html) {
      return jsonResponse(
        { error: "자료 내용이 비어 있습니다.", docs: await loadMacroIndex(env) },
        400
      );
    }
    if (html.length > MACRO_DOC_MAX_LEN) {
      return jsonResponse(
        { error: "자료 용량이 너무 큽니다(최대 3MB).", docs: await loadMacroIndex(env) },
        400
      );
    }
    const index = await loadMacroIndex(env);
    const now = new Date().toISOString();
    // 같은 제목이면 기존 자료를 갱신하고, 없으면 새로 추가한다.
    let entry = index.find((d) => d.title === title);
    let id;
    if (entry) {
      id = entry.id;
      entry.updatedAt = now;
    } else {
      if (index.length >= MACRO_DOC_MAX_ITEMS) {
        return jsonResponse({ error: "등록 자료가 너무 많습니다.", docs: index }, 400);
      }
      id =
        (typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : "doc-" + Date.now());
      entry = { id, title, updatedAt: now };
      index.push(entry);
    }
    await env.FAVORITES.put(
      MACRO_DOC_PREFIX + id,
      JSON.stringify({ id, title, html, updatedAt: now })
    );
    await saveMacroIndex(env, index);
    return jsonResponse({ docs: index, id });
  }

  if (request.method === "DELETE") {
    const id = cleanStr(reqUrl.searchParams.get("id"));
    if (!id) {
      return jsonResponse(
        { error: "삭제할 자료 id가 필요합니다.", docs: await loadMacroIndex(env) },
        400
      );
    }
    try {
      await env.FAVORITES.delete(MACRO_DOC_PREFIX + id);
    } catch {
      // 삭제 실패해도 인덱스에서는 제거
    }
    let index = await loadMacroIndex(env);
    index = index.filter((d) => d.id !== id);
    await saveMacroIndex(env, index);
    return jsonResponse({ docs: index });
  }

  return jsonResponse({ error: "method not allowed" }, 405);
}

// ===================== Gemini AI 기업 평가 =====================

/**
 * POST /gemini
 *   본문: { "company": "삼성전자" }  (분석할 기업/티커)
 *   인증: Gemini API 키를 요청 헤더 X-Gemini-Key 로 전달하거나
 *         Worker 환경변수(secret) GEMINI_API_KEY 를 설정한다.
 *
 * PROMPTS(KV)에서 읽은 평가 프롬프트를 시스템 지시로, 사용자가 입력한 기업명을
 * 사용자 발화로 넣어 Google 검색 그라운딩을 켠 상태로 Gemini generateContent 를 호출한다.
 *   응답: { text: "<마크다운 분석 결과>", sources: [{title, uri}, ...] }
 */
async function handleGemini(request, env, reqUrl) {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Only POST is allowed" }, 405);
  }

  // ── 로그인 및 AI 평가 접근 권한 확인 ──
  const account = (reqUrl && reqUrl.searchParams.get("account")) || "";
  const authKey = request.headers.get("X-Fav-Key") || "";
  const authRecord = await verifyCredentials(env, account, authKey);
  if (!authRecord) {
    return jsonResponse(
      { error: "로그인이 필요합니다. 상단 계정 영역에서 로그인하세요." },
      401
    );
  }
  if (!(await isAiAuthorized(env, account))) {
    const requested = (await loadAiRequests(env)).some((r) => r.account === account);
    return jsonResponse(
      {
        error: requested
          ? "AI 사용 요청이 접수되어 관리자 승인을 기다리는 중입니다."
          : "AI 평가 사용 권한이 없습니다. 아래 버튼으로 관리자에게 사용을 요청하세요.",
        needAccess: true,
        requested,
      },
      403
    );
  }

  const apiKey =
    request.headers.get("X-Gemini-Key") ||
    (env && env.GEMINI_API_KEY) ||
    "";
  // 릴레이(Vercel)를 쓰는 경우 API 키는 릴레이 쪽에 있으므로 워커에는 없어도 된다.
  const usingRelay = !!(env && env.GEMINI_RELAY_URL);
  if (!apiKey && !usingRelay) {
    return jsonResponse(
      { error: "Gemini API 키가 없습니다. 웹페이지에 키를 입력하거나 Worker 에 GEMINI_API_KEY 를 설정하세요." },
      400
    );
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "invalid json body" }, 400);
  }

  const company = (payload && payload.company ? String(payload.company) : "").trim();
  if (!company) {
    return jsonResponse({ error: "분석할 기업명(종목)을 입력하세요." }, 400);
  }
  if (company.length > 100) {
    return jsonResponse({ error: "기업명이 너무 깁니다." }, 400);
  }

  const evaluationPrompt = await getEvaluationPrompt(env);
  if (!evaluationPrompt) {
    return jsonResponse({ error: PROMPT_MISSING_MSG }, 500);
  }

  let model = await resolveLatestModel(env, apiKey);
  let requestParts = buildGeminiBody(evaluationPrompt, company, model);

  let upstream;
  try {
    upstream = await geminiFetch(
      env,
      "models/" + model + ":generateContent",
      "POST",
      requestParts.body,
      apiKey
    );
  } catch (err) {
    return jsonResponse({ error: "Gemini 호출 실패: " + err }, 502);
  }

  // 응답 본문을 먼저 텍스트로 받고 JSON 파싱을 시도한다. (릴레이 타임아웃 시
  // Vercel 이 HTML 오류 페이지를 반환할 수 있어, 그 경우 실제 원인을 그대로 노출)
  const rawBody = await upstream.text();
  let data;
  try {
    data = JSON.parse(rawBody);
  } catch {
    const snippet = (rawBody || "").slice(0, 300).replace(/\s+/g, " ").trim();
    return jsonResponse(
      {
        error:
          "Gemini 응답을 해석할 수 없습니다 (HTTP " +
          upstream.status +
          "). 릴레이/타임아웃 오류일 수 있습니다: " +
          (snippet || "(빈 응답)"),
      },
      502
    );
  }

  if (upstream.status >= 400) {
    // Google 오류는 data.error.message, 릴레이 오류는 data.error(문자열) 형태다.
    let msg = "HTTP " + upstream.status;
    if (data && data.error) {
      if (typeof data.error === "string") msg = data.error;
      else if (data.error.message) {
        msg = data.error.message;
        // 400(invalid argument) 등은 어떤 필드가 문제인지 details 에 담겨 온다.
        if (data.error.details) {
          try {
            msg += " | details: " + JSON.stringify(data.error.details);
          } catch {
            // 직렬화 실패 시 무시
          }
        }
      }
    }
    // 실제로 어떤 모델/도구/경로로 호출했는지 함께 노출해 원인 진단을 돕는다.
    const toolField = Object.keys(requestParts.searchTool)[0];
    const thinkingDiag = requestParts.generationConfig.thinkingConfig
      ? JSON.stringify(requestParts.generationConfig.thinkingConfig)
      : "off";
    msg +=
      " | diag: model=" +
      model +
      ", tool=" +
      toolField +
      ", thinking=" +
      thinkingDiag +
      ", relay=" +
      (usingRelay ? "on" : "off");
    return jsonResponse({ error: "Gemini 오류: " + msg }, upstream.status);
  }

  const candidate = data && data.candidates && data.candidates[0];
  let text = "";
  if (candidate && candidate.content && Array.isArray(candidate.content.parts)) {
    text = candidate.content.parts
      .map((p) => (p && p.text ? p.text : ""))
      .join("");
  }
  if (!text) {
    return jsonResponse(
      { error: "Gemini 가 빈 응답을 반환했습니다. 잠시 후 다시 시도하세요." },
      502
    );
  }

  // 검색 그라운딩 출처 추출
  const sources = [];
  const gm = candidate && candidate.groundingMetadata;
  const chunks = gm && Array.isArray(gm.groundingChunks) ? gm.groundingChunks : [];
  for (const c of chunks) {
    if (c && c.web && c.web.uri) {
      sources.push({ title: c.web.title || c.web.uri, uri: c.web.uri });
    }
  }

  return jsonResponse({ text, sources, model });
}

// 계정 ID(로그인 이름). 유니코드 문자/숫자 및 _.- 공백 1~64자만 허용(한글 등 지원).
function isValidAccount(u) {
  return typeof u === "string" && /^[\p{L}\p{N}_.\- ]{1,64}$/u.test(u);
}

function cleanStr(v) {
  return (v == null ? "" : String(v)).trim().slice(0, FAV_MAX_LEN);
}

// 차트 추세선: 키 "idx|<지수>" 또는 "stk|<즐겨찾기 심볼>", 선 = [ts1, p1, ts2, p2]
const TREND_MAX_KEYS = 100;
const TREND_MAX_LINES = 50;

function cleanTrendLines(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const ln of v.slice(0, TREND_MAX_LINES)) {
    if (!Array.isArray(ln) || ln.length !== 4) continue;
    const nums = ln.map(Number);
    if (nums.every(Number.isFinite)) out.push(nums);
  }
  return out;
}

// 종목 DB 저장 필터: [{name, flt:{열:식}, sort:[열, 1|-1]}]
const D1F_MAX = 30;
// 공포·탐욕 차트 마킹: {"YYYY-MM-DD": {m: memo, s: 지수|null}} (구버전은 memo 문자열)
const FGM_MAX = 300;
const FGM_MEMO_MAX = 1000;

function cleanD1Filter(p) {
  const name = cleanStr(p && p.name).slice(0, 40);
  if (!name) return null;
  const flt = {};
  const src = p && p.flt && typeof p.flt === "object" ? p.flt : {};
  for (const [k, v] of Object.entries(src).slice(0, 80)) {
    if (!/^[a-z0-9_]{1,40}$/.test(k)) continue;
    const expr = cleanStr(v).slice(0, 100);
    if (expr) flt[k] = expr;
  }
  const s = Array.isArray(p && p.sort) ? p.sort : [];
  const sort =
    typeof s[0] === "string" && /^[a-z0-9_]{1,40}$/.test(s[0]) ? [s[0], s[1] === 1 ? 1 : -1] : null;
  return { name, flt, sort };
}

// 공유 키를 솔트와 함께 SHA-256 해시(16진수)로 변환한다.
async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// 타이밍 공격을 줄이기 위한 상수시간 문자열 비교.
function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let out = 0;
  for (let i = 0; i < a.length; i++) {
    out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return out === 0;
}

/**
 * 즐겨찾기 CRUD. env.FAVORITES(KV)에 계정별로 저장한다.
 *   키:  fav:<account>
 *   값:  { "keyHash": "<sha256>", "favorites": [{ "symbol", "name" }, ...] }
 *
 * 인증: 계정 ID 는 쿼리(?account=), 공유 키는 헤더(X-Fav-Key)로 전달한다.
 *   - 계정은 register=1 요청으로 먼저 생성해야 하며, 이미 있으면 409를 반환한다.
 *   - 이미 존재하는 계정은 저장된 keyHash 와 일치해야 읽기/쓰기가 가능하다.
 *   - 같은 계정 ID + 키를 입력하면 어느 기기에서든 같은 목록을 공유한다.
 */
async function handleFavorites(request, env, reqUrl) {
  if (!env || !env.FAVORITES) {
    return jsonResponse(
      { error: "KV 바인딩(FAVORITES)이 설정되지 않았습니다. Worker 설정을 확인하세요." },
      500
    );
  }

  const account = reqUrl.searchParams.get("account") || "";
  if (!isValidAccount(account)) {
    return jsonResponse({ error: "invalid account id" }, 400);
  }

  const kvKey = "fav:" + account;

  // 비밀번호 리셋 요청: 키를 모를 때 쓰므로 키 검증 없이 요청만 기록한다.
  // 실제 리셋은 관리자가 /ai-access?op=reset_pw 로 승인해야 일어난다.
  if (request.method === "POST" && reqUrl.searchParams.get("pw_op") === "reset") {
    if (account === (await getAdminAccount(env))) {
      return jsonResponse({ error: "관리자 계정은 비밀번호 리셋을 요청할 수 없습니다." }, 403);
    }
    const exists = await env.FAVORITES.get(kvKey);
    if (!exists) {
      return jsonResponse({ error: "등록되지 않은 계정입니다." }, 404);
    }
    const requests = await loadResetRequests(env);
    if (!requests.some((r) => r.account === account)) {
      if (requests.length >= PW_RESET_REQ_MAX) {
        return jsonResponse({ error: "리셋 요청이 너무 많습니다. 잠시 후 다시 시도하세요." }, 429);
      }
      requests.push({ account, at: Date.now() });
      await saveResetRequests(env, requests);
    }
    return jsonResponse({ requested: true });
  }

  const authKey = request.headers.get("X-Fav-Key") || "";
  if (authKey.length < 4 || authKey.length > FAV_MAX_LEN) {
    return jsonResponse({ error: "공유 키는 4자 이상이어야 합니다." }, 400);
  }

  // 기존 레코드 로드
  const record = JSON.parse((await env.FAVORITES.get(kvKey)) || "null");

  // 이미 존재하는 계정이면 키(또는 세션 토큰) 검증
  if (record && record.keyHash) {
    if (await isAccountLocked(env, account, record)) {
      return jsonResponse(
        { error: `비밀번호를 ${PW_FAIL_MAX}회 틀려 계정이 잠겼습니다. 비밀번호 리셋을 요청하세요.`, locked: true },
        423
      );
    }
    if (!(await credentialMatches(env, account, record, authKey))) {
      if (await isAccountLocked(env, account, record)) {
        return jsonResponse(
          { error: `비밀번호를 ${PW_FAIL_MAX}회 틀려 계정이 잠겼습니다. 비밀번호 리셋을 요청하세요.`, locked: true },
          423
        );
      }
      const left = record.failCount ? PW_FAIL_MAX - record.failCount : 0;
      return jsonResponse(
        { error: left > 0 ? `계정 키가 일치하지 않습니다. (남은 시도 ${left}회)` : "계정 키가 일치하지 않습니다." },
        403
      );
    }
  }

  const favorites =
    record && Array.isArray(record.favorites) ? record.favorites : [];
  const folders =
    record && Array.isArray(record.folders) ? record.folders : [];
  // 13F 대가 즐겨찾기: [{cik, ko, name, firm}, ...]
  const gurus = record && Array.isArray(record.gurus) ? record.gurus : [];
  // 사용자 설정: {earncal_folder}
  const prefs =
    record && record.prefs && typeof record.prefs === "object" ? record.prefs : {};
  const trends =
    record && record.trends && typeof record.trends === "object" && !Array.isArray(record.trends)
      ? record.trends
      : {};
  const d1_filters =
    record && Array.isArray(record.d1_filters) ? record.d1_filters : [];
  const fg_marks =
    record && record.fg_marks && typeof record.fg_marks === "object" && !Array.isArray(record.fg_marks)
      ? record.fg_marks
      : {};
  // 현재 레코드 필드를 모두 보존하며 일부만 덮어써 저장한다.
  const save = (over = {}) =>
    env.FAVORITES.put(
      kvKey,
      JSON.stringify({
        keyHash: record.keyHash, favorites, folders, gurus, prefs, trends, d1_filters, fg_marks, ...over,
      })
    );

  if (request.method === "GET") {
    const token = record ? await makeSessionToken(env, account, record.keyHash) : undefined;
    return jsonResponse({ favorites, folders, gurus, prefs, trends, d1_filters, fg_marks, exists: !!record, token });
  }

  if (request.method === "POST") {
    // 계정 등록 요청: ?register=1 → ID 중복 확인 후 빈 계정을 생성한다.
    if (reqUrl.searchParams.get("register") === "1") {
      if (record) {
        return jsonResponse({ error: "이미 존재하는 계정 ID입니다." }, 409);
      }
      if (authKey.startsWith(SESSION_TOKEN_PREFIX)) {
        return jsonResponse({ error: "사용할 수 없는 공유 키 형식입니다." }, 400);
      }
      const keyHash = await sha256Hex(FAV_SALT + ":" + authKey);
      // 소프트 삭제된 백업이 있고 같은 공유 키로 재등록하면 데이터를 복원한다.
      const delKey = FAV_DELETED_PREFIX + account;
      const backup = JSON.parse((await env.FAVORITES.get(delKey)) || "null");
      if (backup && backup.keyHash && timingSafeEqual(backup.keyHash, keyHash)) {
        const { deletedAt, failCount, ...restored } = backup;
        await env.FAVORITES.put(kvKey, JSON.stringify(restored));
        await env.FAVORITES.delete(delKey);
        const token = await makeSessionToken(env, account, keyHash);
        return jsonResponse({ registered: true, restored: true, token });
      }
      await env.FAVORITES.put(
        kvKey,
        JSON.stringify({ keyHash, favorites: [], folders: [], gurus: [] })
      );
      const token = await makeSessionToken(env, account, keyHash);
      return jsonResponse({ favorites: [], folders: [], gurus: [], registered: true, token });
    }

    // 이하 작업은 등록된 계정에서만 가능하다.
    if (!record) {
      return jsonResponse({ error: "등록되지 않은 계정입니다. 먼저 계정을 등록하세요." }, 404);
    }
    let payload;
    try {
      payload = await request.json();
    } catch {
      return jsonResponse({ error: "invalid json body" }, 400);
    }

    // 비밀번호 변경 요청: ?pw_op=change, 본문 {newKey}
    // 현재 키(X-Fav-Key) 검증을 통과한 로그인 상태에서만 가능하다.
    if (reqUrl.searchParams.get("pw_op") === "change") {
      const newKey = payload && typeof payload.newKey === "string" ? payload.newKey : "";
      if (newKey.length < 4 || newKey.length > FAV_MAX_LEN) {
        return jsonResponse({ error: "새 공유 키는 4자 이상이어야 합니다." }, 400);
      }
      if (newKey.startsWith(SESSION_TOKEN_PREFIX)) {
        return jsonResponse({ error: "사용할 수 없는 공유 키 형식입니다." }, 400);
      }
      const newHash = await sha256Hex(FAV_SALT + ":" + newKey);
      await save({ keyHash: newHash });
      const token = await makeSessionToken(env, account, newHash);
      return jsonResponse({ favorites, folders, changed: true, token });
    }

    // 사용자 설정 저장: ?pref_op=set, 본문 {earncal_folder}
    if (reqUrl.searchParams.get("pref_op") === "set") {
      if (payload && "earncal_folder" in payload) {
        prefs.earncal_folder = cleanStr(payload.earncal_folder);
      }
      await save();
      return jsonResponse({ prefs });
    }

    // 종목 DB 필터: ?d1f_op=set 본문 {name, flt, sort}(같은 이름=덮어쓰기) / ?d1f_op=del 본문 {name}
    const d1fOp = reqUrl.searchParams.get("d1f_op");
    if (d1fOp === "set" || d1fOp === "del") {
      const name = cleanStr(payload && payload.name).slice(0, 40);
      const idx = d1_filters.findIndex((f) => f && f.name === name);
      if (d1fOp === "del") {
        if (idx >= 0) d1_filters.splice(idx, 1);
      } else {
        const f = cleanD1Filter(payload);
        if (!f) return jsonResponse({ error: "필터 이름을 입력하세요.", d1_filters }, 400);
        if (idx >= 0) d1_filters[idx] = f;
        else if (d1_filters.length >= D1F_MAX) {
          return jsonResponse({ error: `필터는 최대 ${D1F_MAX}개까지 저장할 수 있습니다.`, d1_filters }, 400);
        } else d1_filters.push(f);
      }
      await save();
      return jsonResponse({ d1_filters });
    }

    // 공포·탐욕 마킹: ?fgm_op=set 본문 {date, memo}. 빈 memo 는 삭제.
    if (reqUrl.searchParams.get("fgm_op") === "set") {
      const date = String((payload && payload.date) || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return jsonResponse({ error: "날짜 형식이 올바르지 않습니다.", fg_marks }, 400);
      }
      const memo = String((payload && payload.memo) || "").trim().slice(0, FGM_MEMO_MAX);
      const sc = payload && payload.score != null ? Number(payload.score) : NaN;
      const s = Number.isFinite(sc) ? Math.max(0, Math.min(100, Math.round(sc * 10) / 10)) : null;
      if (!memo) delete fg_marks[date];
      else if (!(date in fg_marks) && Object.keys(fg_marks).length >= FGM_MAX) {
        return jsonResponse({ error: `마킹은 최대 ${FGM_MAX}개까지 저장할 수 있습니다.`, fg_marks }, 400);
      } else fg_marks[date] = { m: memo, s };
      await save();
      return jsonResponse({ fg_marks });
    }

    // 차트 추세선 저장: ?trend_op=set, 본문 {trends:{key: lines}}. 종목은 즐겨찾기에 있어야 함.
    if (reqUrl.searchParams.get("trend_op") === "set") {
      const items =
        payload && payload.trends && typeof payload.trends === "object" ? payload.trends : {};
      const favSyms = new Set(favorites.map((f) => f && f.symbol));
      for (const [k, v] of Object.entries(items)) {
        if (typeof k !== "string" || k.length > 80) continue;
        const m = /^(idx|stk)\|(.+)$/.exec(k);
        if (!m || (m[1] === "stk" && !favSyms.has(m[2]))) continue;
        const lines = cleanTrendLines(v);
        if (!lines) continue;
        if (!lines.length) {
          delete trends[k];
          continue;
        }
        if (!(k in trends) && Object.keys(trends).length >= TREND_MAX_KEYS) continue;
        trends[k] = lines;
      }
      await save();
      return jsonResponse({ trends });
    }

    // 빈 폴더 생성 요청: ?folder_op=create, 본문 {folder}
    if (reqUrl.searchParams.get("folder_op") === "create") {
      const newFolder = cleanStr(payload && payload.folder);
      if (!newFolder) {
        return jsonResponse({ error: "폴더 이름을 입력하세요.", favorites, folders }, 400);
      }
      if (folders.includes(newFolder)) {
        return jsonResponse({ error: "이미 존재하는 폴더입니다.", favorites, folders }, 409);
      }
      if (folders.length >= FAV_MAX_FOLDERS) {
        return jsonResponse(
          { error: `폴더는 최대 ${FAV_MAX_FOLDERS}개까지 만들 수 있습니다.`, favorites, folders },
          400
        );
      }
      folders.push(newFolder);
      await save();
      return jsonResponse({ favorites, folders });
    }

    // 폴더 이름 변경 요청: ?folder_op=rename, 본문 {folder, newFolder}
    if (reqUrl.searchParams.get("folder_op") === "rename") {
      const oldName = cleanStr(payload && payload.folder);
      const newName = cleanStr(payload && payload.newFolder);
      if (!oldName || !newName) {
        return jsonResponse({ error: "변경할 폴더와 새 이름을 입력하세요.", favorites, folders }, 400);
      }
      if (oldName === "Default" || newName === "Default") {
        return jsonResponse({ error: "'Default' 폴더는 이름을 변경할 수 없습니다.", favorites, folders }, 400);
      }
      if (oldName === newName) {
        return jsonResponse({ favorites, folders });
      }
      const usedOld =
        folders.includes(oldName) ||
        favorites.some((f) => (f.folder || "Default") === oldName);
      if (!usedOld) {
        return jsonResponse({ error: "변경할 폴더를 찾을 수 없습니다.", favorites, folders }, 404);
      }
      const usedNew =
        folders.includes(newName) ||
        favorites.some((f) => (f.folder || "Default") === newName);
      if (usedNew) {
        return jsonResponse({ error: "이미 존재하는 폴더 이름입니다.", favorites, folders }, 409);
      }
      favorites.forEach((f) => {
        if ((f.folder || "Default") === oldName) f.folder = newName;
      });
      const idx = folders.indexOf(oldName);
      if (idx >= 0) folders[idx] = newName;
      else folders.push(newName);
      if (prefs.earncal_folder === oldName) prefs.earncal_folder = newName;
      await save();
      return jsonResponse({ favorites, folders });
    }

    // 사용자 폴더 순서 변경 요청: ?folder_op=reorder, 본문 {order:[folder,...]}.
    // 기존 폴더만 재배치하고 누락된 폴더는 뒤에 보존한다.
    if (reqUrl.searchParams.get("folder_op") === "reorder") {
      const order = Array.isArray(payload && payload.order)
        ? payload.order.filter((name) => typeof name === "string")
        : null;
      if (!order) {
        return jsonResponse({ error: "order 배열이 필요합니다.", favorites, folders }, 400);
      }
      const current = new Set(folders);
      const used = new Set();
      const reordered = [];
      for (const name of order) {
        if (current.has(name) && !used.has(name)) {
          reordered.push(name);
          used.add(name);
        }
      }
      for (const name of folders) {
        if (!used.has(name)) reordered.push(name);
      }
      folders.splice(0, folders.length, ...reordered);
      await save();
      return jsonResponse({ favorites, folders });
    }

    // 폴더 내 순서 변경 요청: ?reorder=1, 본문 {folder, order:[symbol,...]}
    // 다른 폴더 항목의 상대 위치는 그대로 두고, 지정한 폴더 항목만 order 순서로 재배치한다.
    if (reqUrl.searchParams.get("reorder") === "1") {
      const folder = cleanStr(payload && payload.folder) || "Default";
      const order = Array.isArray(payload && payload.order)
        ? payload.order.filter((s) => typeof s === "string")
        : null;
      if (!order) {
        return jsonResponse({ error: "order 배열이 필요합니다.", favorites, folders }, 400);
      }
      const idxList = [];
      favorites.forEach((f, i) => {
        if ((f.folder || "Default") === folder) idxList.push(i);
      });
      const bySymbol = new Map();
      idxList.forEach((i) => bySymbol.set(favorites[i].symbol, favorites[i]));
      const used = new Set();
      const newItems = [];
      for (const sym of order) {
        const item = bySymbol.get(sym);
        if (item && !used.has(sym)) {
          newItems.push(item);
          used.add(sym);
        }
      }
      idxList.forEach((i) => {
        const item = favorites[i];
        if (!used.has(item.symbol)) {
          newItems.push(item);
          used.add(item.symbol);
        }
      });
      idxList.forEach((originalIdx, k) => {
        favorites[originalIdx] = newItems[k];
      });
      await save();
      return jsonResponse({ favorites, folders });
    }

    // 13F 대가 즐겨찾기 등록: ?guru_op=add, 본문 {cik, ko, name, firm}
    if (reqUrl.searchParams.get("guru_op") === "add") {
      const cik = cleanStr(payload && payload.cik);
      if (!/^\d{1,10}$/.test(cik)) {
        return jsonResponse({ error: "CIK 값이 올바르지 않습니다.", gurus }, 400);
      }
      if (!gurus.some((g) => g && g.cik === cik)) {
        if (gurus.length >= FAV_MAX_ITEMS) {
          return jsonResponse(
            { error: `대가 즐겨찾기는 최대 ${FAV_MAX_ITEMS}개까지 저장할 수 있습니다.`, gurus },
            400
          );
        }
        gurus.push({
          cik,
          ko: cleanStr(payload && payload.ko),
          name: cleanStr(payload && payload.name),
          firm: cleanStr(payload && payload.firm),
        });
      }
      await save();
      return jsonResponse({ gurus });
    }

    const symbol = cleanStr(payload && payload.symbol);
    const name = cleanStr(payload && payload.name);
    const folder = cleanStr(payload && payload.folder) || "Default";
    if (!symbol) {
      return jsonResponse({ error: "symbol is required" }, 400);
    }
    const existing = favorites.find((f) => f && f.symbol === symbol);
    if (existing) {
      // 이미 있는 종목은 폴더/이름만 갱신(폴더 이동 용도).
      existing.name = name || existing.name || "";
      existing.folder = folder;
    } else {
      if (favorites.length >= FAV_MAX_ITEMS) {
        return jsonResponse(
          { error: `즐겨찾기는 최대 ${FAV_MAX_ITEMS}개까지 저장할 수 있습니다.`, favorites, folders },
          400
        );
      }
      favorites.push({ symbol, name, folder });
    }
    // 사용된 폴더를 폴더 목록에도 반영해 둔다.
    if (folder && folder !== "Default" && !folders.includes(folder)) {
      folders.push(folder);
    }
    await save();
    return jsonResponse({ favorites, folders });
  }

  if (request.method === "DELETE") {
    const symbol = cleanStr(reqUrl.searchParams.get("symbol"));
    const folderToDelete = cleanStr(reqUrl.searchParams.get("folder"));
    const guruCik = cleanStr(reqUrl.searchParams.get("guru"));

    // 13F 대가 즐겨찾기 삭제: ?guru=<cik>
    if (guruCik) {
      if (!record) return jsonResponse({ gurus: [] });
      const keptGurus = gurus.filter((g) => g && g.cik !== guruCik);
      await save({ gurus: keptGurus });
      return jsonResponse({ gurus: keptGurus });
    }

    // symbol 도 folder 도 없으면 계정 전체 삭제 (키 검증 통과 시) → 일정 기간 백업 후 삭제
    if (!symbol && !folderToDelete) {
      if (record) {
        await env.FAVORITES.put(
          FAV_DELETED_PREFIX + account,
          JSON.stringify({ ...record, deletedAt: Date.now() }),
          { expirationTtl: FAV_DELETED_TTL_SEC }
        );
        await env.FAVORITES.delete(kvKey);
      }
      return jsonResponse({ favorites: [], folders: [], deleted: true, restorable_days: FAV_DELETED_TTL_DAYS });
    }

    if (!record) {
      return jsonResponse({ favorites: [], folders: [] });
    }

    // 폴더 삭제: 해당 폴더와 그 안의 종목을 모두 제거한다.
    if (folderToDelete) {
      const keptFavs = favorites.filter(
        (f) => (f.folder || "Default") !== folderToDelete
      );
      const keptFolders = folders.filter((n) => n !== folderToDelete);
      if (prefs.earncal_folder === folderToDelete) prefs.earncal_folder = "";
      for (const f of favorites) {
        if (f && (f.folder || "Default") === folderToDelete) delete trends["stk|" + f.symbol];
      }
      await save({ favorites: keptFavs, folders: keptFolders });
      return jsonResponse({ favorites: keptFavs, folders: keptFolders });
    }

    const next = favorites.filter((f) => f && f.symbol !== symbol);
    delete trends["stk|" + symbol];
    await save({ favorites: next });
    return jsonResponse({ favorites: next, folders });
  }

  return jsonResponse({ error: "method not allowed" }, 405);
}
