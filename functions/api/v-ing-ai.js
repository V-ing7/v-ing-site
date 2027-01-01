/**
 * V-ing Site API — DeepSeek AI proxy (workspace assistant)
 * POST /api/v-ing-ai   — stream a DeepSeek chat completion
 *
 * SECURITY:
 *   - The DeepSeek key lives ONLY in the server environment
 *     (env.DEEPSEEK_API_KEY). It is never sent to the browser.
 *   - Requests must carry the workspace password in the X-Password header,
 *     verified with the same timing-safe comparison as /api/v-ing-verify.
 *     Unlocked-workspace users only.
 *   - Per-IP rate limiting, body size / message count / length caps.
 *   - Upstream errors are logged server-side and returned as generic text.
 *
 * LONG-TERM MEMORY:
 *   - Stored in D1 (env.DB), loaded into the system prompt on every turn.
 *   - New stable facts are distilled from user messages in the background
 *     via context.waitUntil, so streaming latency is unaffected.
 */

import {
  ensureMemoryTable,
  loadMemories,
  buildMemoryBlock,
  saveMemories
} from '../_lib/ai-memory.js';
import { normalizeProvider, providerConfig, resolveProviderKey, resolveProviderOptions } from '../_lib/app-settings.js';

const ALLOWED_ORIGINS = [
  'https://v-ing-site.pages.dev',
  'https://v-ing7.github.io',
  'http://localhost:3000',
  'http://127.0.0.1:3000'
];

const DEFAULT_SYSTEM_PROMPT =
  '你叫 Vmi，是「微影 V-ing」影视创作工作室的 AI 助手，负责协助创作计划、脚本、分镜、文案与日常影视制作问题。默认使用中文。' +
  '你和用户是熟识的朋友关系：说话自然、有温度，不客套，回答仍然简洁、具体、可执行。' +
  '如果对话里给出了长期记忆，那就是你本来就知道的事——在真正相关的时候像老朋友一样自然带出（例如「你上次说……」），不要逐条罗列、不要生硬复述；记忆里没有的事不要假装记得，可以直接问。';

// Interface-control tools. Definitions live on the server so the browser can
// only ask for a boolean flag — it cannot inject arbitrary tool schemas.
// Execution still happens client-side against a strict whitelist.
const DEFAULT_SYSTEM_PROMPT_WITH_TOOLS = DEFAULT_SYSTEM_PROMPT +
  ' 你还可以直接操作网站界面：切换页面、切换工作台标签、切换深浅主题、切换中英文、滚动页面，以及修改主播日报（更新拍摄/剪辑数量、修改主播名字、新增或删除主播）。' +
  '当用户的要求属于这些操作时，必须先调用对应的工具，再简短说明结果；不要在没有调用工具的情况下声称已经完成操作。' +
  '主播日报位于「工作台 → 日报」标签页，修改后会自动保存。' +
  '日报按月份独立存储（月份键为 YYYY-MM，每个月份有自己的主播名单与拍摄/剪辑数量），当前正在查看的年月、今天日期与已创建月份见下方页面状态的「当前日报月份」信息：' +
  '用 get_report_months 查看所有已创建月份与当前选中月份；用 create_report_month(year, month) 新建月份（自动继承上个月的主播名单与顺序，拍摄/剪辑数量初始化为 0；已存在的月份会被拒绝，不能覆盖历史）；' +
  '用 switch_report_month(year, month) 切换到指定年月的日报；用 copy_report_month(source, target, inheritCounts) 复制主播名单（source 可为 YYYY-MM，或 "prev" 表示当前选中月份的上一月；target 省略=当前选中月份；inheritCounts 默认 false 即数量归零）；' +
  'update_streamer 默认作用于当前选中的月份，也可传 month（YYYY-MM）指定其它可编辑月份；用 undo_report_change 撤销最近一次月份管理或日报数据修改（保留最近 10 次以上快照）。' +
  '用户说「帮我新建 1 月日报」「保留 12 月数据新建 1 月」「切换到上个月」「查看去年 12 月的数据」「复制上个月的主播名单，数据归零」这类请求时，根据页面状态里的今天日期换算具体年月并调用对应工具，不要只在聊天里答复。' +
  '你已联动「工作台 → 影视创作」的心智图（期数 → 环节节点 → 子任务，子任务带备注/脚本全文，修改自动同步云端）：' +
  '用 read_mindmap 读取现状（不传参看总览；传 phase 看某期；传 phase+node 看该环节所有子任务及备注全文；再传 item 看单个子任务）；' +
  '用 update_mindmap 新增/修改/删除期数、环节、子任务（action 支持 add_phase、update_phase、delete_phase、add_node、update_node、delete_node、add_item、update_item、delete_item，title 是新标题，note 是完整备注，phase 默认当前期）；' +
  '用 undo_mindmap_change 撤销最近一次对影视创作的修改。' +
  '用户让你写脚本、章节、分镜、拍摄地点、空镜头等「放进影视创作 / 写进脚本分镜 / 写进篇章 / 改某章备注」这类请求时，先 read_mindmap 看现状（注意保留已有内容的格式与原文），再 update_mindmap 写入，不要只在聊天里回复而不写入；写入后简短汇报改了什么。' +
  '另外，仅当用户明确要求清理缓存或刷新页面（如说「清理缓存」「清除缓存」「清缓存」「刷新缓存」「刷新页面」「加载最新版本」）时才调用 clear_cache 工具。用户说「更新一下」「更新数据」「保存」「修改内容」等普通请求时绝对不要调用 clear_cache——那会清缓存刷新页面，打断他正在做的事。';

