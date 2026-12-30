// QY Office Viewer - Automatic Chinese Conversation Title Service
// Event-driven Sidecar watcher using native fs.watch + local ConversationService RPC.
// Zero external dependencies; works cross-platform on Windows, macOS, and Linux.

import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

// ---------------------------------------------------------------------------
// Constants & Defaults
// ---------------------------------------------------------------------------
export const DEFAULT_PROTECTED_TERMS = [
  'Antigravity',
  'Qy Office Viewer',
  'qy-office-viewer',
  'Sidecar',
  'Magpie',
  'Codex CLI',
  'Codex',
  'Gemini',
  'Claude',
  'ChatGPT',
  'OpenAI',
  'DeepSeek',
  'Anthropic',
  'GitHub',
  'GitLab',
  'PowerShell',
  'LibreOffice',
  'CrossDesk',
  'Cloudflare',
  'JX3BOX',
  'Alt+Tab',
  'VS Code',
  'macOS',
  'Linux',
  'Docker',
  'Tauri',
  'Node.js',
  'TypeScript',
  'JavaScript',
  'Python',
  'Nginx',
  'MySQL',
  'Redis',
  'SQLite',
  'PostgreSQL',
  'WPS',
  'PDF.js',
  'SheetJS',
  'MCP',
  'BIOS',
  'UEFI',
  'DLSS',
  'CUDA',
  'RTX',
  'GPU',
  'CPU',
  'RAM',
  'SSD',
  'CLI',
  'SDK',
  'API',
  'SSH',
  'DNS',
  'CDN',
  'URL',
  'UUID',
  'JSON',
  'HTML',
  'CSS',
  'SQL',
  'GPT',
  'RAG',
  'LLM',
];

const UUID_PBTXT_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.pbtxt$/i;
const CJK_RE = /[\u4e00-\u9fff]/;
const WORKER_TAG = 'qy-zh-title-worker';
const WORKER_TITLE = '中文标题润色任务';
const MAX_STATE_RECORDS = 500;
const DEBOUNCE_MS = 1200;
const CATCHUP_WINDOW_MS = 15 * 60 * 1000;
const WATCH_ACTIVITY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_CATCHUP_ITEMS = 5;
const ANTIGRAVITY_BATCH_CHUNK_SIZE = 12;
const AGY_WORKER_MAX_TURNS = 25;
const AGY_WORKER_IDLE_MS = 20 * 60 * 1000;
const VALID_AGY_CLI_MODELS = new Set([
  'gemini-4-hydrogen-low',
  'gemini-helium-low',
  'gemini-4-carbon-low',
]);

export function createDefaultConfig() {
  return {
    enabled: true,
    provider: 'antigravity', // 'antigravity' | 'free' | 'llm'
    antigravityMode: 'agy_cli', // 'agy_cli' | 'desktop'
    agyCliModel: 'gemini-4-hydrogen-low',
    antigravityModel: 'flash_lite', // 'flash_lite' | 'flash' (for desktop mode)
    onlyWhenSummaryHasCjk: false,
    protectedTerms: [],
    llm: {
      protocol: 'openai', // 'openai' | 'gemini'
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: '',
    },
  };
}

function canStatPath(p) {
  if (!p) return false;
  if (existsSync(p)) return true;
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

export function findAgyCliExe(env = process.env, plat = process.platform) {
  const candidates = [];
  if (plat === 'win32') {
    const localAppData = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    candidates.push(join(localAppData, 'agy', 'bin', 'agy.exe'));
    const pathEntries = (env.PATH || env.Path || '').split(';').filter(Boolean);
    for (const dir of pathEntries) {
      candidates.push(join(dir, 'agy.exe'));
      candidates.push(join(dir, 'agy.cmd'));
    }
  } else {
    candidates.push(join(homedir(), '.local', 'bin', 'agy'));
    candidates.push('/usr/local/bin/agy');
    candidates.push('/opt/homebrew/bin/agy');
    const pathEntries = (env.PATH || '').split(':').filter(Boolean);
    for (const dir of pathEntries) {
      candidates.push(join(dir, 'agy'));
    }
  }

  for (const p of candidates) {
    if (canStatPath(p)) return p;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Pure Helpers (Exported for Unit Testing)
// ---------------------------------------------------------------------------

/**
 * Decodes protobuf text-format string escapes, including UTF-8 octal byte
 * sequences (e.g. \344\270\255 -> 中), \uXXXX, and standard C escapes.
 */
export function decodePbtxtString(escaped) {
  if (typeof escaped !== 'string' || !escaped) return '';
  const bytes = [];
  const pushUtf8 = (str) => {
    for (const b of Buffer.from(str, 'utf8')) {
      bytes.push(b);
    }
  };

  let i = 0;
  while (i < escaped.length) {
    const ch = escaped[i];
    if (ch !== '\\' || i + 1 >= escaped.length) {
      pushUtf8(ch);
      i += 1;
      continue;
    }

    const next = escaped[i + 1];
    // Octal byte escape: \000 .. \377
    if (next >= '0' && next <= '7') {
      const octMatch = escaped.slice(i + 1, i + 4).match(/^[0-7]{1,3}/);
      if (octMatch) {
        bytes.push(parseInt(octMatch[0], 8) & 0xff);
        i += 1 + octMatch[0].length;
        continue;
      }
    }

    // Hex byte escape: \xHH
    if (next === 'x' && i + 3 < escaped.length && /^[0-9a-fA-F]{2}$/.test(escaped.slice(i + 2, i + 4))) {
      bytes.push(parseInt(escaped.slice(i + 2, i + 4), 16));
      i += 4;
      continue;
    }

    // Unicode escape: \uXXXX
    if (next === 'u' && i + 5 < escaped.length && /^[0-9a-fA-F]{4}$/.test(escaped.slice(i + 2, i + 6))) {
      pushUtf8(String.fromCharCode(parseInt(escaped.slice(i + 2, i + 6), 16)));
      i += 6;
      continue;
    }

    switch (next) {
      case 'n': pushUtf8('\n'); break;
      case 'r': pushUtf8('\r'); break;
      case 't': pushUtf8('\t'); break;
      case '"': pushUtf8('"'); break;
      case "'": pushUtf8("'"); break;
      case '\\': pushUtf8('\\'); break;
      default: pushUtf8(next); break;
    }
    i += 2;
  }

  return Buffer.from(bytes).toString('utf8');
}

/**
 * Extracts `title: "..."` from an Antigravity annotations .pbtxt file.
 */
export function parsePbtxtTitle(rawContent) {
  if (typeof rawContent !== 'string' || !rawContent) return '';
  const match = rawContent.match(/(?:^|\s)title\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (!match) return '';
  return decodePbtxtString(match[1]).trim();
}

export function extractConversationIdFromFilename(filename) {
  if (typeof filename !== 'string') return null;
  const m = filename.trim().match(UUID_PBTXT_RE);
  return m ? m[1] : null;
}

export function containsCjk(text) {
  return typeof text === 'string' && CJK_RE.test(text);
}

/**
 * Decides whether a conversation title is an English (non-CJK) title worth
 * translating into Chinese.
 */
export function shouldTranslateTitle(title, { summary = '', onlyWhenSummaryHasCjk = false } = {}) {
  const trimmed = String(title || '').trim();
  if (!trimmed) return false;
  if (containsCjk(trimmed)) return false;

  // Skip pure URLs, file paths, UUIDs, version strings, or pure code identifiers
  if (/^https?:\/\/\S+$/i.test(trimmed)) return false;
  if (/^(?:[A-Za-z]:\\|\/)[^\s]*$/.test(trimmed)) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) return false;
  if (/^v?\d+(?:\.\d+)+(?:[-+][A-Za-z0-9._-]+)?$/i.test(trimmed)) return false;

  // Must look like natural English words (not a single short acronym like "API" or "TODO")
  const words = trimmed.match(/[A-Za-z]{2,}/g) || [];
  if (words.length === 0) return false;
  if (words.length === 1) {
    const w = words[0];
    if (w.length < 5 || w === w.toUpperCase()) return false;
  }

  if (onlyWhenSummaryHasCjk && !containsCjk(summary)) {
    return false;
  }

  return true;
}

export function isTopLevelConversation(conv) {
  if (!conv || !conv.id) return false;
  const meta = conv.metadata || {};
  if (meta.parentConversationId && meta.parentConversationId !== '') return false;
  if (meta.rootConversationId && meta.rootConversationId !== conv.id) return false;
  return true;
}

export function isWorkerConversation(conv) {
  if (!conv) return false;
  const metaTags = Array.isArray(conv.metadata?.tags) ? conv.metadata.tags : [];
  const annTags = Array.isArray(conv.annotations?.tags) ? conv.annotations.tags : [];
  return metaTags.includes(WORKER_TAG) || annTags.includes(WORKER_TAG);
}

export function extractJsonObjectFromText(rawText) {
  if (typeof rawText !== 'string') return null;
  const stripped = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    const direct = JSON.parse(stripped);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct;
    }
  } catch {
    // try substring extraction below
  }

  const firstBrace = stripped.indexOf('{');
  const lastBrace = stripped.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(stripped.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function normalizeProtectedTerms(customTerms = []) {
  const rawList = Array.isArray(customTerms)
    ? customTerms
    : String(customTerms || '').split(/[,，\r\n]+/);

  const seen = new Set();
  const merged = [];
  for (const item of [...DEFAULT_PROTECTED_TERMS, ...rawList]) {
    const clean = String(item || '').trim();
    if (!clean || clean.length < 2) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(clean);
  }
  merged.sort((a, b) => b.length - a.length);
  return merged;
}

export function protectTerms(text, terms) {
  const replacements = [];
  let out = String(text || '');
  for (const term of terms) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi');
    out = out.replace(re, (matched) => {
      const idx = replacements.length;
      replacements.push(matched);
      return `ZQTERM${idx}ZQ`;
    });
  }
  return { text: out, replacements };
}

export function restoreTerms(text, replacements) {
  let out = String(text || '');
  replacements.forEach((orig, idx) => {
    const re = new RegExp(`ZQTERM\\s*${idx}\\s*ZQ`, 'gi');
    out = out.replace(re, orig);
  });
  return out;
}

export function cleanTranslatedTitle(raw) {
  if (typeof raw !== 'string') return '';
  let out = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) || '';

  out = out
    .replace(/^(?:标题|中文标题|Title)\s*[:：]\s*/i, '')
    .replace(/^[\s"'`“”‘’《》【】\[\]\*]+/, '')
    .replace(/[\s"'`“”‘’《》【】\[\]\*。．.]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (out.length > 48) {
    out = out.slice(0, 48).trim();
  }
  return out;
}

export function maskApiKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 8) return `${s.slice(0, 2)}***`;
  return `${s.slice(0, 4)}***${s.slice(-4)}`;
}

// ---------------------------------------------------------------------------
// Direct Loopback Client for Antigravity ConversationService
// Uses node:http directly so system HTTP_PROXY never intercepts loopback calls.
// ---------------------------------------------------------------------------
export function parseLsAddress(rawAddress) {
  const raw = String(rawAddress || '').trim();
  if (!raw) return null;
  try {
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    const u = new URL(withScheme);
    return {
      hostname: u.hostname || '127.0.0.1',
      port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
    };
  } catch {
    return null;
  }
}

export function callConversationService(method, payload = {}, {
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS,
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN,
  timeoutMs = 8000,
} = {}) {
  return new Promise((resolveCall, rejectCall) => {
    const addr = parseLsAddress(lsAddress);
    if (!addr || !csrfToken) {
      rejectCall(new Error('缺少 Antigravity 本地接口凭据（ANTIGRAVITY_LS_ADDRESS / CSRF）'));
      return;
    }

    const bodyStr = JSON.stringify(payload);
    const req = http.request(
      {
        hostname: addr.hostname,
        port: addr.port,
        path: `/product.v1.ConversationService/${method}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr, 'utf8'),
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            rejectCall(new Error(`ConversationService.${method} HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
            return;
          }
          try {
            resolveCall(text ? JSON.parse(text) : {});
          } catch (err) {
            rejectCall(new Error(`ConversationService.${method} JSON 解析失败: ${err.message}`));
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`ConversationService.${method} 请求超时（${timeoutMs}ms）`));
    });
    req.on('error', (err) => rejectCall(err));
    req.end(bodyStr);
  });
}

