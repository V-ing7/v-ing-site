/**
 * V-ing Site API — Vmi settings (DeepSeek key management)
 *
 *   GET    /api/v-ing-ai-config   current key status (masked, never the key)
 *   POST   /api/v-ing-ai-config   replace key { apiKey }
 *   DELETE /api/v-ing-ai-config   drop the custom key, fall back to env
 *
 * All methods require the workspace password in the X-Password header.
 * The key is stored in D1 (env.DB) and is only ever read server-side by
 * /api/v-ing-ai — the browser receives a mask such as ••••••••4f2a.
 */

import {
  buildModelsUrl,
  deleteSetting,
  getSetting,
  isValidBaseUrl,
  isValidModelName,
  normalizeProvider,
  providerConfig,
  resolveProviderKey,
  resolveProviderOptions,
  setSetting
} from '../_lib/app-settings.js';

const ALLOWED_ORIGINS = [
  'https://v-ing-site.pages.dev',
  'https://v-ing7.github.io',
  'http://localhost:3000',
  'http://127.0.0.1:3000'
];

const RATE_WINDOW = 60000;
const RATE_LIMIT = 20;
const MAX_BODY_BYTES = 4096;
const MAX_KEY_CHARS = 200;
const MIN_KEY_CHARS = 8;

const rateStore = new Map();

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allowOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Password',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    'Vary': 'Origin'
  };
}

function jsonResp(data, status, extraHeaders) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders }
  });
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
  return { allowed: record.count <= RATE_LIMIT };
}