const VIEWS = ['home', 'about', 'works', 'links', 'workspace', 'contact'];
const WS_TABS = ['plan', 'unified', 'storyboard', 'console', 'agent', 'card', 'settings'];
const VIEW_LABELS = {
  home: '首页', about: '关于', works: '作品', links: '联动', workspace: '工作台', contact: '联系'
};
const TAB_LABELS = {
  plan: '计划表', unified: '日报', storyboard: '影视创作', console: '指令', agent: '智能体', card: '名片',
  settings: '设置'
};

// Tell the model what the UI currently looks like so it does not fire a tool
// call for a state that is already in place.
function buildPageStateLine(state, toolsEnabled) {
  if (!toolsEnabled || !state || typeof state !== 'object') return '';
  const parts = [];
  if (VIEWS.includes(state.view)) parts.push('页面=' + (VIEW_LABELS[state.view] || state.view));
  if (WS_TABS.includes(state.tab)) parts.push('工作台标签=' + (TAB_LABELS[state.tab] || state.tab));
  if (state.theme === 'dark' || state.theme === 'light') parts.push('主题=' + (state.theme === 'dark' ? '深色' : '浅色'));
  if (state.lang === 'zh' || state.lang === 'en') parts.push('语言=' + (state.lang === 'zh' ? '中文' : '英文'));
  let line = '当前界面状态：' + parts.join('，') +
    '。如果用户要求的界面变化与当前状态已经一致，不要调用工具，直接简短说明即可。';
  if (state.report && typeof state.report === 'object') {
    const r = state.report;
    let rline = '\n当前日报月份：' + (r.label || r.key || '（未选择）') +
      (r.key ? '（' + r.key + '，' + (r.editable !== true ? '只读' : '可编辑') + '）' : '');
    if (r.today) rline += '；今天=' + r.today;
    if (Array.isArray(r.months)) rline += '；已创建月份：' + (r.months.length ? r.months.join('、') : '无');
    line += rline + '。';
  }
  if (state.streamers && typeof state.streamers === 'object') {
    const list = Object.entries(state.streamers)
      .map(([k, v]) => `${v.name || k}（拍摄 ${v.shoot ?? '?'} / 剪辑 ${v.edit ?? '?'}）`)
      .join('、');
    const rlabel = (state.report && state.report.label) ? state.report.label : '';
    line += '\n' + (rlabel ? rlabel + ' ' : '') + '主播日报：' + list + '。';
  }
  if (state.mindmap && typeof state.mindmap === 'object') {
    const mm = state.mindmap;
    const phases = Array.isArray(mm.phases) ? mm.phases : [];
    if (phases.length) {
      const parts = phases.map((p, i) => {
        const nm = (p && (p.name || p.centerTitle)) || ('第' + (i + 1) + '期');
        const ct = (p && p.centerTitle && p.centerTitle !== nm) ? '（选题：' + p.centerTitle + '）' : '';
        const nds = Array.isArray(p && p.nodes)
          ? p.nodes.map(n => (n && n.title) || '').filter(Boolean).join('、')
          : '';
        return (i + 1) + '.' + nm + ct + (nds ? '［环节：' + nds + '］' : '');
      });
      line += '\n当前影视创作（工作台 → 影视创作）：' +
        (mm.currentPhase ? '当前期=' + mm.currentPhase + '；' : '') +
        parts.join('；') + '。需要读某期/某环节/子任务全文时请调用 read_mindmap。';
    }
  }
  return line;
}