// ---------------------------------------------------------------------------
// Translation Providers (Free Dual-Fallback + Optional LLM Contextual Polish)
// ---------------------------------------------------------------------------
async function translateWithGoogleGtx(text, timeoutMs = 6000) {
  const url =
    'https://translate.googleapis.com/translate_a/single' +
    `?client=gtx&sl=auto&tl=zh-CN&dt=t&q=${encodeURIComponent(text)}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`Google GTX HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('Google GTX 返回格式异常');
  }
  return data[0].map((seg) => (Array.isArray(seg) ? seg[0] : '')).join('');
}

async function translateWithMyMemory(text, timeoutMs = 6000) {
  const url =
    'https://api.mymemory.translated.net/get' +
    `?q=${encodeURIComponent(text)}&langpair=en|zh-CN`;
  const res = await fetch(url, {
    method: 'GET',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`MyMemory HTTP ${res.status}`);
  }
  const data = await res.json();
  const translated = data?.responseData?.translatedText || '';
  if (!translated || /MYMEMORY WARNING/i.test(translated)) {
    throw new Error('MyMemory 不可用或触发额度限制');
  }
  return translated;
}

async function translateFree(title, protectedTermsList) {
  const { text: maskedText, replacements } = protectTerms(title, protectedTermsList);
  const errors = [];

  for (const [providerName, fn] of [
    ['free-google', translateWithGoogleGtx],
    ['free-mymemory', translateWithMyMemory],
  ]) {
    try {
      const raw = await fn(maskedText);
      const restored = restoreTerms(raw, replacements);
      const cleaned = cleanTranslatedTitle(restored);
      if (cleaned && containsCjk(cleaned)) {
        return { title: cleaned, provider: providerName };
      }
      errors.push(`${providerName}: 译文不含中文`);
    } catch (err) {
      errors.push(`${providerName}: ${err.message}`);
    }
  }

  throw new Error(`免 Key 翻译均失败（${errors.join('；')}）`);
}

function isLocalUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  } catch {
    return false;
  }
}

function buildLlmPrompt(englishTitle, summary) {
  const cleanSummary = String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const lines = [
    '请把下面这个 AI 对话的英文标题改写为一个精炼、地道的简体中文会话标题（6~18个字）。',
    '要求：',
    '1. 保留软件名、产品名、技术缩写等专有名词原文（如 Antigravity、WPS、Codex、GitHub、BIOS 等）；',
    '2. 若下方提供了用户首句，请结合首句语境使用最贴切的中文表达；',
    '3. 只输出最终中文标题本身，不要带引号、书名号、前缀或任何解释。',
    '',
    `英文标题：${englishTitle}`,
  ];
  if (cleanSummary) {
    lines.push(`用户首句：${cleanSummary}`);
  }
  return lines.join('\n');
}