function checkPassword(request, env) {
  const pwd = request.headers.get('X-Password');
  if (!pwd || !env.WS_PASSWORD) return false;
  const expected = env.WS_PASSWORD;
  if (pwd.length !== expected.length) return false;
  let result = 0;
  for (let i = 0; i < pwd.length; i++) {
    result |= pwd.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return result === 0;
}

function maskKey(key) {
  if (!key) return '';
  if (key.length <= 4) return '••••';
  return '••••••••' + key.slice(-4);
}

async function buildStatus(env, provider) {
  const key = normalizeProvider(provider);
  const cfg = providerConfig(key);
  const resolved = await resolveProviderKey(env, key);
  const opts = await resolveProviderOptions(env, key);
  let updatedAt = null;
  if (resolved.source === 'custom') {
    const stored = await getSetting(env, cfg.setting);
    updatedAt = stored ? stored.updatedAt : null;
  }
  return {
    provider: key,
    label: cfg.label,
    model: opts.effectiveModel,
    defaultModel: cfg.defaultModel,
    customModel: opts.model,
    baseUrl: opts.baseUrl,
    defaultBaseUrl: cfg.url,
    hasKey: !!resolved.key,
    source: resolved.source,
    masked: maskKey(resolved.key),
    updatedAt
  };
}

export async function onRequestOptions(context) {
  return new Response(null, { status: 204, headers: corsHeaders(context.request) });
}

// 查询可选的聊天模型列表：官方接口用内置白名单；自定义中转站则请求其 /models 并过滤掉生图/视频/音频类模型。
const NON_CHAT_MODEL_RE = /(^|[-_.])(image|img|video|audio|tts|whisper|embedding|embed|moderation|rerank|banana|seedance|seedream|imagine)($|[-_.])/i;

async function listProviderModels(env, provider) {
  const key = normalizeProvider(provider);
  const cfg = providerConfig(key);
  const opts = await resolveProviderOptions(env, key);
  if (!opts.baseUrl) return cfg.models.slice();
  const resolved = await resolveProviderKey(env, key);
  if (!resolved.key) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(buildModelsUrl(opts.baseUrl, cfg.url), {
      headers: { 'Authorization': 'Bearer ' + resolved.key },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) return [];
    const json = await res.json();
    const rows = Array.isArray(json && json.data) ? json.data
      : (Array.isArray(json && json.models) ? json.models : []);
    const ids = rows.map(m => (typeof m === 'string' ? m : (m && (m.id || m.name)))).filter(Boolean);
    const clean = [];
    for (const raw of ids) {
      const id = String(raw).trim();
      if (id.length > 80 || !/^[A-Za-z0-9][A-Za-z0-9._:\/-]*$/.test(id)) continue;
      if (NON_CHAT_MODEL_RE.test(id)) continue;
      if (clean.indexOf(id) === -1) clean.push(id);
    }
    return clean.sort().slice(0, 100);
  } catch (e) {
    clearTimeout(timer);
    console.error('[v-ing-ai-config] models fetch failed:', e && e.message);
    return [];
  }
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const hdrs = corsHeaders(request);
  if (!env.DB) return jsonResp({ error: 'Database not configured' }, 503, hdrs);
  if (!checkRateLimit(getClientIP(request)).allowed) {
    return jsonResp({ error: 'Too many requests' }, 429, hdrs);
  }
  if (!checkPassword(request, env)) return jsonResp({ error: 'Unauthorized' }, 403, hdrs);
  try {
    const sp = new URL(request.url).searchParams;
    const provider = normalizeProvider(sp.get('provider'));
    const status = await buildStatus(env, provider);
    if (sp.get('models') === '1') {
      status.models = await listProviderModels(env, provider);
    }
    return jsonResp(status, 200, hdrs);
  } catch (e) {
    console.error('[v-ing-ai-config] read failed:', e && e.message);
    return jsonResp({ error: 'Read failed' }, 500, hdrs);
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const hdrs = corsHeaders(request);
  if (!env.DB) return jsonResp({ error: 'Database not configured' }, 503, hdrs);
  if (!checkRateLimit(getClientIP(request)).allowed) {
    return jsonResp({ error: 'Too many requests' }, 429, hdrs);
  }
  if (!checkPassword(request, env)) return jsonResp({ error: 'Unauthorized' }, 403, hdrs);

  const declaredLength = Number(request.headers.get('content-length') || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    return jsonResp({ error: 'Payload too large' }, 413, hdrs);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResp({ error: 'Invalid JSON' }, 400, hdrs);
  }

  const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  const provider = normalizeProvider(body.provider);
  const cfg = providerConfig(provider);
  if (apiKey && (apiKey.length < MIN_KEY_CHARS || apiKey.length > MAX_KEY_CHARS || /\s/.test(apiKey))) {
    return jsonResp({ error: 'Invalid key' }, 400, hdrs);
  }
  const hasBaseUrl = body.baseUrl !== undefined;
  const baseUrl = hasBaseUrl && typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
  if (hasBaseUrl && baseUrl && !isValidBaseUrl(baseUrl)) {
    return jsonResp({ error: 'Invalid base URL' }, 400, hdrs);
  }
  const hasModel = body.model !== undefined;
  const model = hasModel && typeof body.model === 'string' ? body.model.trim() : '';
  if (hasModel && model && !isValidModelName(model)) {
    return jsonResp({ error: 'Invalid model' }, 400, hdrs);
  }
  if (!apiKey && !hasBaseUrl && !hasModel) {
    return jsonResp({ error: 'Nothing to update' }, 400, hdrs);
  }

  try {
    if (apiKey) await setSetting(env, cfg.setting, apiKey);
    if (hasBaseUrl) {
      if (baseUrl) await setSetting(env, cfg.baseUrlSetting, baseUrl);
      else await deleteSetting(env, cfg.baseUrlSetting);
    }
    if (hasModel) {
      if (model) await setSetting(env, cfg.modelSetting, model);
      else await deleteSetting(env, cfg.modelSetting);
    }
    const status = await buildStatus(env, provider);
    return jsonResp({ ok: true, ...status }, 200, hdrs);
  } catch (e) {
    console.error('[v-ing-ai-config] write failed:', e && e.message);
    return jsonResp({ error: 'Write failed' }, 500, hdrs);
  }
}

export async function onRequestDelete(context) {
  const { request, env } = context;
  const hdrs = corsHeaders(request);
  if (!env.DB) return jsonResp({ error: 'Database not configured' }, 503, hdrs);
  if (!checkRateLimit(getClientIP(request)).allowed) {
    return jsonResp({ error: 'Too many requests' }, 429, hdrs);
  }
  if (!checkPassword(request, env)) return jsonResp({ error: 'Unauthorized' }, 403, hdrs);

  try {
    const provider = normalizeProvider(new URL(request.url).searchParams.get('provider'));
    const cfg = providerConfig(provider);
    await deleteSetting(env, cfg.setting);
    await deleteSetting(env, cfg.baseUrlSetting);
    await deleteSetting(env, cfg.modelSetting);
    const status = await buildStatus(env, provider);
    return jsonResp({ ok: true, ...status }, 200, hdrs);
  } catch (e) {
    console.error('[v-ing-ai-config] delete failed:', e && e.message);
    return jsonResp({ error: 'Delete failed' }, 500, hdrs);
  }
}
