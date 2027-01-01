/**
 * Shared key/value settings helpers stored in D1 (env.DB).
 *
 * Used by the Vmi settings panel so the DeepSeek key can be replaced at
 * runtime without editing Cloudflare environment variables. The value never
 * leaves the server — the browser only ever receives a masked hint.
 */

const SETTINGS_TABLE = 'app_settings';
export const AI_KEY_SETTING = 'deepseek_api_key';
export const OPENAI_KEY_SETTING = 'openai_api_key';
export const DEEPSEEK_BASE_URL_SETTING = 'deepseek_base_url';
export const OPENAI_BASE_URL_SETTING = 'openai_base_url';
export const DEEPSEEK_MODEL_SETTING = 'deepseek_model';
export const OPENAI_MODEL_SETTING = 'openai_model';

// 对话服务商。两边都是 OpenAI 兼容接口，只有地址、Key 位置与模型白名单不同。
export const AI_PROVIDERS = {
  deepseek: {
    label: 'DeepSeek',
    setting: AI_KEY_SETTING,
    baseUrlSetting: DEEPSEEK_BASE_URL_SETTING,
    modelSetting: DEEPSEEK_MODEL_SETTING,
    envKey: 'DEEPSEEK_API_KEY',
    url: 'https://api.deepseek.com/chat/completions',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    // Per-request output budget. DeepSeek's current API defaults to 8K for
    // non-thinking models; 32K is a cost-guarded upper bound (official
    // capability is much higher and long answers are continued client-side).
    defaultMaxTokens: 8192,
    maxOutputTokens: 32768
  },
  openai: {
    label: 'GPT',
    setting: OPENAI_KEY_SETTING,
    baseUrlSetting: OPENAI_BASE_URL_SETTING,
    modelSetting: OPENAI_MODEL_SETTING,
    envKey: 'OPENAI_API_KEY',
    url: 'https://api.openai.com/v1/chat/completions',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o'],
    // gpt-4o-mini / gpt-4o officially support up to 16,384 output tokens.
    defaultMaxTokens: 8192,
    maxOutputTokens: 16384
  }
};

export function normalizeProvider(provider) {
  return provider === 'openai' ? 'openai' : 'deepseek';
}

export function providerConfig(provider) {
  return AI_PROVIDERS[normalizeProvider(provider)];
}

// Tencent Cloud TTS config. SecretId and SecretKey are stored separately so
// either half can be replaced without retyping the other.
export const TTS_SECRET_ID_SETTING = 'tencent_tts_secret_id';
export const TTS_SECRET_KEY_SETTING = 'tencent_tts_secret_key';
export const TTS_REGION_SETTING = 'tencent_tts_region';
export const TTS_VOICE_SETTING = 'tencent_tts_voice';

export const TTS_DEFAULT_REGION = 'ap-guangzhou';
export const TTS_DEFAULT_VOICE = 101001;

// TTS voice whitelist. Cost control: only 智瑜 (premium voice, covered by
// the 800 万字符 free pack). LLM / super-natural voices bill separately and
// are intentionally not offered — append entries here, the audition page
// and the settings dropdown to re-enable any of them.
export const TTS_VOICES = [
  { id: 101001, name: '智瑜', desc: '情感女声 · 温暖自然，最接近小爱' }
];

export const TTS_VOICE_IDS = TTS_VOICES.map(v => v.id);