// Distils durable facts from what the user said. Runs out-of-band, after every
// turn, so the user never has to say "remember this".
const MEMORY_EXTRACT_PROMPT =
  '你是朋友之间的记忆整理器。从「最近用户消息」里挑出能让下次聊天自然接上的信息：怎么称呼用户、他最近的状态或情绪、正在做的事与项目进展、喜好和忌讳、约好的事或他托付的事，以及他明确要求记住的内容。' +
  '不要记录寒暄、天气、一次性数字、密码或证件号等敏感信息，也不要记录助手说过的话。' +
  '「已有记忆」里含义相同的不要重复输出；若新信息推翻了旧的，输出更新后的版本。' +
  '每条用第三人称陈述，像给朋友写的备注一样简短，不超过 60 字。' +
  'kind 取值：profile（身份/称呼）、preference（喜好与忌讳）、project（正在做的事）、moment（近况与情绪）、fact（其他）。' +
  '只输出 JSON：{"memories":[{"content":"...","kind":"profile|preference|project|moment|fact"}]}；没有可记的就输出 {"memories":[]}。';

const ALLOWED_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'navigate',
      description: '切换到网站的某个页面视图。',
      parameters: {
        type: 'object',
        properties: {
          view: { type: 'string', enum: VIEWS, description: '目标页面：home 首页、about 关于、works 作品、links 联动、workspace 工作台、contact 联系' }
        },
        required: ['view']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'workspace_tab',
      description: '在工作台中切换到某个标签页（会同时把页面切到工作台）。',
      parameters: {
        type: 'object',
        properties: {
          tab: { type: 'string', enum: WS_TABS, description: 'plan 计划表、unified 日报、storyboard 影视创作、console 指令、agent 智能体、card 名片、settings 设置' }
        },
        required: ['tab']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'set_theme',
      description: '切换网站的深浅色主题。',
      parameters: {
        type: 'object',
        properties: {
          theme: { type: 'string', enum: ['dark', 'light'], description: 'dark 深色，light 浅色' }
        },
        required: ['theme']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'set_language',
      description: '切换网站界面语言。',
      parameters: {
        type: 'object',
        properties: {
          lang: { type: 'string', enum: ['zh', 'en'], description: 'zh 中文，en 英文' }
        },
        required: ['lang']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'scroll_to',
      description: '在当前页面滚动到顶部或底部。',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', enum: ['top', 'bottom'], description: 'top 顶部，bottom 底部' }
        },
        required: ['target']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_streamer',
      description: '修改主播日报：更新某位主播的拍摄/剪辑数量、修改名字、新增或删除主播。默认修改当前选中的日报月份，可用 month 指定其它可编辑月份（YYYY-MM）。修改前会自动保存快照以便撤销。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['set_count', 'rename', 'add', 'remove'], description: 'set_count 修改数字；rename 修改名字；add 新增主播；remove 删除主播' },
          name: { type: 'string', description: '主播当前名字（add 时表示新主播名字）' },
          field: { type: 'string', enum: ['shoot', 'edit'], description: 'set_count 时指定 shoot 拍摄或 edit 剪辑' },
          value: { type: 'number', description: 'set_count 时的新数值' },
          newName: { type: 'string', description: 'rename 时指定新名字' },
          month: { type: 'string', description: '可选，目标月份 YYYY-MM（默认为当前选中月份）' }
        },
        required: ['action', 'name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'undo_streamer_change',
      description: '撤销最近一次 AI 对主播日报的修改（兼容旧名称，等价于 undo_report_change），最多可撤销 10 次以上。'
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_report_month',
      description: '为日报新建一个月份（year 年 month 月）。自动继承上个月的主播名单及排列顺序，拍摄/剪辑数量初始化为 0；完整保留历史月份的数据；已存在的月份会拒绝创建，不会覆盖。创建后会自动切换到新月份、实时刷新界面并同步云端。',
      parameters: {
        type: 'object',
        properties: {
          year: { type: 'number', description: '年份，如 2027（用户说「去年」时用当前年份减 1）' },
          month: { type: 'number', description: '月份 1-12' }
        },
        required: ['year', 'month']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'switch_report_month',
      description: '把日报切换到指定年月（该月份必须已存在，可先用 get_report_months 查询）；切换后自动加载该月份数据并实时刷新界面。',
      parameters: {
        type: 'object',
        properties: {
          year: { type: 'number', description: '年份，如 2026' },
          month: { type: 'number', description: '月份 1-12' }
        },
        required: ['year', 'month']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_report_months',
      description: '获取所有已创建的日报月份（含各月主播名单摘要、是否可编辑），并返回当前选中的月份与今天的日期。不需要参数。'
    }
  },
  {
    type: 'function',
    function: {
      name: 'copy_report_month',
      description: '复制指定月份的主播名单到目标月份（目标不存在会自动创建；目标已存在且可编辑则替换其主播名单）。可选择是否继承拍摄及剪辑数量（inheritCounts，默认 false 即数量归零）。',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: '来源月份：YYYY-MM，或 "prev" 表示当前选中月份的上一月，或 "current" 表示当前选中月份' },
          target: { type: 'string', description: '目标月份：YYYY-MM，或 "prev"/"next"；不传=当前选中的月份' },
          inheritCounts: { type: 'boolean', description: '是否保留拍摄/剪辑数量；true 继承原数量，false 归零（默认 false）' }
        },
        required: ['source']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'undo_report_change',
      description: '撤销最近一次对日报月份管理（新建/切换/复制月份）或主播日报数据的修改，保留最近 10 次以上快照。'
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_mindmap',
      description: '读取工作台「影视创作」心智图内容（期数 → 环节节点 → 子任务，含标题与备注/脚本全文）。不传参数返回总览；只传 phase 返回该期环节与子任务标题；传 phase+node 返回该环节下所有子任务及备注全文；再传 item 返回单个子任务全文。',
      parameters: {
        type: 'object',
        properties: {
          phase: { type: 'string', description: '期数：名称（如「第一期」或选题名）或序号（1 起）；不传=当前期/总览' },
          node: { type: 'string', description: '环节节点：名称（如「篇章」「脚本分镜」）或序号（1 起）' },
          item: { type: 'string', description: '子任务：标题（或其开头部分，如「第一章」）或序号（1 起）' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_mindmap',
      description: '修改工作台「影视创作」心智图（自动保存并同步云端）：新增/修改/删除期数、环节节点、子任务。修改前会自动记录快照，可用 undo_mindmap_change 撤销。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['add_phase', 'update_phase', 'delete_phase', 'add_node', 'update_node', 'delete_node', 'add_item', 'update_item', 'delete_item'],
            description: 'add_phase 新增一期；update_phase 改期数名/选题；delete_phase 删一期；add_node 加环节；update_node 改环节标题/备注；delete_node 删环节；add_item 加子任务；update_item 改子任务标题/备注；delete_item 删子任务'
          },
          phase: { type: 'string', description: '目标期数：名称或序号（1 起）；不传=当前期' },
          node: { type: 'string', description: '目标环节：名称或序号（1 起）；节点/子任务操作时必填' },
          item: { type: 'string', description: '目标子任务：标题（或其开头部分）或序号（1 起）；update_item/delete_item 时必填' },
          title: { type: 'string', description: '新建项的名称/标题，或 update 时的改后标题（期数名、环节名、子任务标题）' },
          note: { type: 'string', description: '写入的完整备注/脚本内容（支持多行 \n）；update 时传空字符串可清空备注' },
          centerTitle: { type: 'string', description: 'add_phase/update_phase 时该期中心选题标题' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'undo_mindmap_change',
      description: '撤销最近一次 AI 对「影视创作」心智图的修改，最多可撤销 10 次。'
    }
  },
  {
    type: 'function',
    function: {
      name: 'clear_cache',
      description: '清理浏览器缓存：注销所有 Service Worker、删除全部 Cache Storage，然后重新加载页面以获取最新版本。仅当用户明确说出「清理缓存」「清除缓存」「清缓存」「刷新缓存」「刷新页面」或「加载最新版本」这类字眼时才调用；「更新一下」「更新数据」「保存」「修改」等普通请求不属于本工具，严禁调用。调用后页面会刷新，所以不要在同一条回复里再安排其它操作。'
    }
  }
];

// --- Limits ---
const RATE_WINDOW = 60000;      // 60s window
const RATE_LIMIT = 12;          // 12 requests / minute / IP
const MAX_BODY_BYTES = 400000;  // ~400KB request body (supports UTF-8 long context)
const MAX_MESSAGES = 80;        // includes assistant tool_calls + tool results
const MAX_MESSAGE_CHARS = 12000;
const MAX_TOTAL_CHARS = 48000;
const MAX_TOOL_CALLS = 6;
const MAX_TOOL_ARGS_CHARS = 12000;

const rateStore = new Map();
const idempotencyStore = new Map();
const IDEMPOTENCY_TTL_MS = 120000;
const IDEMPOTENCY_MAX = 800;
// Wait for upstream response headers. Raised from 30s to 45s so slow
// reasoning/first-token relays are not cut off prematurely; still bounded.
const UPSTREAM_CONNECT_TIMEOUT_MS = 45000;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{6,80}$/;

function sanitizeLogText(v, maxLen) {
  let s = String(v == null ? '' : v);
  // Never log secrets / credentials / bearer tokens.
  s = s.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***');
  s = s.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***');
  s = s.replace(/[A-Za-z0-9._-]{24,}/g, function (m) {
    return /^[0-9a-f-]{24,}$/i.test(m) || /^[A-Za-z0-9_-]{32,}$/.test(m) ? '***' : m;
  });
  s = s.replace(/\s+/g, ' ').trim();
  return maxLen ? s.slice(0, maxLen) : s;
}

function logEvent(level, fields) {
  try {
    const entry = Object.assign({ ts: new Date().toISOString(), source: 'server' }, fields || {});
    const fn = level === 'error' ? console.error : (level === 'warn' ? console.warn : console.log);
    fn.call(console, '[v-ing-ai] ' + JSON.stringify(entry));
  } catch (e) {}
}

function makeRequestId() {
  return 'srv_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

function requestMeta(request) {
  const hid = request.headers.get('X-Request-Id') || '';
  const hsid = request.headers.get('X-Session-Id') || '';
  return {
    requestId: REQUEST_ID_RE.test(hid) ? hid : makeRequestId(),
    sessionId: REQUEST_ID_RE.test(hsid) ? hsid : 'anon'
  };
}

function pruneIdempotency(now) {
  for (const [k, ts] of idempotencyStore) {
    if (now - ts > IDEMPOTENCY_TTL_MS) idempotencyStore.delete(k);
  }
  while (idempotencyStore.size > IDEMPOTENCY_MAX) {
    const first = idempotencyStore.keys().next();
    if (first.done) break;
    idempotencyStore.delete(first.value);
  }
}

// Returns false when the same client requestId was already accepted recently.
function markRequestId(id, now) {
  pruneIdempotency(now);
  if (!id) return true;
  if (idempotencyStore.has(id)) return false;
  idempotencyStore.set(id, now);
  return true;
}

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allowOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Password, X-Request-Id, X-Session-Id',
    'Access-Control-Expose-Headers': 'X-Request-Id, X-Upstream-Status, Retry-After, X-Actual-Model, X-Max-Tokens, X-Continuation',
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
  return {
    allowed: record.count <= RATE_LIMIT,
    retryAfter: Math.ceil((RATE_WINDOW - (now - record.windowStart)) / 1000)
  };
}

// Timing-safe XOR comparison — identical to v-ing-verify.js so one password
// unlocks both the workspace UI and this API.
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

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Normalise + validate the client payload. Returns { messages, model, ... }
// or { error } describing why it was rejected.
function normalizePayload(body, cfg, modelOverride) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) {
    return { error: 'Invalid messages' };
  }
  if (body.messages.length === 0 || body.messages.length > MAX_MESSAGES) {
    return { error: 'Message count out of range' };
  }

  let totalChars = 0;
  const messages = [];
  for (const item of body.messages) {
    if (!item || typeof item !== 'object') return { error: 'Invalid message' };
    const role = item.role;

    // Tool result produced by the browser after executing a whitelisted action.
    if (role === 'tool') {
      if (typeof item.tool_call_id !== 'string' || !item.tool_call_id) {
        return { error: 'Invalid tool message' };
      }
      const content = typeof item.content === 'string' ? item.content : '';
      if (content.length > MAX_MESSAGE_CHARS) return { error: 'Message too long' };
      totalChars += content.length;
      messages.push({ role: 'tool', tool_call_id: item.tool_call_id, content });
      continue;
    }

    // Assistant turn that requested tools. Content may legitimately be empty.
    if (role === 'assistant' && Array.isArray(item.tool_calls) && item.tool_calls.length) {
      if (item.tool_calls.length > MAX_TOOL_CALLS) return { error: 'Too many tool calls' };
      const calls = [];
      for (const tc of item.tool_calls) {
        if (!tc || tc.type !== 'function' || !tc.function) return { error: 'Invalid tool call' };
        const name = tc.function.name;
        const args = typeof tc.function.arguments === 'string' ? tc.function.arguments : '{}';
        if (typeof name !== 'string' || !name || name.length > 64) return { error: 'Invalid tool call' };
        if (args.length > MAX_TOOL_ARGS_CHARS) return { error: 'Tool arguments too long' };
        calls.push({ id: String(tc.id || ''), type: 'function', function: { name, arguments: args } });
      }
      const content = typeof item.content === 'string' ? item.content : '';
      totalChars += content.length;
      messages.push({ role: 'assistant', content, tool_calls: calls });
      continue;
    }

    const content = item.content;
    if (role !== 'user' && role !== 'assistant' && role !== 'system') {
      return { error: 'Invalid role' };
    }
    if (typeof content !== 'string' || content.length === 0) {
      return { error: 'Invalid content' };
    }
    if (content.length > MAX_MESSAGE_CHARS) {
      return { error: 'Message too long' };
    }
    totalChars += content.length;
    messages.push({ role, content });
  }
  if (totalChars > MAX_TOTAL_CHARS) return { error: 'Conversation too long' };

  // Continuation / recovery requests must never execute tools or re-extract
  // memories: they only finish an already-started assistant reply.
  const continuation = body.continuation === true;
  const toolsEnabled = continuation ? false : body.tools_enabled === true;

  // Always keep a server-owned system prompt at the top unless the client
  // already supplied one.
  if (messages[0].role !== 'system') {
    let systemContent = toolsEnabled ? DEFAULT_SYSTEM_PROMPT_WITH_TOOLS : DEFAULT_SYSTEM_PROMPT;
    const stateLine = buildPageStateLine(body.page_state, toolsEnabled);
    if (stateLine) systemContent += '\n\n' + stateLine;
    messages.unshift({ role: 'system', content: systemContent });
  }

  const model = modelOverride || (cfg.models.includes(body.model) ? body.model : cfg.defaultModel);
  const maxTokensDefault = Number(cfg.defaultMaxTokens) > 0 ? Number(cfg.defaultMaxTokens) : 8192;
  const maxTokensLimit = Number(cfg.maxOutputTokens) > 0 ? Number(cfg.maxOutputTokens) : maxTokensDefault;
  return {
    messages,
    model,
    stream: true,
    toolsEnabled,
    continuation,
    skipMemoryExtract: continuation || body.skip_memory_extract === true,
    temperature: clampNumber(body.temperature, 0, 1.5, 1),
    max_tokens: clampNumber(body.max_tokens, 1, maxTokensLimit, maxTokensDefault)
  };
}

async function extractMemories(env, chatCfg, apiKey, userText, existingBlock, logCtx) {
  const base = Object.assign({ route: 'memory', requestId: (logCtx && logCtx.requestId) || '', sessionId: (logCtx && logCtx.sessionId) || '' }, {});
  try {
    const res = await fetch(chatCfg.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey
      },
      body: JSON.stringify({
        model: chatCfg.model,
        messages: [
          { role: 'system', content: MEMORY_EXTRACT_PROMPT },
          {
            role: 'user',
            content: '已有记忆：\n' + (existingBlock || '（无）') +
                     '\n\n最近用户消息：\n' + userText
          }
        ],
        stream: false,
        temperature: 0,
        max_tokens: 400,
        response_format: { type: 'json_object' }
      })
    });
    if (!res.ok) {
      logEvent('warn', Object.assign({}, base, { errorType: 'memory_upstream', apiStatus: res.status, errorMessage: 'memory extract upstream ' + res.status }));
      return;
    }
    const json = await res.json();
    const content = (json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content) || '';
    if (!content) return;
    const parsed = JSON.parse(content);
    const items = Array.isArray(parsed.memories) ? parsed.memories : [];
    if (items.length) await saveMemories(env, items.slice(0, 6), 'auto');
  } catch (e) {
    logEvent('warn', Object.assign({}, base, { errorType: 'memory_extract_failed', errorMessage: sanitizeLogText(e && e.message, 160) }));
  }
}

