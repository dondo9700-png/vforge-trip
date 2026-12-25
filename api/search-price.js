'use strict';
/**
 * VFORGE 여행비 맞춤 코스 세팅기 — 실시간 항공·숙소 최저가 조회 프록시 (Vercel Serverless Function)
 *
 * 경로: /api/search-price  (repo root의 api/search-price.js)
 * 업스트림: SerpApi Google Flights / Google Hotels (Free 플랜: 월 250회 검색)
 *
 * 필요한 환경변수 (Vercel 프로젝트 → Settings → Environment Variables):
 *   SERPAPI_KEY  — serpapi.com 에서 발급한 개인 API 키. 코드·깃·클라이언트에 절대 하드코딩하지 않는다.
 *   키가 없으면 가격을 지어내지 않고 { ok:false, reason:'not_configured' } 안내를 돌려준다.
 *
 * 쿼터 보호:
 *   - 항공: deep_search=false (기본), 상위 5개만 정규화해 반환
 *   - 호텔: 상위 5개만 정규화해 반환
 *   - 성공 응답은 Cache-Control: public, s-maxage=3600, stale-while-revalidate=600 (CDN 1시간 캐시)
 *
 * GET /api/search-price?type=flights&from=ICN&to=CJU&depart=2027-01-08&return=2027-01-10&adults=2
 * GET /api/search-price?type=hotels&q=오키나와&checkin=2027-01-08&checkout=2027-01-10&adults=2
 *
 * CORS (티스토리 삽입본 https://vforge-lab.tistory.com 에서도 호출 가능하도록 화이트리스트 허용):
 *   ALLOWED_ORIGINS 에 들어 있는 Origin 요청에만 Access-Control-Allow-Origin 을 돌려주고,
 *   OPTIONS 프리플라이트는 204 로 즉시 응답한다. 목록에 없는 Origin 에는 헤더를 붙이지 않는다.
 */

var SERPAPI_URL = 'https://serpapi.com/search.json';
var CACHE_OK = 'public, s-maxage=3600, stale-while-revalidate=600';
var TIMEOUT_MS = 15000;
var TOP_N = 5;
var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
var CODE_RE = /^[A-Za-z]{3}$/;
var ALLOWED_ORIGINS = ['https://vforge-trip.vercel.app', 'https://vforge-lab.tistory.com'];

var MSG_NOT_CONFIGURED = '실시간 API 키가 아직 연결되지 않았습니다. 아래 비교 링크로 확인해 주세요.';
var MSG_QUOTA = '이번 달 실시간 조회 한도를 다 썼어요. 아래 최저가 비교 링크로 확인해 주세요.';
var MSG_AUTH = '실시간 가격 서비스 인증에 문제가 있어요. 아래 비교 링크로 확인해 주세요.';
var MSG_TIMEOUT = '실시간 가격 응답이 늦어지고 있어요. 잠시 후 다시 시도하거나 아래 비교 링크로 확인해 주세요.';
var MSG_UPSTREAM = '실시간 가격을 불러오지 못했어요. 아래 비교 링크로 확인해 주세요.';

function originAllowed(req) {
  var origin = req && req.headers && typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  return (origin && ALLOWED_ORIGINS.indexOf(origin) >= 0) ? origin : '';
}