export async function ensureSettingsTable(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS ${SETTINGS_TABLE} (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`
  ).run();
}

export async function getSetting(env, key) {
  try {
    await ensureSettingsTable(env);
    const row = await env.DB.prepare(
      `SELECT value, updated_at FROM ${SETTINGS_TABLE} WHERE key = ?`
    ).bind(key).first();
    if (!row) return null;
    return { value: row.value, updatedAt: row.updated_at };
  } catch (e) {
    console.error('[app-settings] read failed:', e && e.message);
    return null;
  }
}

export async function setSetting(env, key, value) {
  await ensureSettingsTable(env);
  await env.DB.prepare(
    `INSERT INTO ${SETTINGS_TABLE} (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(key, value, Date.now()).run();
}

export async function deleteSetting(env, key) {
  await ensureSettingsTable(env);
  await env.DB.prepare(`DELETE FROM ${SETTINGS_TABLE} WHERE key = ?`).bind(key).run();
}

// Custom key in D1 wins over the environment variable, so replacing a key
// takes effect immediately without a redeploy.
export async function resolveProviderKey(env, provider) {
  const key = normalizeProvider(provider);
  const cfg = AI_PROVIDERS[key];
  if (env.DB) {
    const stored = await getSetting(env, cfg.setting);
    if (stored && stored.value) {
      return { key: stored.value, source: 'custom', provider: key };
    }
  }
  if (env[cfg.envKey]) {
    return { key: env[cfg.envKey], source: 'env', provider: key };
  }
  return { key: '', source: 'none', provider: key };
}

// 兼容旧调用：不传 provider 时按 DeepSeek 处理。
export async function resolveApiKey(env, provider) {
  return resolveProviderKey(env, provider);
}

// 把用户填写的接口地址（Base URL）转成 chat/completions 地址：
//   https://xxx/v1            → https://xxx/v1/chat/completions
//   https://xxx/v1/chat/completions → 原样
//   https://xxx              → https://xxx/v1/chat/completions
// 留空则使用官方默认地址。
export function buildChatUrl(baseUrl, defaultUrl) {
  const b = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!b) return defaultUrl;
  if (/\/chat\/completions$/i.test(b)) return b;
  if (/\/v\d+$/i.test(b)) return b + '/chat/completions';
  return b + '/v1/chat/completions';
}

// 中转站（如 678API）的接口地址校验：仅允许 https 的公网域名，拒绝 localhost /
// 内网地址 / IP 字面量 / 带账号密码的 URL，避免被用作 SSRF 探测。
// 模型列表接口地址：由 Base URL（或官方默认 chat 地址）推导 /models 地址。
export function buildModelsUrl(baseUrl, defaultChatUrl) {
  let b = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!b) b = String(defaultChatUrl || '').replace(/\/chat\/completions$/i, '');
  b = b.replace(/\/chat\/completions$/i, '');
  if (/\/models$/i.test(b)) return b;
  if (/\/v\d+$/i.test(b)) return b + '/models';
  return b + '/v1/models';
}

export function isValidBaseUrl(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 200 || /\s/.test(s)) return false;
  let u;
  try { u = new URL(s); } catch (e) { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  const host = (u.hostname || '').toLowerCase();
  if (!host || host.indexOf('.') === -1) return false;
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
  // 纯 IPv4 / IPv6 字面量一律拒绝（中转站都用域名）
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.indexOf(':') >= 0) return false;
  return true;
}

export function isValidModelName(raw) {
  return /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,63}$/.test(String(raw || '').trim());
}

// 读取某服务商的自定义接口地址与模型（可选），并给出最终请求地址与模型。
export async function resolveProviderOptions(env, provider) {
  const key = normalizeProvider(provider);
  const cfg = AI_PROVIDERS[key];
  let baseUrl = '';
  let model = '';
  if (env.DB) {
    const rows = await Promise.all([
      getSetting(env, cfg.baseUrlSetting),
      getSetting(env, cfg.modelSetting)
    ]);
    if (rows[0] && rows[0].value) baseUrl = rows[0].value;
    if (rows[1] && rows[1].value) model = rows[1].value;
  }
  return {
    baseUrl,
    model,
    url: buildChatUrl(baseUrl, cfg.url),
    effectiveModel: model || cfg.defaultModel
  };
}

// Tencent Cloud TTS config. A pair stored in D1 wins over the environment;
// half a pair is discarded rather than mixed with the env pair, because a
// SecretId from one account never validates against another account's key.
export async function resolveVoiceConfig(env) {
  let secretId = '';
  let secretKey = '';
  let region = '';
  let voiceId = '';
  let source = 'env';
  let updatedAt = null;

  if (env.DB) {
    const rows = await Promise.all([
      getSetting(env, TTS_SECRET_ID_SETTING),
      getSetting(env, TTS_SECRET_KEY_SETTING),
      getSetting(env, TTS_REGION_SETTING),
      getSetting(env, TTS_VOICE_SETTING)
    ]);
    if (rows[0] && rows[0].value) {
      secretId = rows[0].value;
      source = 'custom';
      updatedAt = rows[0].updatedAt;
    }
    if (rows[1] && rows[1].value) secretKey = rows[1].value;
    if (rows[2] && rows[2].value) region = rows[2].value;
    if (rows[3] && rows[3].value) voiceId = rows[3].value;
    if ((secretId && !secretKey) || (!secretId && secretKey)) {
      secretId = '';
      secretKey = '';
    }
  }

  if (!secretId && env.TENCENT_TTS_SECRET_ID && env.TENCENT_TTS_SECRET_KEY) {
    secretId = env.TENCENT_TTS_SECRET_ID;
    secretKey = env.TENCENT_TTS_SECRET_KEY;
    source = 'env';
  }

  if (!region) region = env.TENCENT_TTS_REGION || TTS_DEFAULT_REGION;
  if (!voiceId) voiceId = env.TENCENT_TTS_VOICE || '';

  const parsed = parseInt(voiceId, 10);
  const voice = TTS_VOICE_IDS.includes(parsed) ? parsed : TTS_DEFAULT_VOICE;

  return {
    secretId,
    secretKey,
    region,
    voiceId: voice,
    source: (secretId && secretKey) ? source : 'none',
    updatedAt,
    hasKey: !!(secretId && secretKey)
  };
}