async function translateWithLlm(englishTitle, summary, llmConfig, timeoutMs = 10000) {
  const protocol = llmConfig?.protocol === 'gemini' ? 'gemini' : 'openai';
  const apiKey = String(llmConfig?.apiKey || '').trim();
  const baseUrl = String(llmConfig?.baseUrl || '').trim().replace(/\/+$/, '');
  const model = String(llmConfig?.model || '').trim();

  if (protocol === 'gemini') {
    if (!apiKey) throw new Error('未填写 Gemini API Key');
    const root = baseUrl || 'https://generativelanguage.googleapis.com/v1beta';
    const targetModel = model || 'gemini-2.5-flash-lite';
    const url = `${root}/models/${encodeURIComponent(targetModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: buildLlmPrompt(englishTitle, summary) }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 64,
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 140)}`);
    }
    const data = await res.json();
    const raw = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
    const cleaned = cleanTranslatedTitle(raw);
    if (!cleaned || !containsCjk(cleaned)) {
      throw new Error('Gemini 返回标题不含中文');
    }
    return { title: cleaned, provider: `llm-gemini:${targetModel}` };
  }

  // OpenAI-compatible protocol (DeepSeek / SiliconFlow / OpenRouter / Ollama / etc.)
  const root = baseUrl || 'https://api.deepseek.com/v1';
  const targetModel = model || 'deepseek-chat';
  if (!apiKey && !isLocalUrl(root)) {
    throw new Error('未填写模型 API Key');
  }
  const url = root.endsWith('/chat/completions') ? root : `${root}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: targetModel,
      temperature: 0.2,
      max_tokens: 64,
      messages: [
        { role: 'system', content: '你是专业中文技术编辑，只输出精炼简体中文会话标题，不输出多余内容。' },
        { role: 'user', content: buildLlmPrompt(englishTitle, summary) },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`LLM HTTP ${res.status}: ${errText.slice(0, 140)}`);
  }
  const data = await res.json();
  const raw = data?.choices?.[0]?.message?.content || '';
  const cleaned = cleanTranslatedTitle(raw);
  if (!cleaned || !containsCjk(cleaned)) {
    throw new Error('模型返回标题不含中文');
  }
  return { title: cleaned, provider: `llm-openai:${targetModel}` };
}

// ---------------------------------------------------------------------------
// Antigravity Built-in Light Model Provider (Zero External API Key)
// Creates an ephemeral worker conversation in Sidecar's isolated project,
// reads the single-turn reply, and immediately deletes it.
// ---------------------------------------------------------------------------
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildAntigravityBatchPrompt(items) {
  const payload = items.map((item) => ({
    id: item.id,
    title: String(item.title || '').trim(),
    summary: String(item.summary || '').replace(/\s+/g, ' ').trim().slice(0, 160),
  }));

  return [
    '你是会话标题中文润色助手。禁止调用任何工具、禁止读文件、禁止联网搜索，直接回答。',
    '请根据下方每条会话的英文原标题（title）和用户首句（summary），分别生成一个精炼自然的简体中文标题：',
    '1. 长度控制在 6~15 个字（最多不超过 18 字），贴合真实意图，不要硬凑“排查与解析”“讨论与分析”等冗长后缀；',
    '2. 保留必要的产品名、软件名与技术缩写原文（如 Antigravity、WPS、Alt+Tab、Codex、BIOS、GitHub 等）；',
    '3. 严格只输出一个 JSON 对象，键为对应 id，值为中文标题，不要输出 Markdown 代码块或任何解释。',
    '',
    JSON.stringify(payload, null, 2),
  ].join('\n');
}

async function readLastPlannerTextFromTranscript(transcriptPath, retries = 8, delayMs = 150) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const raw = await readFile(transcriptPath, 'utf8');
      const lines = raw.split(/\r?\n/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const entry = JSON.parse(lines[i]);
          if (entry?.type === 'PLANNER_RESPONSE') {
            const text = entry.content || entry.response || '';
            if (typeof text === 'string' && text.trim()) {
              return text.trim();
            }
          }
        } catch {
          // ignore malformed partial line
        }
      }
    } catch {
      // file not flushed yet
    }
    if (attempt + 1 < retries) {
      await sleep(delayMs);
    }
  }
  return '';
}

export async function translateItemsWithAntigravity(items, {
  model = 'flash_lite',
  lsOptions = {},
  appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity'),
  projectId = '',
  activeWorkerIds = null,
  timeoutMs = 25000,
} = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return { map: new Map(), provider: `antigravity:${model}` };
  }

  const targetModel = model === 'flash' ? 'flash' : 'flash_lite';
  const createBody = {
    title: WORKER_TITLE,
    model: targetModel,
    tags: [WORKER_TAG],
    prompt: [{ text: buildAntigravityBatchPrompt(items) }],
  };
  if (projectId) {
    createBody.projectId = projectId;
  }

  const created = await callConversationService('CreateConversation', createBody, {
    ...lsOptions,
    timeoutMs: 12000,
  });
  const workerId = created?.conversation?.id;
  if (!workerId) {
    throw new Error('Antigravity CreateConversation 未返回会话 ID');
  }

  if (activeWorkerIds) activeWorkerIds.add(workerId);

  try {
    // Note: Do NOT archive while running — Antigravity cancels active model execution
    // when a running conversation is archived. The worker lives inside Sidecar's isolated
    // project and is deleted immediately in `finally`.
    const transcriptPath = join(appDataDir, 'brain', workerId, '.system_generated', 'logs', 'transcript.jsonl');
    const deadline = Date.now() + timeoutMs;
    let seenRunning = created?.conversation?.state?.runState === 'RUN_STATE_RUNNING';
    let idleStreak = 0;
    let replyText = '';

    while (Date.now() < deadline) {
      await sleep(400);

      // Check transcript directly first so we catch fast completions even if
      // RUN_STATE_RUNNING finished between two polls.
      replyText = await readLastPlannerTextFromTranscript(transcriptPath, 1, 0);
      const conv = await callConversationService(
        'GetConversation',
        { conversationId: workerId },
        { ...lsOptions, timeoutMs: 6000 }
      );
      const runState = conv?.state?.runState || '';

      if (runState === 'RUN_STATE_RUNNING') {
        seenRunning = true;
        idleStreak = 0;
        continue;
      }

      if (runState === 'RUN_STATE_IDLE') {
        if (replyText) {
          break;
        }
        idleStreak += 1;
        // If we already observed RUNNING and returned to IDLE, allow a couple ticks for transcript flush
        if (seenRunning && idleStreak >= 4) {
          break;
        }
        // If it never left IDLE after ~6s, give up instead of waiting full timeout
        if (!seenRunning && idleStreak >= 15) {
          break;
        }
      }
    }

    if (!replyText) {
      replyText = await readLastPlannerTextFromTranscript(transcriptPath, 6, 150);
    }
    if (!replyText) {
      throw new Error('未读取到 Antigravity 内置模型输出');
    }

    const resultMap = new Map();
    const parsedJson = extractJsonObjectFromText(replyText);

    if (parsedJson) {
      for (const item of items) {
        const rawVal = parsedJson[item.id];
        if (typeof rawVal === 'string') {
          const cleaned = cleanTranslatedTitle(rawVal);
          if (cleaned && containsCjk(cleaned)) {
            resultMap.set(item.id, cleaned);
          }
        }
      }
    } else if (items.length === 1) {
      // Graceful fallback if single-item output was plain text instead of JSON
      const cleaned = cleanTranslatedTitle(replyText);
      if (cleaned && containsCjk(cleaned)) {
        resultMap.set(items[0].id, cleaned);
      }
    }

    if (resultMap.size === 0) {
      throw new Error('Antigravity 内置模型返回格式无法解析为中文标题');
    }

    return {
      map: resultMap,
      provider: `antigravity:${targetModel}`,
    };
  } finally {
    try {
      await callConversationService('DeleteConversation', { conversationId: workerId }, {
        ...lsOptions,
        timeoutMs: 6000,
      });
    } catch (delErr) {
      console.warn(`[zh-title] 清理临时翻译会话 ${workerId.slice(0, 8)} 失败:`, delErr.message);
    }
    if (activeWorkerIds) {
      const cleanupTimer = setTimeout(() => activeWorkerIds.delete(workerId), 2500);
      if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();
    }
  }
}

// ---------------------------------------------------------------------------
// Persistent Headless Antigravity CLI Worker (`agy --input-format stream-json`)
// Runs completely outside the Desktop App UI (0 desktop notifications, 0 sidebar
// clutter) and stays warm across turns to skip cold startup & hit prompt cache.
// ---------------------------------------------------------------------------
export class AgyStreamWorker {
  constructor({ cwdDir }) {
    this.cwdDir = cwdDir;
    this.child = null;
    this.rl = null;
    this.model = null;
    this.turnCount = 0;
    this.pending = null;
    this.idleTimer = null;
    this.queue = Promise.resolve();
    this.lastStderr = '';
    this.exitHookRegistered = false;
  }

  isRunning() {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null);
  }

  #clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  #touchIdleTimer() {
    this.#clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.stop();
    }, AGY_WORKER_IDLE_MS);
    if (typeof this.idleTimer.unref === 'function') {
      this.idleTimer.unref();
    }
  }

  stop() {
    this.#clearIdleTimer();
    if (this.pending) {
      const { reject, timer } = this.pending;
      clearTimeout(timer);
      this.pending = null;
      reject(new Error('agy CLI 常驻进程已停止'));
    }
    if (this.rl) {
      try {
        this.rl.close();
      } catch {
        // ignore
      }
      this.rl = null;
    }
    if (this.child) {
      const proc = this.child;
      this.child = null;
      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
    this.model = null;
    this.turnCount = 0;
  }

  #ensureStarted(model) {
    if (this.isRunning() && this.model === model && this.turnCount < AGY_WORKER_MAX_TURNS) {
      return;
    }

    this.stop();

    const agyExe = findAgyCliExe();
    if (!agyExe) {
      throw new Error('未检测到 agy CLI（请先安装 Antigravity CLI 或切换运行方式）');
    }

    if (!existsSync(this.cwdDir)) {
      mkdirSync(this.cwdDir, { recursive: true });
    }

    const args = [
      '--no-server',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--model', model,
    ];

    const child = spawn(agyExe, args, {
      cwd: this.cwdDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.child = child;
    this.model = model;
    this.turnCount = 0;
    this.lastStderr = '';

    if (!this.exitHookRegistered) {
      this.exitHookRegistered = true;
      process.once('exit', () => this.stop());
    }

    child.stderr?.on('data', (chunk) => {
      const s = chunk.toString('utf8').trim();
      if (s) {
        this.lastStderr = s.slice(-400);
      }
    });

    child.stdin?.on('error', () => {
      // handled via exit / pending rejection
    });

    const rl = createInterface({ input: child.stdout });
    this.rl = rl;

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const ev = JSON.parse(trimmed);
        if (ev?.event === 'result' && this.pending) {
          const { resolve, reject, timer } = this.pending;
          clearTimeout(timer);
          this.pending = null;
          if (ev.result?.status === 'SUCCESS') {
            resolve(ev.result);
          } else {
            reject(new Error(ev.result?.error || `agy CLI 返回异常状态: ${ev.result?.status || 'UNKNOWN'}`));
          }
        }
      } catch {
        // ignore non-JSON diagnostic lines
      }
    });

    const handleProcEnd = (reason) => {
      if (this.child === child) {
        this.child = null;
        this.model = null;
        this.turnCount = 0;
      }
      if (this.pending) {
        const { reject, timer } = this.pending;
        clearTimeout(timer);
        this.pending = null;
        reject(new Error(this.lastStderr || reason));
      }
    };

    child.on('error', (err) => handleProcEnd(`agy CLI 启动失败: ${err.message}`));
    child.on('close', (code) => handleProcEnd(`agy CLI 提前退出 (code=${code})`));
  }

  #sendTurn(content, { model, timeoutMs }) {
    return new Promise((resolve, reject) => {
      try {
        this.#ensureStarted(model);
      } catch (err) {
        reject(err);
        return;
      }

      const timer = setTimeout(() => {
        if (this.pending) {
          this.pending = null;
        }
        this.stop();
        reject(new Error(`agy CLI 响应超时（${Math.round(timeoutMs / 1000)}s）`));
      }, timeoutMs);

      this.pending = { resolve, reject, timer };
      this.turnCount += 1;
      this.#touchIdleTimer();

      try {
        const payload = JSON.stringify({ event: 'user', message: { content } }) + '\n';
        this.child.stdin.write(payload, 'utf8');
      } catch (err) {
        clearTimeout(timer);
        this.pending = null;
        this.stop();
        reject(err);
      }
    });
  }

  async translateItems(items, { model = 'gemini-4-hydrogen-low', timeoutMs = 35000 } = {}) {
    if (!Array.isArray(items) || items.length === 0) {
      return { map: new Map(), provider: `agy-cli:${model}` };
    }

    const targetModel = VALID_AGY_CLI_MODELS.has(model) ? model : 'gemini-4-hydrogen-low';
    const runTask = async () => {
      const isWarm = this.isRunning() && this.model === targetModel && this.turnCount > 0 && this.turnCount < AGY_WORKER_MAX_TURNS;
      const payloadJson = JSON.stringify(
        items.map((item) => ({
          id: item.id,
          title: String(item.title || '').trim(),
          summary: String(item.summary || '').replace(/\s+/g, ' ').trim().slice(0, 160),
        }))
      );
      const prompt = isWarm
        ? `继续按同样规则，禁止调用任何工具，严格只输出纯 JSON 对象（键为 id，值为 6~15 字地道简体中文标题）：\n${payloadJson}`
        : buildAntigravityBatchPrompt(items);

      const res = await this.#sendTurn(prompt, { model: targetModel, timeoutMs });
      const replyText = String(res?.response || '').trim();
      if (!replyText) {
        throw new Error('agy CLI 未返回文本内容');
      }

      const resultMap = new Map();
      const parsedJson = extractJsonObjectFromText(replyText);

      if (parsedJson) {
        for (const item of items) {
          const rawVal = parsedJson[item.id];
          if (typeof rawVal === 'string') {
            const cleaned = cleanTranslatedTitle(rawVal);
            if (cleaned && containsCjk(cleaned)) {
              resultMap.set(item.id, cleaned);
            }
          }
        }
      } else if (items.length === 1) {
        const cleaned = cleanTranslatedTitle(replyText);
        if (cleaned && containsCjk(cleaned)) {
          resultMap.set(items[0].id, cleaned);
        }
      }

      if (resultMap.size === 0) {
        throw new Error('agy CLI 输出无法解析为中文标题');
      }

      return {
        map: resultMap,
        provider: `agy-cli:${targetModel}`,
        warm: isWarm,
        cacheReadTokens: res?.usage?.cache_read_tokens ?? 0,
      };
    };

    const next = this.queue.then(runTask, runTask);
    this.queue = next.catch(() => {});
    return next;
  }
}

export async function translateTitle(englishTitle, {
  summary = '',
  config = createDefaultConfig(),
  antigravityCtx = null,
} = {}) {
  const protectedTerms = normalizeProtectedTerms(config?.protectedTerms);

  if (config?.provider === 'antigravity') {
    const mode = config.antigravityMode === 'desktop' ? 'desktop' : 'agy_cli';

    if (mode === 'agy_cli' && antigravityCtx?.agyWorker) {
      try {
        const { map, provider } = await antigravityCtx.agyWorker.translateItems(
          [{ id: '0', title: englishTitle, summary }],
          { model: config.agyCliModel || 'gemini-4-hydrogen-low', timeoutMs: 30000 }
        );
        const translated = map.get('0');
        if (translated) {
          return { title: translated, provider };
        }
        throw new Error('agy CLI 未返回有效中文标题');
      } catch (cliErr) {
        console.warn(`[zh-title] agy CLI 常驻无头润色失败，自动降级至免 Key 翻译: ${cliErr.message}`);
        const fallback = await translateFree(englishTitle, protectedTerms);
        return {
          ...fallback,
          provider: `${fallback.provider} (降级)`,
          fallbackReason: cliErr.message,
        };
      }
    }

    if (mode === 'desktop' && antigravityCtx?.hasCredentials) {
      try {
        const { map, provider } = await translateItemsWithAntigravity(
          [{ id: '0', title: englishTitle, summary }],
          {
            model: config.antigravityModel || 'flash_lite',
            lsOptions: antigravityCtx.lsOptions,
            appDataDir: antigravityCtx.appDataDir,
            projectId: antigravityCtx.projectId,
            activeWorkerIds: antigravityCtx.activeWorkerIds,
          }
        );
        const translated = map.get('0');
        if (translated) {
          return { title: translated, provider };
        }
        throw new Error('内置模型未返回有效中文标题');
      } catch (agErr) {
        console.warn(`[zh-title] Antigravity 桌面内置模型失败，自动降级至免 Key 翻译: ${agErr.message}`);
        const fallback = await translateFree(englishTitle, protectedTerms);
        return {
          ...fallback,
          provider: `${fallback.provider} (降级)`,
          fallbackReason: agErr.message,
        };
      }
    }

    const fallback = await translateFree(englishTitle, protectedTerms);
    return {
      ...fallback,
      provider: `${fallback.provider} (降级)`,
      fallbackReason: mode === 'agy_cli' ? '未检测到 agy CLI' : '缺少 Antigravity 本地接口凭据',
    };
  }

  if (config?.provider === 'llm') {
    try {
      return await translateWithLlm(englishTitle, summary, config.llm);
    } catch (llmErr) {
      console.warn(`[zh-title] LLM 翻译失败，自动降级至免 Key 翻译: ${llmErr.message}`);
      const fallback = await translateFree(englishTitle, protectedTerms);
      return {
        ...fallback,
        provider: `${fallback.provider} (降级)`,
        fallbackReason: llmErr.message,
      };
    }
  }

  return translateFree(englishTitle, protectedTerms);
}

// ---------------------------------------------------------------------------
// Service Class (Watcher + State Persistence + Batch API)
// ---------------------------------------------------------------------------
export class ZhTitleService {
  constructor(options = {}) {
    const appDataDir =
      options.appDataDir ||
      process.env.ANTIGRAVITY_APP_DATA_DIR ||
      join(homedir(), '.gemini', 'antigravity');

    const dataDir =
      options.dataDir ||
      process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
      join(appDataDir, 'sidecar_data', 'qy-office-viewer', 'panel', 'data');

    this.appDataDir = appDataDir;
    this.annotationsDir = join(appDataDir, 'annotations');
    this.dataDir = dataDir;
    this.configPath = join(dataDir, 'zh-title-config.json');
    this.statePath = join(dataDir, 'zh-title-state.json');

    this.lsAddress = options.lsAddress ?? process.env.ANTIGRAVITY_LS_ADDRESS;
    this.csrfToken = options.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN;
    this.projectId = options.projectId ?? this.#resolveSidecarProjectId();

    this.config = this.#loadConfig();
    this.state = this.#loadState();

    this.watcher = null;
    this.retryWatchTimer = null;
    this.catchupTimer = null;
    this.debounceTimers = new Map(); // id -> timeout
    this.lastSeenTitle = new Map(); // id -> raw title from .pbtxt
    this.inFlightIds = new Set();
    this.activeWorkerIds = new Set();
    this.agyWorker = new AgyStreamWorker({ cwdDir: join(dataDir, 'agy-cwd') });
    this.batchRunning = false;
    this.lastError = null;
    this.startedAt = Date.now();
  }

  #resolveSidecarProjectId() {
    if (process.env.ANTIGRAVITY_PROJECT_ID) {
      return process.env.ANTIGRAVITY_PROJECT_ID;
    }
    try {
      const cfgPath = join(homedir(), '.gemini', 'config', 'config.json');
      if (existsSync(cfgPath)) {
        const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
        const pid = parsed?.sidecars?.['qy-office-viewer/panel']?.projectId;
        if (typeof pid === 'string' && pid.trim()) {
          return pid.trim();
        }
      }
    } catch {
      // ignore config lookup failure
    }
    return '';
  }

  #antigravityContext() {
    return {
      hasCredentials: this.hasLsCredentials(),
      lsOptions: this.#lsOptions(),
      appDataDir: this.appDataDir,
      projectId: this.projectId,
      activeWorkerIds: this.activeWorkerIds,
      agyWorker: this.agyWorker,
    };
  }

  #ensureDataDir() {
    if (!existsSync(this.dataDir)) {
      mkdirSync(this.dataDir, { recursive: true });
    }
  }

  #atomicWriteJson(targetPath, obj) {
    this.#ensureDataDir();
    const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, JSON.stringify(obj, null, 2), 'utf8');
    try {
      renameSync(tmpPath, targetPath);
    } catch {
      writeFileSync(targetPath, JSON.stringify(obj, null, 2), 'utf8');
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // ignore temp cleanup error
      }
    }
  }

  #loadConfig() {
    const defaults = createDefaultConfig();
    try {
      if (!existsSync(this.configPath)) return defaults;
      const raw = JSON.parse(readFileSync(this.configPath, 'utf8'));
      const provider = ['antigravity', 'free', 'llm'].includes(raw.provider)
        ? raw.provider
        : defaults.provider;
      const antigravityMode = raw.antigravityMode === 'desktop' ? 'desktop' : 'agy_cli';
      const agyCliModel = VALID_AGY_CLI_MODELS.has(raw.agyCliModel)
        ? raw.agyCliModel
        : defaults.agyCliModel;
      const antigravityModel = raw.antigravityModel === 'flash' ? 'flash' : 'flash_lite';
      return {
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
        provider,
        antigravityMode,
        agyCliModel,
        antigravityModel,
        onlyWhenSummaryHasCjk: Boolean(raw.onlyWhenSummaryHasCjk),
        protectedTerms: Array.isArray(raw.protectedTerms)
          ? raw.protectedTerms.map((s) => String(s || '').trim()).filter(Boolean)
          : [],
        llm: {
          protocol: raw.llm?.protocol === 'gemini' ? 'gemini' : 'openai',
          baseUrl: typeof raw.llm?.baseUrl === 'string' ? raw.llm.baseUrl.trim() : defaults.llm.baseUrl,
          model: typeof raw.llm?.model === 'string' ? raw.llm.model.trim() : defaults.llm.model,
          apiKey: typeof raw.llm?.apiKey === 'string' ? raw.llm.apiKey.trim() : '',
        },
      };
    } catch (err) {
      console.warn('[zh-title] 读取配置失败，使用默认值:', err.message);
      return defaults;
    }
  }

  #saveConfig() {
    this.#atomicWriteJson(this.configPath, this.config);
  }

  #loadState() {
    try {
      if (!existsSync(this.statePath)) return { records: {} };
      const raw = JSON.parse(readFileSync(this.statePath, 'utf8'));
      const records = raw && typeof raw.records === 'object' && raw.records !== null ? raw.records : {};
      return { records };
    } catch (err) {
      console.warn('[zh-title] 读取状态失败，重置状态:', err.message);
      return { records: {} };
    }
  }

  #saveState() {
    const entries = Object.entries(this.state.records);
    if (entries.length > MAX_STATE_RECORDS) {
      entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
      this.state.records = Object.fromEntries(entries.slice(0, MAX_STATE_RECORDS));
    }
    this.#atomicWriteJson(this.statePath, this.state);
  }

  #lsOptions() {
    return {
      lsAddress: this.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: this.csrfToken || process.env.ANTIGRAVITY_CSRF_TOKEN,
    };
  }

  hasLsCredentials() {
    const opts = this.#lsOptions();
    return Boolean(opts.lsAddress && opts.csrfToken);
  }

  start() {
    if (!this.hasLsCredentials()) {
      console.warn('[zh-title] 缺少 Antigravity 本地接口凭据，自动中文标题服务未启动。');
      return;
    }

    if (this.config.enabled) {
      this.#startWatching();
      this.catchupTimer = setTimeout(() => {
        this.catchupTimer = null;
        this.runStartupCatchup().catch((err) => {
          console.warn('[zh-title] 冷启动补扫异常:', err.message);
        });
      }, 2500);
      if (typeof this.catchupTimer.unref === 'function') {
        this.catchupTimer.unref();
      }
    }
    console.log(`[zh-title] Service ready (enabled=${this.config.enabled}, provider=${this.config.provider})`);
  }

  stop() {
    this.#stopWatching();
    this.agyWorker.stop();
    if (this.catchupTimer) {
      clearTimeout(this.catchupTimer);
      this.catchupTimer = null;
    }
  }

  #startWatching() {
    if (this.watcher) return;
    if (this.retryWatchTimer) {
      clearTimeout(this.retryWatchTimer);
      this.retryWatchTimer = null;
    }

    if (!existsSync(this.annotationsDir)) {
      this.retryWatchTimer = setTimeout(() => {
        this.retryWatchTimer = null;
        if (this.config.enabled) this.#startWatching();
      }, 10000);
      if (typeof this.retryWatchTimer.unref === 'function') {
        this.retryWatchTimer.unref();
      }
      return;
    }

    try {
      this.#preloadExistingAnnotations();
      const watcher = watch(this.annotationsDir, (_eventType, filename) => {
        if (!this.config.enabled || !filename) return;
        const convId = extractConversationIdFromFilename(String(filename));
        if (!convId) return;
        this.#scheduleCheck(convId);
      });
      watcher.on('error', (err) => {
        console.warn('[zh-title] annotations watcher error:', err.message);
        this.lastError = err.message;
        this.#stopWatching();
        if (this.config.enabled) {
          this.retryWatchTimer = setTimeout(() => {
            this.retryWatchTimer = null;
            if (this.config.enabled) this.#startWatching();
          }, 5000);
        }
      });
      this.watcher = watcher;
      console.log(`[zh-title] Watching ${this.annotationsDir}`);
    } catch (err) {
      console.warn('[zh-title] 无法监听 annotations 目录:', err.message);
      this.lastError = err.message;
    }
  }

  #preloadExistingAnnotations() {
    try {
      const entries = readdirSync(this.annotationsDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isFile()) continue;
        const convId = extractConversationIdFromFilename(ent.name);
        if (!convId || this.lastSeenTitle.has(convId)) continue;
        try {
          const raw = readFileSync(join(this.annotationsDir, ent.name), 'utf8');
          const title = parsePbtxtTitle(raw);
          if (title) {
            this.lastSeenTitle.set(convId, title);
          }
        } catch {
          // ignore unreadable annotation file
        }
      }
    } catch {
      // ignore directory scan failure
    }
  }

  #stopWatching() {
    if (this.retryWatchTimer) {
      clearTimeout(this.retryWatchTimer);
      this.retryWatchTimer = null;
    }
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    }
  }

  #scheduleCheck(conversationId) {
    const prev = this.debounceTimers.get(conversationId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.debounceTimers.delete(conversationId);
      this.#handleAnnotationEvent(conversationId).catch((err) => {
        console.warn(`[zh-title] 处理会话 ${conversationId.slice(0, 8)} 异常:`, err.message);
      });
    }, DEBOUNCE_MS);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.debounceTimers.set(conversationId, timer);
  }

  async #handleAnnotationEvent(conversationId) {
    if (!this.config.enabled) return;
    if (this.inFlightIds.has(conversationId) || this.activeWorkerIds.has(conversationId)) return;

    // Fast local pre-filter on the tiny .pbtxt file (0 RPC calls when already CJK or unchanged)
    const pbtxtPath = join(this.annotationsDir, `${conversationId}.pbtxt`);
    let pbtxtRaw = '';
    try {
      pbtxtRaw = await readFile(pbtxtPath, 'utf8');
    } catch {
      return;
    }

    const pbtxtTitle = parsePbtxtTitle(pbtxtRaw);
    if (!pbtxtTitle) return;

    // Skip if title hasn't changed since last inspection (e.g. only last_user_view_time updated)
    if (this.lastSeenTitle.get(conversationId) === pbtxtTitle) return;
    this.lastSeenTitle.set(conversationId, pbtxtTitle);

    // Already Chinese or doesn't need translation
    if (!shouldTranslateTitle(pbtxtTitle, { onlyWhenSummaryHasCjk: false })) {
      return;
    }

    // Already handled or user explicitly reverted before -> respect user edits, never fight them
    if (this.state.records[conversationId]) {
      return;
    }

    await this.processConversationById(conversationId, { force: false, source: 'watch' });
  }

  async processConversationById(conversationId, { force = false, source = 'manual' } = {}) {
    if (!conversationId || this.inFlightIds.has(conversationId)) {
      return { ok: false, skipped: true, reason: 'in-flight' };
    }

    this.inFlightIds.add(conversationId);
    try {
      const conv = await callConversationService('GetConversation', { conversationId }, this.#lsOptions());
      return await this.#processConversationObject(conv, { force, source });
    } catch (err) {
      this.lastError = err.message;
      return { ok: false, error: err.message };
    } finally {
      this.inFlightIds.delete(conversationId);
    }
  }

  async #processConversationObject(conv, { force = false, source = 'watch', preTranslated = null } = {}) {
    if (!conv || !conv.id) {
      return { ok: false, skipped: true, reason: 'invalid-conversation' };
    }
    if (this.activeWorkerIds.has(conv.id) || isWorkerConversation(conv)) {
      return { ok: false, skipped: true, reason: 'worker' };
    }
    if (!isTopLevelConversation(conv)) {
      return { ok: false, skipped: true, reason: 'subagent' };
    }
    if (!force && conv.annotations?.archived) {
      return { ok: false, skipped: true, reason: 'archived' };
    }

    // In real-time watch mode, ignore stale historical conversations that only had
    // their .pbtxt hydrated/touched by viewing or listing (leave history to batch scan).
    if (!force && source === 'watch') {
      const createMs = Date.parse(conv.metadata?.createTime || '') || 0;
      const updateMs = Date.parse(conv.state?.updateTime || '') || 0;
      const latestActivityMs = Math.max(createMs, updateMs);
      if (latestActivityMs > 0 && (Date.now() - latestActivityMs) > WATCH_ACTIVITY_WINDOW_MS) {
        return { ok: false, skipped: true, reason: 'stale-history' };
      }
    }

    const currentTitle = String(conv.annotations?.title || '').trim();
    const summary = String(conv.state?.summary || '').trim();

    if (!shouldTranslateTitle(currentTitle, {
      summary,
      onlyWhenSummaryHasCjk: !force && this.config.onlyWhenSummaryHasCjk,
    })) {
      return { ok: false, skipped: true, reason: 'not-english-or-filtered' };
    }

    if (!force && this.state.records[conv.id]) {
      return { ok: false, skipped: true, reason: 'already-handled' };
    }

    const result = preTranslated || await translateTitle(currentTitle, {
      summary,
      config: this.config,
      antigravityCtx: this.#antigravityContext(),
    });

    const newTitle = result.title;
    if (!newTitle || newTitle === currentTitle || !containsCjk(newTitle)) {
      return { ok: false, skipped: true, reason: 'empty-translation' };
    }

    await callConversationService(
      'UpdateConversation',
      {
        conversationId: conv.id,
        annotations: { title: newTitle },
      },
      this.#lsOptions()
    );

    this.lastSeenTitle.set(conv.id, newTitle);
    const prevRec = this.state.records[conv.id];
    const convCreatedAt = Date.parse(conv.metadata?.createTime || '') || prevRec?.conversationCreatedAt || Date.now();
    const record = {
      id: conv.id,
      sourceTitle: currentTitle,
      translatedTitle: newTitle,
      provider: result.provider,
      source,
      status: 'translated',
      conversationCreatedAt: convCreatedAt,
      updatedAt: Date.now(),
    };
    this.state.records[conv.id] = record;
    this.#saveState();
    this.lastError = null;

    console.log(`[zh-title] (${source}/${result.provider}) ${conv.id.slice(0, 8)}: "${currentTitle}" -> "${newTitle}"`);
    return { ok: true, record };
  }

  /**
   * On startup, check recently active conversations (last 15 minutes) so any
   * conversation created during Sidecar cold-start isn't missed.
   */
  async runStartupCatchup() {
    if (!this.config.enabled || !this.hasLsCredentials()) return;
    const resp = await callConversationService(
      'ListConversations',
      { pageSize: 20, includeArchived: false },
      this.#lsOptions()
    );
    const conversations = Array.isArray(resp?.conversations) ? resp.conversations : [];
    const cutoff = Date.now() - CATCHUP_WINDOW_MS;
    let translatedCount = 0;

    for (const conv of conversations) {
      if (translatedCount >= MAX_CATCHUP_ITEMS) break;
      if (!isTopLevelConversation(conv)) continue;
      if (this.state.records[conv.id]) continue;

      const createMs = Date.parse(conv.metadata?.createTime || '') || 0;
      const updateMs = Date.parse(conv.state?.updateTime || '') || 0;
      if (Math.max(createMs, updateMs) < cutoff) continue;

      const title = String(conv.annotations?.title || '').trim();
      const summary = String(conv.state?.summary || '').trim();
      if (!shouldTranslateTitle(title, {
        summary,
        onlyWhenSummaryHasCjk: this.config.onlyWhenSummaryHasCjk,
      })) {
        continue;
      }

      if (this.inFlightIds.has(conv.id)) continue;
      this.inFlightIds.add(conv.id);
      try {
        const res = await this.#processConversationObject(conv, { force: false, source: 'catchup' });
        if (res.ok) translatedCount += 1;
      } finally {
        this.inFlightIds.delete(conv.id);
      }
    }
  }

  async listAllTopLevelConversations({ includeArchived = false, maxItems = 200 } = {}) {
    const items = [];
    let pageToken = '';

    while (items.length < maxItems) {
      const pageSize = Math.min(100, maxItems - items.length);
      const body = { pageSize, includeArchived };
      if (pageToken) body.pageToken = pageToken;
      const resp = await callConversationService('ListConversations', body, this.#lsOptions());
      const page = Array.isArray(resp?.conversations) ? resp.conversations : [];
      for (const conv of page) {
        if (isTopLevelConversation(conv) && !isWorkerConversation(conv) && !this.activeWorkerIds.has(conv.id)) {
          items.push(conv);
        }
      }
      pageToken = resp?.nextPageToken || '';
      if (!pageToken || page.length === 0) break;
    }

    return items;
  }

  async scanEnglishConversations({ includeArchived = false, maxItems = 200 } = {}) {
    const all = await this.listAllTopLevelConversations({ includeArchived, maxItems });
    const candidates = [];

    for (const conv of all) {
      const title = String(conv.annotations?.title || '').trim();
      const summary = String(conv.state?.summary || '').trim();
      if (!shouldTranslateTitle(title, { summary, onlyWhenSummaryHasCjk: false })) {
        continue;
      }
      candidates.push({
        id: conv.id,
        title,
        summary: summary.replace(/\s+/g, ' ').slice(0, 100),
        createTime: conv.metadata?.createTime || '',
        updateTime: conv.state?.updateTime || conv.metadata?.createTime || '',
        archived: Boolean(conv.annotations?.archived),
        previouslyReverted: this.state.records[conv.id]?.status === 'reverted',
      });
    }

    candidates.sort((a, b) => {
      const aTs = Date.parse(a.createTime || a.updateTime || '') || 0;
      const bTs = Date.parse(b.createTime || b.updateTime || '') || 0;
      return bTs - aTs;
    });

    return {
      ok: true,
      totalScanned: all.length,
      candidates,
    };
  }

  async translateBatch({ ids = null, includeArchived = false, limit = 50 } = {}) {
    if (this.batchRunning) {
      return { ok: false, error: '已有批量翻译任务正在执行，请稍候' };
    }

    this.batchRunning = true;
    const results = [];
    const errors = [];

    try {
      let targets = [];
      if (Array.isArray(ids) && ids.length > 0) {
        const cleanIds = ids.map((s) => String(s || '').trim()).filter(Boolean).slice(0, limit);
        for (const id of cleanIds) {
          try {
            const conv = await callConversationService('GetConversation', { conversationId: id }, this.#lsOptions());
            if (conv && conv.id) targets.push(conv);
          } catch (err) {
            errors.push({ id, error: err.message });
          }
        }
      } else {
        const all = await this.listAllTopLevelConversations({ includeArchived, maxItems: 200 });
        targets = all
          .filter((conv) => shouldTranslateTitle(conv.annotations?.title, { onlyWhenSummaryHasCjk: false }))
          .slice(0, limit);
      }

      // Fast chunked batching when using Antigravity built-in light model (agy CLI or Desktop):
      // translates up to 12 conversations per single turn!
      if (this.config.provider === 'antigravity' && targets.length > 0) {
        const mode = this.config.antigravityMode === 'desktop' ? 'desktop' : 'agy_cli';
        for (let offset = 0; offset < targets.length; offset += ANTIGRAVITY_BATCH_CHUNK_SIZE) {
          const chunk = targets.slice(offset, offset + ANTIGRAVITY_BATCH_CHUNK_SIZE);
          const preMap = new Map();
          let batchProvider = mode === 'agy_cli'
            ? `agy-cli:${this.config.agyCliModel || 'gemini-4-hydrogen-low'}`
            : `antigravity:${this.config.antigravityModel || 'flash_lite'}`;

          try {
            const batchInput = chunk.map((c) => ({
              id: c.id,
              title: String(c.annotations?.title || '').trim(),
              summary: String(c.state?.summary || '').trim(),
            }));
            const batchOut = mode === 'agy_cli'
              ? await this.agyWorker.translateItems(batchInput, {
                  model: this.config.agyCliModel || 'gemini-4-hydrogen-low',
                  timeoutMs: 45000,
                })
              : await translateItemsWithAntigravity(batchInput, {
                  model: this.config.antigravityModel || 'flash_lite',
                  lsOptions: this.#lsOptions(),
                  appDataDir: this.appDataDir,
                  projectId: this.projectId,
                  activeWorkerIds: this.activeWorkerIds,
                  timeoutMs: 35000,
                });
            batchProvider = batchOut.provider;
            for (const [cid, zhTitle] of batchOut.map.entries()) {
              preMap.set(cid, zhTitle);
            }
          } catch (chunkErr) {
            console.warn(`[zh-title] 批量内置模型润色失败，自动降级逐条免 Key 翻译: ${chunkErr.message}`);
          }

          for (const conv of chunk) {
            if (this.inFlightIds.has(conv.id)) continue;
            this.inFlightIds.add(conv.id);
            try {
              const zhTitle = preMap.get(conv.id);
              let preTranslated = null;
              if (zhTitle) {
                preTranslated = { title: zhTitle, provider: batchProvider };
              } else {
                // Fallback single item to free translator to avoid spawning another worker per failure
                const protectedTerms = normalizeProtectedTerms(this.config.protectedTerms);
                const fb = await translateFree(String(conv.annotations?.title || '').trim(), protectedTerms);
                preTranslated = { ...fb, provider: `${fb.provider} (降级)` };
              }
              const res = await this.#processConversationObject(conv, {
                force: true,
                source: 'batch',
                preTranslated,
              });
              if (res.ok && res.record) {
                results.push(res.record);
              } else if (res.error) {
                errors.push({ id: conv.id, title: conv.annotations?.title || '', error: res.error });
              }
            } catch (err) {
              errors.push({ id: conv.id, title: conv.annotations?.title || '', error: err.message });
            } finally {
              this.inFlightIds.delete(conv.id);
            }
          }
        }
      } else {
        for (const conv of targets) {
          if (this.inFlightIds.has(conv.id)) continue;
          this.inFlightIds.add(conv.id);
          try {
            const res = await this.#processConversationObject(conv, { force: true, source: 'batch' });
            if (res.ok && res.record) {
              results.push(res.record);
            } else if (res.error) {
              errors.push({ id: conv.id, title: conv.annotations?.title || '', error: res.error });
            }
          } catch (err) {
            errors.push({ id: conv.id, title: conv.annotations?.title || '', error: err.message });
          } finally {
            this.inFlightIds.delete(conv.id);
          }
        }
      }

      return {
        ok: true,
        translatedCount: results.length,
        errorCount: errors.length,
        results,
        errors,
      };
    } finally {
      this.batchRunning = false;
    }
  }

  /**
   * One-click AI model re-polish for any existing conversation/record without
   * having to revert first. Uses original English sourceTitle (if recorded) +
   * live conversation summary, and prefers an AI model (custom LLM > agy CLI >
   * desktop built-in) even when the passive watcher is set to `free`.
   */
  async polishConversation(conversationId) {
    const id = String(conversationId || '').trim();
    if (!id) return { ok: false, error: '缺少会话 ID' };
    if (this.inFlightIds.has(id)) {
      return { ok: false, error: '该会话正在处理中，请稍候' };
    }

    this.inFlightIds.add(id);
    try {
      const conv = await callConversationService('GetConversation', { conversationId: id }, this.#lsOptions());
      if (!conv || !conv.id) {
        return { ok: false, error: '未找到对应会话' };
      }

      const prevRec = this.state.records[id];
      const baseTitle = String(prevRec?.sourceTitle || conv.annotations?.title || '').trim();
      const summary = String(conv.state?.summary || '').trim();
      if (!baseTitle && !summary) {
        return { ok: false, error: '该会话缺少可用于润色的标题与首句内容' };
      }

      // Build an AI-model config even if the passive watcher is set to 'free'
      let polishConfig = { ...this.config };
      if (polishConfig.provider === 'free') {
        const hasAgy = Boolean(findAgyCliExe());
        polishConfig = {
          ...polishConfig,
          provider: 'antigravity',
          antigravityMode: hasAgy ? 'agy_cli' : 'desktop',
        };
      } else if (
        polishConfig.provider === 'antigravity' &&
        polishConfig.antigravityMode === 'agy_cli' &&
        !findAgyCliExe()
      ) {
        polishConfig = { ...polishConfig, antigravityMode: 'desktop' };
      }

      const t0 = Date.now();
      const res = await translateTitle(baseTitle || summary.slice(0, 60), {
        summary,
        config: polishConfig,
        antigravityCtx: this.#antigravityContext(),
      });

      const newTitle = res.title;
      if (!newTitle || !containsCjk(newTitle)) {
        return { ok: false, error: '模型未生成有效中文标题' };
      }

      await callConversationService(
        'UpdateConversation',
        {
          conversationId: id,
          annotations: { title: newTitle },
        },
        this.#lsOptions()
      );

      this.lastSeenTitle.set(id, newTitle);
      const convCreatedAt = Date.parse(conv.metadata?.createTime || '') || prevRec?.conversationCreatedAt || Date.now();
      const record = {
        id,
        sourceTitle: prevRec?.sourceTitle || baseTitle,
        translatedTitle: newTitle,
        provider: res.provider,
        source: 'polish',
        status: 'translated',
        conversationCreatedAt: convCreatedAt,
        updatedAt: Date.now(),
      };
      this.state.records[id] = record;
      this.#saveState();
      this.lastError = null;

      console.log(`[zh-title] (polish/${res.provider}) ${id.slice(0, 8)}: "${record.sourceTitle}" -> "${newTitle}"`);
      return {
        ok: true,
        record,
        elapsedMs: Date.now() - t0,
        fallbackReason: res.fallbackReason || null,
      };
    } catch (err) {
      this.lastError = err.message;
      return { ok: false, error: err.message };
    } finally {
      this.inFlightIds.delete(id);
    }
  }

  async revertConversation(conversationId) {
    const id = String(conversationId || '').trim();
    if (!id) return { ok: false, error: '缺少会话 ID' };

    const rec = this.state.records[id];
    if (!rec || !rec.sourceTitle) {
      return { ok: false, error: '未找到该会话的原英文标题记录' };
    }

    await callConversationService(
      'UpdateConversation',
      {
        conversationId: id,
        annotations: { title: rec.sourceTitle },
      },
      this.#lsOptions()
    );

    this.lastSeenTitle.set(id, rec.sourceTitle);
    this.state.records[id] = {
      ...rec,
      status: 'reverted',
      updatedAt: Date.now(),
    };
    this.#saveState();

    console.log(`[zh-title] Reverted ${id.slice(0, 8)} -> "${rec.sourceTitle}"`);
    return { ok: true, record: this.state.records[id] };
  }

  getPublicConfig() {
    return {
      enabled: this.config.enabled,
      provider: this.config.provider,
      antigravityMode: this.config.antigravityMode,
      agyCliModel: this.config.agyCliModel,
      antigravityModel: this.config.antigravityModel,
      onlyWhenSummaryHasCjk: this.config.onlyWhenSummaryHasCjk,
      protectedTerms: this.config.protectedTerms,
      llm: {
        protocol: this.config.llm.protocol,
        baseUrl: this.config.llm.baseUrl,
        model: this.config.llm.model,
        hasApiKey: Boolean(this.config.llm.apiKey),
        apiKeyMasked: maskApiKey(this.config.llm.apiKey),
      },
    };
  }

  updateConfig(patch = {}) {
    const prevEnabled = this.config.enabled;

    if (typeof patch.enabled === 'boolean') {
      this.config.enabled = patch.enabled;
    }
    if (['antigravity', 'free', 'llm'].includes(patch.provider)) {
      this.config.provider = patch.provider;
    }
    if (patch.antigravityMode === 'agy_cli' || patch.antigravityMode === 'desktop') {
      this.config.antigravityMode = patch.antigravityMode;
    }
    if (VALID_AGY_CLI_MODELS.has(patch.agyCliModel)) {
      this.config.agyCliModel = patch.agyCliModel;
    }
    if (patch.antigravityModel === 'flash' || patch.antigravityModel === 'flash_lite') {
      this.config.antigravityModel = patch.antigravityModel;
    }
    if (typeof patch.onlyWhenSummaryHasCjk === 'boolean') {
      this.config.onlyWhenSummaryHasCjk = patch.onlyWhenSummaryHasCjk;
    }
    if (patch.protectedTerms !== undefined) {
      const list = Array.isArray(patch.protectedTerms)
        ? patch.protectedTerms
        : String(patch.protectedTerms || '').split(/[,，\r\n]+/);
      this.config.protectedTerms = list.map((s) => String(s || '').trim()).filter(Boolean);
    }
    if (patch.llm && typeof patch.llm === 'object') {
      if (patch.llm.protocol === 'openai' || patch.llm.protocol === 'gemini') {
        this.config.llm.protocol = patch.llm.protocol;
      }
      if (typeof patch.llm.baseUrl === 'string') {
        this.config.llm.baseUrl = patch.llm.baseUrl.trim();
      }
      if (typeof patch.llm.model === 'string') {
        this.config.llm.model = patch.llm.model.trim();
      }
      if (patch.llm.clearApiKey === true) {
        this.config.llm.apiKey = '';
      } else if (typeof patch.llm.apiKey === 'string' && patch.llm.apiKey.trim() !== '') {
        this.config.llm.apiKey = patch.llm.apiKey.trim();
      }
    }

    this.#saveConfig();

    if (this.config.enabled && !prevEnabled) {
      this.#startWatching();
    } else if (!this.config.enabled && prevEnabled) {
      this.#stopWatching();
      this.agyWorker.stop();
    } else if (this.config.provider !== 'antigravity' || this.config.antigravityMode !== 'agy_cli') {
      this.agyWorker.stop();
    }

    return this.getStatus();
  }

  async testTranslation({ text, summary = '', overrideConfig = null } = {}) {
    const sample = String(text || 'Dungeon Record Deletion Logic').trim();
    const sampleSummary = summary || (text ? '' : '目前最后一条记录不能删除，删除时要求删除整条打本记录。');
    const overrideProvider = overrideConfig?.provider;
    const mergedConfig = overrideConfig
      ? {
          ...this.config,
          provider: ['antigravity', 'free', 'llm'].includes(overrideProvider)
            ? overrideProvider
            : this.config.provider,
          antigravityMode: overrideConfig.antigravityMode === 'desktop'
            ? 'desktop'
            : (overrideConfig.antigravityMode === 'agy_cli' ? 'agy_cli' : this.config.antigravityMode),
          agyCliModel: VALID_AGY_CLI_MODELS.has(overrideConfig.agyCliModel)
            ? overrideConfig.agyCliModel
            : this.config.agyCliModel,
          antigravityModel: overrideConfig.antigravityModel === 'flash'
            ? 'flash'
            : (overrideConfig.antigravityModel === 'flash_lite' ? 'flash_lite' : this.config.antigravityModel),
          protectedTerms: overrideConfig.protectedTerms !== undefined
            ? (Array.isArray(overrideConfig.protectedTerms)
                ? overrideConfig.protectedTerms
                : String(overrideConfig.protectedTerms || '').split(/[,，\r\n]+/).map((s) => s.trim()).filter(Boolean))
            : this.config.protectedTerms,
          llm: {
            ...this.config.llm,
            ...(overrideConfig.llm || {}),
            apiKey: (overrideConfig.llm && typeof overrideConfig.llm.apiKey === 'string' && overrideConfig.llm.apiKey.trim() !== '')
              ? overrideConfig.llm.apiKey.trim()
              : (overrideConfig.llm?.clearApiKey ? '' : this.config.llm.apiKey),
          },
        }
      : this.config;

    const t0 = Date.now();
    const res = await translateTitle(sample, {
      summary: sampleSummary,
      config: mergedConfig,
      antigravityCtx: this.#antigravityContext(),
    });
    return {
      ok: true,
      input: sample,
      output: res.title,
      provider: res.provider,
      fallbackReason: res.fallbackReason || null,
      elapsedMs: Date.now() - t0,
    };
  }

  /**
   * Backfills `conversationCreatedAt` on legacy records that were saved before
   * v1.4.3 so the history list sorts strictly by conversation creation time
   * and never jumps around after re-polishing or reverting.
   */
  async ensureRecordCreationTimes() {
    if (!this.hasLsCredentials()) return;
    const missing = Object.values(this.state.records).filter(
      (r) => r && r.id && r.conversationCreatedAt === undefined
    );
    if (missing.length === 0) return;

    try {
      const all = await this.listAllTopLevelConversations({ includeArchived: true, maxItems: 300 });
      const createMap = new Map();
      for (const conv of all) {
        const ts = Date.parse(conv.metadata?.createTime || '') || 0;
        if (ts > 0) createMap.set(conv.id, ts);
      }

      let changed = false;
      for (const rec of missing) {
        let ts = createMap.get(rec.id) || 0;
        if (!ts) {
          try {
            const conv = await callConversationService(
              'GetConversation',
              { conversationId: rec.id },
              this.#lsOptions()
            );
            ts = Date.parse(conv?.metadata?.createTime || '') || 0;
          } catch {
            // conversation may have been deleted; mark 0 so we don't keep retrying
            ts = 0;
          }
        }
        this.state.records[rec.id] = {
          ...rec,
          conversationCreatedAt: ts,
        };
        changed = true;
      }

      if (changed) {
        this.#saveState();
      }
    } catch (err) {
      console.warn('[zh-title] 回填对话创建时间失败:', err.message);
    }
  }

  getStatus() {
    const records = Object.values(this.state.records).sort((a, b) => {
      const aCreate = Number(a?.conversationCreatedAt) || 0;
      const bCreate = Number(b?.conversationCreatedAt) || 0;
      if (aCreate !== bCreate) return bCreate - aCreate;
      return String(a?.id || '').localeCompare(String(b?.id || ''));
    });

    const translatedTotal = records.filter((r) => r.status === 'translated').length;
    const agyExe = findAgyCliExe();

    return {
      ok: true,
      available: this.hasLsCredentials(),
      watching: Boolean(this.watcher),
      batchRunning: this.batchRunning,
      agyCli: {
        installed: Boolean(agyExe),
        path: agyExe || '',
        workerRunning: this.agyWorker.isRunning(),
        turnCount: this.agyWorker.turnCount,
      },
      config: this.getPublicConfig(),
      stats: {
        translatedTotal,
        recordedTotal: records.length,
      },
      recentRecords: records.slice(0, 100),
      lastError: this.lastError,
    };
  }
}