function corsHeaders(res, allowOrigin) {
  res.setHeader('Vary', 'Origin');
  if (!allowOrigin) return;
  res.setHeader('Access-Control-Allow-Origin', allowOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function send(res, status, body, cacheControl) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cacheControl || 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  corsHeaders(res, res._allowOrigin || '');
  res.end(JSON.stringify(body));
}

function fail(res, status, reason, message, cacheControl) {
  return send(res, status, { ok: false, reason: reason, message: message }, cacheControl || 'no-store');
}

function clean(v, max) {
  return String(v == null ? '' : v).trim().slice(0, max || 80);
}

function numOrNull(v) {
  if (typeof v === 'number' && isFinite(v)) return v;
  if (typeof v === 'string') {
    var n = parseFloat(v.replace(/[^0-9.\-]/g, ''));
    if (isFinite(n)) return n;
  }
  return null;
}

function clampInt(v, min, max, dflt) {
  var n = parseInt(v, 10);
  if (isNaN(n)) n = dflt;
  return Math.max(min, Math.min(max, n));
}

function parseDateStr(s) {
  if (!DATE_RE.test(s)) return null;
  var d = new Date(s + 'T00:00:00Z');
  return isNaN(d.getTime()) ? null : d;
}

function getParams(req) {
  if (req.query && typeof req.query === 'object' && Object.keys(req.query).length) return req.query;
  var out = {};
  try {
    var u = new URL(req.url || '/', 'https://local.invalid');
    u.searchParams.forEach(function (v, k) { out[k] = v; });
  } catch (e) {}
  return out;
}

function normalizeFlights(data) {
  var arr = [];
  if (Array.isArray(data.best_flights)) arr = arr.concat(data.best_flights);
  if (Array.isArray(data.other_flights)) arr = arr.concat(data.other_flights);
  var out = [];
  var seen = {};
  for (var i = 0; i < arr.length && out.length < TOP_N; i++) {
    var f = arr[i];
    if (!f || typeof f !== 'object') continue;
    var price = numOrNull(f.price);
    if (price == null) continue;
    var legs = Array.isArray(f.flights) ? f.flights : [];
    if (!legs.length) continue;
    var first = legs[0] || {};
    var last = legs[legs.length - 1] || {};
    var dep = first.departure_airport || {};
    var arrv = last.arrival_airport || {};
    var airlines = [];
    for (var j = 0; j < legs.length; j++) {
      var a = legs[j] && legs[j].airline;
      if (a && airlines.indexOf(a) < 0) airlines.push(String(a));
    }
    var stops = Array.isArray(f.layovers) ? f.layovers.length : Math.max(0, legs.length - 1);
    var dur = numOrNull(f.total_duration);
    var sig = [price, airlines.join(','), stops, dur, dep.time || '', arrv.time || ''].join('|');
    if (seen[sig]) continue;
    seen[sig] = true;
    out.push({
      price: Math.round(price),
      currency: 'KRW',
      airlines: airlines,
      stops: stops,
      durationMinutes: dur == null ? null : Math.round(dur),
      departTime: typeof dep.time === 'string' ? dep.time : '',
      arriveTime: typeof arrv.time === 'string' ? arrv.time : '',
      from: typeof dep.id === 'string' ? dep.id : '',
      to: typeof arrv.id === 'string' ? arrv.id : ''
    });
  }
  return out;
}

function normalizeHotels(data) {
  var props = Array.isArray(data.properties) ? data.properties : [];
  var out = [];
  for (var i = 0; i < props.length && out.length < TOP_N; i++) {
    var h = props[i];
    if (!h || typeof h !== 'object' || !h.name) continue;
    var rpn = h.rate_per_night && typeof h.rate_per_night === 'object' ? h.rate_per_night : {};
    var tr = h.total_rate && typeof h.total_rate === 'object' ? h.total_rate : {};
    var perNight = numOrNull(rpn.extracted_lowest);
    if (perNight == null) perNight = numOrNull(rpn.extracted_before_taxes_fees);
    var total = numOrNull(tr.extracted_lowest);
    if (perNight == null && total == null) continue;
    var link = typeof h.link === 'string' ? h.link : '';
    if (link && !/^https?:\/\//i.test(link)) link = '';
    out.push({
      name: String(h.name).slice(0, 120),
      pricePerNight: perNight == null ? null : Math.round(perNight),
      priceTotal: total == null ? null : Math.round(total),
      currency: 'KRW',
      rating: numOrNull(h.rating),
      reviews: numOrNull(h.reviews),
      hotelClass: numOrNull(h.extracted_hotel_class),
      link: link.slice(0, 400)
    });
  }
  return out;
}

module.exports = async function handler(req, res) {
  var allowOrigin = originAllowed(req);
  res._allowOrigin = allowOrigin;
  corsHeaders(res, allowOrigin);

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Allow', 'GET, POST, OPTIONS');
    res.end();
    return;
  }

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    return fail(res, 405, 'method_not_allowed', 'GET 요청만 지원합니다.');
  }

  var p = getParams(req);
  var type = clean(p.type, 12).toLowerCase();
  if (type !== 'flights' && type !== 'hotels') {
    return fail(res, 400, 'invalid_type', 'type 파라미터는 flights 또는 hotels 여야 합니다.');
  }

  var adults = clampInt(p.adults, 1, 9, 2);
  var query;
  var echo;

  if (type === 'flights') {
    var from = clean(p.from, 3).toUpperCase();
    var to = clean(p.to, 3).toUpperCase();
    var depart = clean(p.depart, 10);
    var ret = clean(p['return'] || p.ret, 10);
    if (!CODE_RE.test(from) || !CODE_RE.test(to)) {
      return fail(res, 400, 'invalid_request', '출발·도착 공항 코드(3자리, 예: ICN)를 확인해 주세요.');
    }
    var dd = parseDateStr(depart);
    if (!dd) return fail(res, 400, 'invalid_request', '출발일(YYYY-MM-DD)을 확인해 주세요.');
    var rd = null;
    if (ret) {
      rd = parseDateStr(ret);
      if (!rd) return fail(res, 400, 'invalid_request', '귀국일(YYYY-MM-DD)을 확인해 주세요.');
      if (rd.getTime() < dd.getTime()) return fail(res, 400, 'invalid_request', '귀국일은 출발일보다 빠를 수 없어요.');
    }
    query = {
      engine: 'google_flights',
      departure_id: from,
      arrival_id: to,
      outbound_date: depart,
      type: rd ? '1' : '2',
      adults: String(adults),
      currency: 'KRW',
      hl: 'ko',
      gl: 'kr',
      deep_search: 'false'
    };
    if (rd) query.return_date = ret;
    echo = { type: 'flights', from: from, to: to, depart: depart, return: rd ? ret : null, adults: adults };
  } else {
    var q = clean(p.q, 60);
    var checkin = clean(p.checkin, 10);
    var checkout = clean(p.checkout, 10);
    if (!q) return fail(res, 400, 'invalid_request', '목적지 검색어(q)를 입력해 주세요.');
    var cd = parseDateStr(checkin);
    var od = parseDateStr(checkout);
    if (!cd || !od) return fail(res, 400, 'invalid_request', '체크인·체크아웃 날짜(YYYY-MM-DD)를 확인해 주세요.');
    if (od.getTime() <= cd.getTime()) return fail(res, 400, 'invalid_request', '체크아웃 날짜는 체크인 다음 날 이후여야 합니다.');
    query = {
      engine: 'google_hotels',
      q: q,
      check_in_date: checkin,
      check_out_date: checkout,
      adults: String(adults),
      currency: 'KRW',
      hl: 'ko',
      gl: 'kr'
    };
    echo = { type: 'hotels', q: q, checkin: checkin, checkout: checkout, adults: adults };
  }

  var apiKey = process.env.SERPAPI_KEY;
  if (!apiKey || !String(apiKey).trim()) {
    return send(res, 200, { ok: false, reason: 'not_configured', message: MSG_NOT_CONFIGURED }, 'no-store');
  }

  var url = new URL(SERPAPI_URL);
  var keys = Object.keys(query);
  for (var i = 0; i < keys.length; i++) url.searchParams.set(keys[i], query[keys[i]]);
  url.searchParams.set('api_key', String(apiKey).trim());

  var ctrl = new AbortController();
  var timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, TIMEOUT_MS);
  var upstream = null;
  var data = null;
  var bodyText = '';
  try {
    upstream = await fetch(url.toString(), {
      method: 'GET',
      signal: ctrl.signal,
      headers: { Accept: 'application/json' }
    });
    bodyText = await upstream.text();
    try { data = bodyText ? JSON.parse(bodyText) : null; } catch (e) { data = null; }
  } catch (err) {
    clearTimeout(timer);
    var aborted = !!err && (err.name === 'AbortError' || err.name === 'TimeoutError');
    return send(res, 200, {
      ok: false,
      reason: aborted ? 'timeout' : 'upstream_error',
      message: aborted ? MSG_TIMEOUT : MSG_UPSTREAM
    }, 'no-store');
  }
  clearTimeout(timer);

  if (!upstream || !upstream.ok || !data || data.error) {
    var st = upstream ? upstream.status : 0;
    var errText = data && data.error ? String(data.error) : '';
    if (st === 429 || /run out of searches|out of searches|rate limit|quota|exceeded/i.test(errText)) {
      return send(res, 200, { ok: false, reason: 'quota', message: MSG_QUOTA }, 'no-store');
    }
    if (st === 401 || st === 403 || /invalid api key|api key/i.test(errText)) {
      return send(res, 200, { ok: false, reason: 'auth_error', message: MSG_AUTH }, 'no-store');
    }
    if (st === 400) {
      return send(res, 200, { ok: false, reason: 'invalid_request', message: '검색 조건을 확인해 주세요. 공항 코드·날짜·목적지를 바꿔 다시 시도하거나 아래 비교 링크를 이용해 주세요.' }, 'no-store');
    }
    return send(res, 200, { ok: false, reason: 'upstream_error', message: MSG_UPSTREAM }, 'no-store');
  }

  var results = type === 'flights' ? normalizeFlights(data) : normalizeHotels(data);
  if (!results.length) {
    return send(res, 200, {
      ok: false,
      reason: 'no_result',
      message: '조건에 맞는 결과를 찾지 못했어요. 날짜·공항·목적지를 바꿔 보거나 아래 비교 링크로 확인해 주세요.'
    }, 'no-store');
  }

  var out = {
    ok: true,
    type: type,
    params: echo,
    fetchedAt: new Date().toISOString(),
    results: results
  };
  if (type === 'flights') {
    var ins = data.price_insights;
    if (ins && typeof ins === 'object') {
      if (numOrNull(ins.lowest_price) != null) out.lowestPrice = Math.round(numOrNull(ins.lowest_price));
      if (typeof ins.price_level === 'string') out.priceLevel = ins.price_level.slice(0, 40);
    }
  }
  return send(res, 200, out, CACHE_OK);
};
