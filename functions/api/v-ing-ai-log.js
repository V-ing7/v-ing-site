/**
 * POST /api/v-ing-ai-log — receives sanitized structured error logs from the
 * Vmi browser client and emits them to the worker console for correlation
 * with /api/v-ing-ai request logs.
 *
 * SECURITY:
 *   - Only whitelisted diagnostic fields are accepted; chat content, auth
 *     headers, API keys and raw upstream bodies are never read or stored.
 *   - Rate limited per IP, small body cap, nothing persisted to D1/disk.
 */

const ALLOWED_ORIGINS = [
  'https://v-ing-site.pages.dev',
  'https://v-ing7.github.io',
  'http://localhost:3000',
  'http://127.0.0.1:3000'
];

const RATE_WINDOW = 60000;
const RATE_LIMIT = 40;
const MAX_BODY_BYTES = 4096;
const rateStore = new Map();

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allowOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Password, X-Request-Id, X-Session-Id',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    'Vary': 'Origin'
  };
}

function getClientIP(request) {
  return request.headers.get('CF-Connecting-IP') ||
    (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() ||
    'unknown';
}

function checkRateLimit(ip) {
  const now = Date.now();
  let record = rateStore.get(ip);
  if (!record || now - record.windowStart > RATE_WINDOW) {
    record = { count: 0, windowStart: now };
  }
  record.count++;
  rateStore.set(ip, record);
  if (rateStore.size > 1000) {
    for (const [k, v] of rateStore) {
      if (now - v.windowStart > RATE_WINDOW) rateStore.delete(k);
    }
  }
  return record.count <= RATE_LIMIT;
}

function sanitize(v, maxLen) {
  let s = String(v == null ? '' : v);
  s = s.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***');
  s = s.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***');
  s = s.replace(/password["'\s:=]+[^,\s}]+/gi, 'password=***');
  s = s.replace(/\s+/g, ' ').trim();
  return s.slice(0, maxLen || 200);
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export async function onRequestOptions(context) {
  return new Response(null, { status: 204, headers: corsHeaders(context.request) });
}

export async function onRequestGet(context) {
  return new Response(JSON.stringify({ error: 'Method not allowed' }), {
    status: 405,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(context.request) }
  });
}

export async function onRequestPost(context) {
  const { request } = context;
  const hdrs = corsHeaders(request);
  if (!checkRateLimit(getClientIP(request))) {
    return new Response(null, { status: 429, headers: hdrs });
  }
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_BODY_BYTES) {
    return new Response(null, { status: 413, headers: hdrs });
  }
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return new Response(null, { status: 400, headers: hdrs });
  }
  if (!body || typeof body !== 'object') {
    return new Response(null, { status: 400, headers: hdrs });
  }

  const entry = {
    ts: sanitize(body.ts || new Date().toISOString(), 40),
    source: 'client',
    level: sanitize(body.level || 'error', 10),
    sessionId: sanitize(body.sessionId || 'anon', 80),
    requestId: sanitize(body.requestId || '', 80),
    apiStatus: numOrNull(body.apiStatus),
    errorType: sanitize(body.errorType || '', 40),
    errorMessage: sanitize(body.errorMessage || '', 200),
    durationMs: numOrNull(body.durationMs),
    upstreamStatus: numOrNull(body.upstreamStatus),
    attempt: numOrNull(body.attempt),
    model: sanitize(body.model || '', 80),
    provider: sanitize(body.provider || '', 40),
    page: sanitize(body.page || '', 40),
    visibility: sanitize(body.visibility || '', 20),
    finishReason: sanitize(body.finishReason || '', 40),
    stage: sanitize(body.stage || '', 40),
    continuationCount: numOrNull(body.continuationCount),
    recovered: body.recovered === true,
    sawDone: typeof body.sawDone === 'boolean' ? body.sawDone : null,
    maxTokens: numOrNull(body.maxTokens),
    actualModel: sanitize(body.actualModel || '', 80)
  };
  try {
    console.error('[v-ing-ai-client] ' + JSON.stringify(entry));
  } catch (e) {}
  return new Response(null, { status: 204, headers: hdrs });
}