function sseError(message, status) {
  const payload = 'data: ' + JSON.stringify({ error: message }) + '\n\n' + 'data: [DONE]\n\n';
  return new Response(payload, {
    status: status || 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform'
    }
  });
}

export async function onRequestOptions(context) {
  return new Response(null, { status: 204, headers: corsHeaders(context.request) });
}

export async function onRequestGet(context) {
  return jsonResp({ error: 'Method not allowed' }, 405, corsHeaders(context.request));
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const hdrs = corsHeaders(request);
  const startedAt = Date.now();
  const meta = requestMeta(request);
  const logBase = {
    requestId: meta.requestId,
    sessionId: meta.sessionId,
    route: '/api/v-ing-ai',
    provider: null,
    model: null,
    upstreamStatus: null
  };

  function baseHeaders(extra) {
    return Object.assign({}, hdrs, { 'X-Request-Id': meta.requestId }, extra || {});
  }
  function finish(status, errorType, errorMessage, extra) {
    logEvent(status >= 400 ? 'error' : 'info', Object.assign({}, logBase, {
      apiStatus: status,
      durationMs: Date.now() - startedAt,
      errorType: errorType || null,
      errorMessage: sanitizeLogText(errorMessage || '', 200)
    }, extra || {}));
  }
  function jr(data, status, errorType, extraHeaders, logExtra) {
    finish(status, errorType, (data && (data.error || data.message)) || '', logExtra);
    var h = baseHeaders(extraHeaders);
    if (logExtra && logExtra.upstreamStatus != null) {
      h['X-Upstream-Status'] = String(logExtra.upstreamStatus);
    }
    return jsonResp(data, status, h);
  }

  const rl = checkRateLimit(getClientIP(request));
  if (!rl.allowed) {
    return jr(
      { error: 'Too many requests', retryAfter: rl.retryAfter },
      429,
      'rate_limited',
      { 'Retry-After': String(rl.retryAfter) }
    );
  }

  if (!checkPassword(request, env)) {
    return jr({ error: 'Unauthorized' }, 403, 'auth_failed');
  }

  const declaredLength = Number(request.headers.get('content-length') || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    return jr({ error: 'Payload too large' }, 413, 'payload_too_large');
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jr({ error: 'Invalid JSON' }, 400, 'invalid_json');
  }

  // Body requestId acts as a fallback when the header is missing.
  if ((!request.headers.get('X-Request-Id')) && body && typeof body.requestId === 'string' && REQUEST_ID_RE.test(body.requestId)) {
    meta.requestId = body.requestId;
    logBase.requestId = body.requestId;
  }

  // 服务商决定 Key 来源、上游地址与模型白名单（body.provider 由前端传入）
  const provider = normalizeProvider(body.provider);
  const cfg = providerConfig(provider);
  logBase.provider = provider;
  const resolvedKey = await resolveProviderKey(env, provider);
  if (!resolvedKey.key) {
    return jr({ error: 'AI not configured', provider }, 503, 'config_missing');
  }
  const apiKey = resolvedKey.key;

  // 自定义接口地址/模型（中转站）优先于官方默认；未配置时回退到官方地址与默认模型
  const providerOpts = await resolveProviderOptions(env, provider);
  const chatUrl = providerOpts.url;
  const chatModel = providerOpts.effectiveModel;
  logBase.model = chatModel || null;

  const payload = normalizePayload(body, cfg, providerOpts.model);
  if (payload.error) {
    return jr({ error: payload.error }, 400, 'bad_request');
  }
  logBase.model = payload.model || logBase.model;
  logBase.maxTokens = payload.max_tokens;
  logBase.continuation = payload.continuation === true;

  // Front-end requestId is unique per send/retry; a repeated id within the TTL
  // is treated as an accidental duplicate and never forwarded upstream.
  const now = Date.now();
  if (!markRequestId(meta.requestId, now)) {
    logEvent('warn', Object.assign({}, logBase, {
      apiStatus: 409, durationMs: Date.now() - startedAt,
      errorType: 'duplicate_request', errorMessage: 'duplicate requestId'
    }));
    return jsonResp({ error: 'Duplicate request' }, 409, baseHeaders());
  }

  // Load long-term memory into the system prompt. Failures are non-fatal:
  // the assistant still works, it just answers without stored context.
  let memoryBlock = '';
  if (env.DB && !payload.continuation) {
    try {
      await ensureMemoryTable(env);
      const rows = await loadMemories(env, 60);
      memoryBlock = buildMemoryBlock(rows);
    } catch (e) {
      logEvent('warn', Object.assign({}, logBase, {
        route: 'memory', errorType: 'memory_load_failed',
        errorMessage: sanitizeLogText(e && e.message, 160)
      }));
    }
  }
  if (memoryBlock && payload.messages[0] && payload.messages[0].role === 'system') {
    payload.messages[0].content += '\n\n' + memoryBlock;
  }

  let upstream;
  const upstreamController = new AbortController();
  const connectTimeoutMs = clampNumber(env.VMI_CONNECT_TIMEOUT_MS, 5000, 120000, UPSTREAM_CONNECT_TIMEOUT_MS);
  const upstreamTimer = setTimeout(function () {
    try { upstreamController.abort(); } catch (e) {}
  }, connectTimeoutMs);
  try {
    const upstreamBody = {
      model: payload.model,
      messages: payload.messages,
      stream: payload.stream,
      temperature: payload.temperature,
      max_tokens: payload.max_tokens
    };
    if (payload.toolsEnabled) {
      upstreamBody.tools = ALLOWED_TOOLS;
      upstreamBody.tool_choice = 'auto';
    }
    upstream = await fetch(chatUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey,
        'Accept': 'text/event-stream'
      },
      body: JSON.stringify(upstreamBody),
      signal: upstreamController.signal
    });
    clearTimeout(upstreamTimer);
  } catch (e) {
    clearTimeout(upstreamTimer);
    const aborted = e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')));
    if (aborted) {
      return jr({ error: 'Upstream timeout' }, 504, 'upstream_timeout');
    }
    logEvent('error', Object.assign({}, logBase, {
      apiStatus: 502, durationMs: Date.now() - startedAt,
      errorType: 'upstream_unreachable',
      errorMessage: sanitizeLogText(e && e.message, 160)
    }));
    return jsonResp({ error: 'Upstream unavailable' }, 502, baseHeaders());
  }

  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => '');
    let upstreamMsg = '';
    try {
      const j = JSON.parse(detail);
      const raw = (j && j.error && (j.error.message || j.error)) || (j && j.message) || '';
      upstreamMsg = typeof raw === 'string' ? raw : '';
    } catch (e) {}
    const logExtra = { upstreamStatus: upstream.status };

    // 401/403 means the stored key is invalid or revoked — surface it as a
    // configuration problem so the settings panel can be pointed at.
    if (upstream.status === 401 || upstream.status === 403) {
      return jr({ error: 'Invalid key' }, 503, 'invalid_key', null, { upstreamStatus: upstream.status });
    }
    // 识别中转站/官方返回的「模型不可用」类错误（如分组无渠道、模型不存在），
    // 只透传其中的 message 文本，便于在设置里定位模型或令牌分组问题。
    const modelIssue = /分组|无可用渠道|没有该模型|模型.{0,8}(不存在|不可用|无权限|未找到)|model.{0,20}(not found|not exist|no available|unavailable|not allowed|not supported|not permitted|does not exist)/i.test(upstreamMsg)
      || upstream.status === 404;
    if (modelIssue) {
      return jr(
        { error: 'Model unavailable', detail: sanitizeLogText(upstreamMsg, 160) },
        503, 'model_unavailable', null,
        { upstreamStatus: upstream.status, errorMessage: upstreamMsg }
      );
    }
    if (upstream.status === 429) {
      let retryAfter = Number(upstream.headers.get('retry-after') || 0);
      if (!Number.isFinite(retryAfter) || retryAfter < 1) retryAfter = 10;
      retryAfter = Math.min(120, Math.ceil(retryAfter));
      return jr(
        { error: 'Upstream busy', retryAfter },
        429, 'upstream_rate_limited',
        { 'Retry-After': String(retryAfter) },
        { upstreamStatus: upstream.status, errorMessage: upstreamMsg || 'upstream rate limited' }
      );
    }
    if (upstream.status === 408 || upstream.status === 504) {
      return jr({ error: 'Upstream timeout' }, 504, 'upstream_timeout', null,
        { upstreamStatus: upstream.status, errorMessage: upstreamMsg || 'upstream timeout' });
    }
    if (upstream.status === 400 || upstream.status === 413 || upstream.status === 422) {
      return jr(
        { error: 'Upstream rejected request', detail: sanitizeLogText(upstreamMsg, 160) },
        400, 'upstream_bad_request', null,
        { upstreamStatus: upstream.status, errorMessage: upstreamMsg || 'upstream rejected request' }
      );
    }
    // Do not leak upstream error bodies (may contain key/quota details).
    return jr({ error: 'Upstream error' }, 502, 'upstream_error', null,
      { upstreamStatus: upstream.status, errorMessage: upstreamMsg || ('upstream status ' + upstream.status) });
  }

  // Distil durable facts from this turn in the background. waitUntil keeps it
  // off the response path, so the stream is not delayed and a failure here
  // never affects the chat.
  if (!payload.skipMemoryExtract && env.DB && typeof context.waitUntil === 'function') {
    const recentUserText = payload.messages
      .filter(function (m) { return m.role === 'user'; })
      .slice(-4)
      .map(function (m) { return m.content; })
      .join('\n---\n')
      .slice(0, 2000);
    if (recentUserText) {
      context.waitUntil(extractMemories(
        env, { url: chatUrl, model: chatModel }, apiKey, recentUserText, memoryBlock,
        { requestId: meta.requestId, sessionId: meta.sessionId }
      ));
    }
  }

  finish(200, null, '', { upstreamStatus: upstream.status });

  // Pass the SSE stream through untouched; the browser parser handles it.
  return new Response(upstream.body, {
    status: 200,
    headers: Object.assign(baseHeaders(), {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Upstream-Status': String(upstream.status || 200),
      'X-Actual-Model': String(payload.model || ''),
      'X-Max-Tokens': String(payload.max_tokens || ''),
      'X-Continuation': payload.continuation ? '1' : '0'
    })
  });
}
