// QY Office Viewer Backend
// Sidecar Node.js Service for Antigravity

import { createHash } from 'node:crypto';
import { createContext, runInContext } from 'node:vm';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { platform, release, tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { Response, SidecarApp } from 'sidecar_sdk';
import {
  DEFAULT_SHEET_MAX_ROWS,
  MIME_TYPES,
  buildLinuxClipboardChain,
  buildLinuxRevealChain,
  buildMacRevealArgs,
  buildMacUtf8Env,
  buildWinClipboardArgs,
  buildWinOpenArgs,
  buildWinRevealArgs,
  decodeCsvBuffer,
  findLibreOfficeExe,
  findSimilarCandidates,
  getFileType,
  inspectOfficeBuffer,
  isAllowedPreviewExt,
  isConvertibleDocxFallbackKind,
  isSpreadsheetExt,
  renderWorksheetToHtml,
  resolveExactPath,
  resolveWinFallbackPowerShellExe,
  safeStat,
  sanitizeCmapFileName,
} from './lib.mjs';
import { ZhTitleService } from './zh-title.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STARTED_AT = Date.now();
const app = new SidecarApp();
const zhTitleService = new ZhTitleService();

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'Pragma': 'no-cache',
};

const STATIC_CACHE_HEADERS = {
  'Cache-Control': 'public, max-age=86400',
};

const readLocalText = (name) => readFileSync(join(HERE, name), 'utf8');

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    contentType: 'application/json; charset=utf-8',
  });
}

// ---------------------------------------------------------------------------
// Static & Vendor Routes
// ---------------------------------------------------------------------------
app.page('/', () =>
  new Response(readLocalText('index.html'), {
    contentType: 'text/html; charset=utf-8',
    headers: NO_CACHE_HEADERS,
  })
);

app.api('/app.js', () =>
  new Response(readLocalText('app.js'), {
    contentType: 'application/javascript; charset=utf-8',
    headers: NO_CACHE_HEADERS,
  }),
'GET');

app.api('/lib.mjs', () =>
  new Response(readLocalText('lib.mjs'), {
    contentType: 'application/javascript; charset=utf-8',
    headers: NO_CACHE_HEADERS,
  }),
'GET');

app.api('/styles.css', () =>
  new Response(readLocalText('styles.css'), {
    contentType: 'text/css; charset=utf-8',
    headers: NO_CACHE_HEADERS,
  }),
'GET');

// In-memory cached vendor bundles (zero repeated disk I/O)
const vendorCache = new Map();
const VENDOR_ASSETS = new Map([
  ['/vendor/docx-preview.min.js', 'vendor/docx-preview.min.js'],
  ['/vendor/jszip.min.js', 'vendor/jszip.min.js'],
  ['/vendor/xlsx.full.min.js', 'vendor/xlsx.full.min.js'],
  ['/vendor/pdf.min.js', 'vendor/pdf.min.js'],
  ['/vendor/pdf.worker.min.js', 'vendor/pdf.worker.min.js'],
]);

for (const [route, relPath] of VENDOR_ASSETS.entries()) {
  app.api(route, async () => {
    let buf = vendorCache.get(route);
    if (!buf) {
      buf = await readFile(join(HERE, relPath));
      vendorCache.set(route, buf);
    }
    return new Response(buf, {
      contentType: 'application/javascript; charset=utf-8',
      headers: STATIC_CACHE_HEADERS,
    });
  }, 'GET');
}

// Offline PDF.js CMap endpoint: GET /api/vendor/cmap?file=<name>.bcmap
const cmapCache = new Map();
app.api('/api/vendor/cmap', async (data) => {
  const safeName = sanitizeCmapFileName(data.file);
  if (!safeName) {
    return jsonResponse({ error: '非法的 CMap 文件名' }, 400);
  }

  let buf = cmapCache.get(safeName);
  if (!buf) {
    const fullPath = join(HERE, 'vendor', 'cmaps', safeName);
    if (!existsSync(fullPath)) {
      return jsonResponse({ error: `CMap 文件不存在: ${safeName}` }, 404);
    }
    buf = await readFile(fullPath);
    cmapCache.set(safeName, buf);
  }

  return new Response(buf, {
    contentType: 'application/octet-stream',
    headers: STATIC_CACHE_HEADERS,
  });
}, 'GET');

// ---------------------------------------------------------------------------
// System & Diagnostic API
// ---------------------------------------------------------------------------
app.api('/api/status', () => {
  const zhStatus = zhTitleService.getStatus();
  return {
    name: 'qy-office-viewer',
    version: '1.4.3',
    node: process.version,
    platform: `${platform()} ${release()}`,
    uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000),
    zhTitle: {
      available: zhStatus.available,
      enabled: zhStatus.config.enabled,
      watching: zhStatus.watching,
      provider: zhStatus.config.provider,
      antigravityMode: zhStatus.config.antigravityMode,
      agyCliInstalled: zhStatus.agyCli?.installed ?? false,
      translatedTotal: zhStatus.stats.translatedTotal,
    },
  };
}, 'GET');

// ---------------------------------------------------------------------------
// Automatic Chinese Conversation Title APIs
// ---------------------------------------------------------------------------
app.api('/api/zh-title/status', async () => {
  await zhTitleService.ensureRecordCreationTimes();
  return zhTitleService.getStatus();
}, 'GET');

app.api('/api/zh-title/config', (data) => {
  try {
    return zhTitleService.updateConfig(data || {});
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message }, 400);
  }
}, 'POST');

app.api('/api/zh-title/test', async (data) => {
  try {
    return await zhTitleService.testTranslation({
      text: data?.text,
      summary: data?.summary,
      overrideConfig: data?.config || null,
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message }, 500);
  }
}, 'POST');

app.api('/api/zh-title/scan', async (data) => {
  try {
    const includeArchived = data?.includeArchived === '1' || data?.includeArchived === 'true';
    return await zhTitleService.scanEnglishConversations({ includeArchived });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message }, 500);
  }
}, 'GET');

app.api('/api/zh-title/batch', async (data) => {
  try {
    const ids = Array.isArray(data?.ids) ? data.ids : null;
    const includeArchived = Boolean(data?.includeArchived);
    const limit = Number.isFinite(Number(data?.limit)) ? Math.max(1, Math.min(200, Number(data.limit))) : 50;
    return await zhTitleService.translateBatch({ ids, includeArchived, limit });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message }, 500);
  }
}, 'POST');

app.api('/api/zh-title/revert', async (data) => {
  try {
    const res = await zhTitleService.revertConversation(data?.conversationId);
    if (!res.ok) {
      return jsonResponse(res, 400);
    }
    return res;
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message }, 500);
  }
}, 'POST');

app.api('/api/zh-title/polish', async (data) => {
  try {
    const res = await zhTitleService.polishConversation(data?.conversationId);
    if (!res.ok) {
      return jsonResponse(res, 400);
    }
    return res;
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message }, 500);
  }
}, 'POST');

// ---------------------------------------------------------------------------
// Single Active Directory Watcher (fs.watch + 150ms debounce)
// ---------------------------------------------------------------------------
const normWatchKey = (p) => (platform() === 'win32' ? resolve(p).toLowerCase() : resolve(p));

let activeWatch = {
  key: null,
  targetPath: null,
  dirPath: null,
  fileNameLower: null,
  watcher: null,
  debounceTimer: null,
  state: null,
};

function closeActiveWatch() {
  if (activeWatch.debounceTimer) {
    clearTimeout(activeWatch.debounceTimer);
    activeWatch.debounceTimer = null;
  }
  if (activeWatch.watcher) {
    try {
      activeWatch.watcher.close();
    } catch {
      // ignore close errors
    }
    activeWatch.watcher = null;
  }
}

function refreshActiveWatchState() {
  if (!activeWatch.targetPath || !activeWatch.state) return null;
  const st = safeStat(activeWatch.targetPath);
  const prev = activeWatch.state;

  if (!st || !st.isFile) {
    if (prev.exists !== false) {
      activeWatch.state = {
        exists: false,
        version: prev.version + 1,
        mtime: 0,
        size: 0,
      };
    }
  } else if (!prev.exists || st.mtime !== prev.mtime || st.size !== prev.size) {
    activeWatch.state = {
      exists: true,
      version: prev.version + 1,
      mtime: st.mtime,
      size: st.size,
    };
  }
  return activeWatch.state;
}

function ensureWatchingFile(resolvedPath, forceRefreshStat = false) {
  const key = normWatchKey(resolvedPath);
  if (activeWatch.key === key && activeWatch.watcher) {
    if (forceRefreshStat) {
      refreshActiveWatchState();
    }
    return activeWatch.state;
  }

  closeActiveWatch();

  const st = safeStat(resolvedPath);
  const dirPath = dirname(resolvedPath);
  const fileNameLower = basename(resolvedPath).toLowerCase();

  activeWatch = {
    key,
    targetPath: resolvedPath,
    dirPath,
    fileNameLower,
    watcher: null,
    debounceTimer: null,
    state: st && st.isFile
      ? { exists: true, version: 1, mtime: st.mtime, size: st.size }
      : { exists: false, version: 1, mtime: 0, size: 0 },
  };

  try {
    const watcher = watch(dirPath, (_eventType, changedFile) => {
      if (!changedFile || String(changedFile).toLowerCase() === activeWatch.fileNameLower) {
        if (activeWatch.debounceTimer) clearTimeout(activeWatch.debounceTimer);
        activeWatch.debounceTimer = setTimeout(() => {
          activeWatch.debounceTimer = null;
          refreshActiveWatchState();
        }, 150);
      }
    });
    watcher.on('error', (err) => {
      console.warn('[fs.watch] Watcher error:', err.message);
      closeActiveWatch();
    });
    activeWatch.watcher = watcher;
  } catch (err) {
    console.warn('[fs.watch] Could not watch directory:', err.message);
  }

  return activeWatch.state;
}

// ---------------------------------------------------------------------------
// File Content, Meta & Watch State APIs
// ---------------------------------------------------------------------------

// GET /api/file/raw?path=...
app.api('/api/file/raw', async (data) => {
  const rawInput = typeof data.path === 'string' ? data.path.trim().replace(/^["']|["']$/g, '') : '';
  if (!rawInput) {
    return jsonResponse({ error: '缺少文件路径参数' }, 400);
  }

  const actualPath = resolveExactPath(rawInput);
  if (!actualPath) {
    const existingNonFile = existsSync(rawInput) && !safeStat(rawInput)?.isFile;
    if (existingNonFile) {
      return jsonResponse({ error: '目标路径不是普通文件' }, 400);
    }
    return jsonResponse({ error: '文件不存在或路径无效' }, 404);
  }

  if (!isAllowedPreviewExt(actualPath)) {
    return jsonResponse({ error: '不允许预览此类型文件' }, 403);
  }

  const st = safeStat(actualPath);
  if (!st || !st.isFile) {
    return jsonResponse({ error: '目标路径不是有效文件' }, 400);
  }

  const ext = extname(actualPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  try {
    const buffer = await readFile(actualPath);
    return new Response(buffer, {
      contentType,
      headers: {
        'Content-Disposition': `inline; filename="${encodeURIComponent(basename(actualPath))}"`,
        ...NO_CACHE_HEADERS,
        'Expires': '0',
      },
    });
  } catch (err) {
    return jsonResponse({ error: err.message }, 500);
  }
}, 'GET');

// ---------------------------------------------------------------------------
// Fallback LibreOffice PDF Conversion for Masqueraded .docx Files
// ---------------------------------------------------------------------------
const FALLBACK_PDF_CACHE_DIR = join(tmpdir(), 'qy-office-viewer-pdf-cache');
const inflightPdfConversions = new Map();

function runLibreOfficeToPdf(sofficeExe, asciiSrc, outDir, profileDir, timeoutMs = 30000) {
  return new Promise((resolveRun, rejectRun) => {
    let settled = false;
    let timer = null;
    let stderrText = '';

    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (err) rejectRun(err);
      else resolveRun();
    };

    const args = [
      '--headless',
      '--norestore',
      '--nologo',
      '--nodefault',
      '--nolockcheck',
      '--nofirststartwizard',
      `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
      '--convert-to',
      'pdf',
      '--outdir',
      outDir,
      asciiSrc,
    ];

    let child;
    try {
      child = spawn(sofficeExe, args, {
        detached: false,
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      finish(err);
      return;
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (!settled && stderrText.length < 2048) {
          stderrText += chunk.toString('utf8').slice(0, 2048 - stderrText.length);
        }
      });
    }

    child.on('error', (err) => {
      finish(err);
    });

    child.on('close', (code) => {
      if (code === 0) {
        finish(null);
      } else {
        finish(new Error(stderrText.trim() || `LibreOffice exited with code ${code}`));
      }
    });

    timer = setTimeout(() => {
      if (!settled) {
        try {
          child.kill();
        } catch {
          // ignore kill errors
        }
        finish(new Error('LibreOffice 转换超时（30s）'));
      }
    }, timeoutMs);
  });
}

async function convertDocxFallbackToPdf(actualPath, st, realExt) {
  const safeExt = realExt && realExt.startsWith('.') ? realExt : '.doc';
  const cacheKey = createHash('sha256')
    .update(`${actualPath}|${st.mtime}|${st.size}|${safeExt}`)
    .digest('hex')
    .slice(0, 24);
  const targetPdf = join(FALLBACK_PDF_CACHE_DIR, `${cacheKey}.pdf`);

  const cachedStat = safeStat(targetPdf);
  if (cachedStat?.isFile && cachedStat.size > 0) {
    return readFile(targetPdf);
  }

  if (inflightPdfConversions.has(cacheKey)) {
    return inflightPdfConversions.get(cacheKey);
  }

  const task = (async () => {
    const againStat = safeStat(targetPdf);
    if (againStat?.isFile && againStat.size > 0) {
      return readFile(targetPdf);
    }

    const sofficeExe = findLibreOfficeExe();
    if (!sofficeExe) {
      const err = new Error('未检测到本机 LibreOffice，无法转换该兼容文档格式，请点击「Word 打开」查看。');
      err.code = 'NO_LIBREOFFICE';
      throw err;
    }

    mkdirSync(FALLBACK_PDF_CACHE_DIR, { recursive: true });
    const workDir = mkdtempSync(join(FALLBACK_PDF_CACHE_DIR, '_work_'));
    try {
      const profileDir = join(workDir, 'profile');
      mkdirSync(profileDir, { recursive: true });

      const asciiSrc = join(workDir, `input${safeExt}`);
      copyFileSync(actualPath, asciiSrc);

      await runLibreOfficeToPdf(sofficeExe, asciiSrc, workDir, profileDir, 30000);

      const producedPdf = join(workDir, 'input.pdf');
      const outStat = safeStat(producedPdf);
      if (!outStat?.isFile || outStat.size === 0) {
        throw new Error('LibreOffice 未生成有效 PDF 文件');
      }

      try {
        renameSync(producedPdf, targetPdf);
      } catch {
        copyFileSync(producedPdf, targetPdf);
      }

      return readFile(targetPdf);
    } finally {
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
    }
  })();

  inflightPdfConversions.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inflightPdfConversions.delete(cacheKey);
  }
}

// GET /api/file/docx-fallback-pdf?path=...
app.api('/api/file/docx-fallback-pdf', async (data) => {
  const rawInput = typeof data.path === 'string' ? data.path.trim().replace(/^["']|["']$/g, '') : '';
  if (!rawInput) {
    return jsonResponse({ error: '缺少文件路径参数' }, 400);
  }

  const actualPath = resolveExactPath(rawInput);
  if (!actualPath) {
    return jsonResponse({ error: '文件不存在或路径无效' }, 404);
  }

  if (extname(actualPath).toLowerCase() !== '.docx') {
    return jsonResponse({ error: '仅支持 .docx 兼容转换接口' }, 400);
  }

  const st = safeStat(actualPath);
  if (!st || !st.isFile) {
    return jsonResponse({ error: '目标路径不是有效文件' }, 400);
  }

  try {
    const rawBuffer = await readFile(actualPath);
    const info = inspectOfficeBuffer(rawBuffer);

    if (info.kind === 'pdf') {
      return new Response(rawBuffer, {
        contentType: 'application/pdf',
        headers: {
          ...NO_CACHE_HEADERS,
          'Expires': '0',
        },
      });
    }

    if (info.kind === 'ole2_encrypted') {
      return jsonResponse({
        error: '该 Word 文档已加密或受密码保护，无法直接预览，请点击「Word 打开」输入密码查看。',
        code: 'ENCRYPTED',
      }, 422);
    }

    if (isConvertibleDocxFallbackKind(info.kind)) {
      try {
        const pdfBuffer = await convertDocxFallbackToPdf(actualPath, st, info.realExt);
        return new Response(pdfBuffer, {
          contentType: 'application/pdf',
          headers: {
            ...NO_CACHE_HEADERS,
            'Expires': '0',
          },
        });
      } catch (convErr) {
        if (convErr && convErr.code === 'NO_LIBREOFFICE') {
          return jsonResponse({
            error: convErr.message,
            code: 'NO_LIBREOFFICE',
          }, 501);
        }
        return jsonResponse({
          error: convErr?.message || '兼容格式转换失败',
          code: 'CONVERT_FAILED',
        }, 500);
      }
    }

    return jsonResponse({
      error: '该 .docx 文件格式异常或已损坏（非标准 OOXML 压缩包）',
      code: 'INVALID_DOCX',
    }, 422);
  } catch (err) {
    return jsonResponse({ error: err.message }, 500);
  }
}, 'GET');

// GET /api/file/meta?path=...
app.api('/api/file/meta', (data) => {
  const actualPath = resolveExactPath(data.path);
  if (!actualPath) {
    return {
      exists: false,
      error: '文件不存在或路径无效',
      requestedPath: data.path || '',
      candidates: findSimilarCandidates(data.path),
    };
  }

  const ext = extname(actualPath).toLowerCase();
  const allowed = isAllowedPreviewExt(actualPath);
  const st = safeStat(actualPath);

  let watchState = null;
  if (allowed) {
    watchState = ensureWatchingFile(actualPath, true);
  }

  return {
    exists: true,
    allowed,
    name: basename(actualPath),
    path: actualPath,
    originalPath: data.path,
    size: st?.size ?? 0,
    mtime: st?.mtime ?? 0,
    ext,
    type: getFileType(ext),
    watchVersion: watchState?.version ?? 0,
  };
}, 'GET');

// GET /api/file/watch-state?path=...
app.api('/api/file/watch-state', (data) => {
  const rawInput = typeof data.path === 'string' ? data.path.trim().replace(/^["']|["']$/g, '') : '';
  if (!rawInput) {
    return { exists: false, version: 0, mtime: 0, size: 0 };
  }

  const cleanKey = normWatchKey(rawInput);
  if (activeWatch.key === cleanKey && activeWatch.watcher && activeWatch.state) {
    return {
      path: activeWatch.targetPath,
      ...activeWatch.state,
    };
  }

  const actualPath = resolveExactPath(rawInput);
  if (!actualPath) {
    return { exists: false, version: 0, mtime: 0, size: 0 };
  }

  if (!isAllowedPreviewExt(actualPath)) {
    return jsonResponse({ exists: false, error: '不允许预览此类型文件' }, 403);
  }

  const state = ensureWatchingFile(actualPath, false);
  return {
    path: actualPath,
    ...state,
  };
}, 'GET');

// Server-side Spreadsheet Parser (BOM + UTF-8/GB18030 lossless CSV & XLSX, Lazy Per-Sheet)
let cachedXLSX = null;
function getBackendXLSX() {
  if (!cachedXLSX) {
    const sandbox = { window: {}, Uint8Array, ArrayBuffer, Buffer, console };
    createContext(sandbox);
    const code = readFileSync(join(HERE, 'vendor/xlsx.full.min.js'), 'utf8');
    runInContext(code, sandbox);
    cachedXLSX = sandbox.window.XLSX || sandbox.XLSX;
  }
  return cachedXLSX;
}

const MAX_WORKBOOK_CACHE = 3;
const workbookCache = new Map();

function getCachedWorkbook(key) {
  if (!workbookCache.has(key)) return null;
  const wb = workbookCache.get(key);
  workbookCache.delete(key);
  workbookCache.set(key, wb);
  return wb;
}

function setCachedWorkbook(key, wb) {
  if (workbookCache.has(key)) {
    workbookCache.delete(key);
  } else if (workbookCache.size >= MAX_WORKBOOK_CACHE) {
    const oldestKey = workbookCache.keys().next().value;
    workbookCache.delete(oldestKey);
  }
  workbookCache.set(key, wb);
}

// GET /api/file/spreadsheet?path=...&sheet=...&full=1
app.api('/api/file/spreadsheet', async (data) => {
  const actualPath = resolveExactPath(data.path);
  if (!actualPath) {
    return jsonResponse({ ok: false, error: '文件不存在或路径无效' }, 404);
  }

  if (!isSpreadsheetExt(actualPath)) {
    return jsonResponse({ ok: false, error: '不支持作为表格解析的文件类型' }, 403);
  }

  try {
    const xlsxLib = getBackendXLSX();
    const st = safeStat(actualPath);
    const cacheKey = `${actualPath}|${st?.mtime ?? 0}|${st?.size ?? 0}`;
    let wb = getCachedWorkbook(cacheKey);

    if (!wb) {
      const buf = await readFile(actualPath);
      const ext = extname(actualPath).toLowerCase();
      wb = ext === '.csv'
        ? xlsxLib.read(decodeCsvBuffer(buf), { type: 'string' })
        : xlsxLib.read(buf, { type: 'buffer' });
      setCachedWorkbook(cacheKey, wb);
    }

    const sheetNames = wb.SheetNames || [];
    if (sheetNames.length === 0) {
      return {
        ok: true,
        sheetNames: [],
        activeSheet: null,
        sheets: {},
        sheetMeta: {},
      };
    }

    const requestedSheet = typeof data.sheet === 'string' && data.sheet.length > 0 ? data.sheet : null;
    const targetSheet = (requestedSheet && sheetNames.includes(requestedSheet)) ? requestedSheet : sheetNames[0];
    const loadFull = data.full === '1' || data.full === 'true';
    const maxRows = loadFull ? 0 : DEFAULT_SHEET_MAX_ROWS;

    const ws = wb.Sheets[targetSheet];
    const rendered = ws
      ? renderWorksheetToHtml(ws, xlsxLib.utils, { maxRows })
      : { html: '', totalRows: 0, shownRows: 0, truncated: false };

    return {
      ok: true,
      sheetNames,
      activeSheet: targetSheet,
      sheets: { [targetSheet]: rendered.html },
      sheetMeta: {
        [targetSheet]: {
          totalRows: rendered.totalRows,
          shownRows: rendered.shownRows,
          truncated: rendered.truncated,
        },
      },
    };
  } catch (err) {
    console.error('[spreadsheet] Backend parse error:', err);
    return jsonResponse({ ok: false, error: err.message }, 500);
  }
}, 'GET');

// ---------------------------------------------------------------------------
// Native System Actions (Safe Spawning without cmd.exe injection)
// ---------------------------------------------------------------------------

function cleanPsStderr(raw) {
  if (!raw) return '';
  let text = String(raw).trim();
  if (text.startsWith('#< CLIXML')) {
    const errMatches = [];
    const re = /<S S="Error">([\s\S]*?)<\/S>/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      errMatches.push(m[1]);
    }
    text = errMatches.length > 0 ? errMatches.join(' ') : text.replace(/<[^>]+>/g, ' ');
    text = text
      .replace(/_x000D__x000A_/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'");
  }
  return text.replace(/\s+/g, ' ').trim();
}

function spawnDetachedAndConfirm(command, args, options = {}) {
  return new Promise((resolveResult) => {
    let settled = false;
    const finish = (result) => {
      if (!settled) {
        settled = true;
        resolveResult(result);
      }
    };

    try {
      const child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
        ...options,
      });

      child.on('error', (err) => {
        console.error(`[spawn] ${command} error:`, err);
        finish({ ok: false, error: err.message });
      });

      child.once('spawn', () => {
        try {
          child.unref();
        } catch {
          // ignore unref errors
        }
        finish({ ok: true });
      });
    } catch (err) {
      finish({ ok: false, error: err.message });
    }
  });
}

function runWinPowerShellAction(buildArgsFn, { timeoutMs = 3000 } = {}) {
  const fallbackExe = resolveWinFallbackPowerShellExe();

  const attempt = (exeOverride, allowFallback) =>
    new Promise((resolveResult) => {
      let settled = false;
      let timer = null;
      let stderrText = '';

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolveResult(result);
      };

      const { command, args } = buildArgsFn(exeOverride);
      let child;
      try {
        // Must keep detached: false on Windows so console-subsystem pwsh/powershell initializes properly.
        child = spawn(command, args, {
          detached: false,
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        if (allowFallback && command.toLowerCase() !== fallbackExe.toLowerCase()) {
          finish(attempt(fallbackExe, false));
          return;
        }
        finish({ ok: false, error: err.message });
        return;
      }

      if (child.stderr) {
        child.stderr.on('data', (chunk) => {
          if (!settled && stderrText.length < 2048) {
            stderrText += chunk.toString('utf8').slice(0, 2048 - stderrText.length);
          }
        });
      }

      child.on('error', (err) => {
        console.error(`[ps-action] ${command} error:`, err);
        if (!settled && allowFallback && command.toLowerCase() !== fallbackExe.toLowerCase()) {
          finish(attempt(fallbackExe, false));
          return;
        }
        finish({ ok: false, error: err.message });
      });

      child.on('close', (code) => {
        if (code === 0) {
          finish({ ok: true });
        } else {
          const cleanErr = cleanPsStderr(stderrText) || `PowerShell exited with code ${code}`;
          console.error(`[ps-action] ${command} failed (${code}):`, cleanErr);
          finish({ ok: false, error: cleanErr });
        }
      });

      timer = setTimeout(() => {
        if (!settled) {
          try {
            child.unref();
          } catch {
            // ignore unref errors
          }
          finish({ ok: true });
        }
      }, timeoutMs);
    });

  return attempt(undefined, true);
}

function runCommandExpectZero(command, args, { timeoutMs = 2500, env } = {}) {
  return new Promise((resolveResult) => {
    let settled = false;
    let timer = null;
    let stderrText = '';

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolveResult(result);
    };

    let child;
    try {
      child = spawn(command, args, {
        detached: false,
        stdio: ['ignore', 'ignore', 'pipe'],
        env,
      });
    } catch (err) {
      finish({ ok: false, error: err.message });
      return;
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (!settled && stderrText.length < 1024) {
          stderrText += chunk.toString('utf8').slice(0, 1024 - stderrText.length);
        }
      });
    }

    child.on('error', (err) => {
      finish({ ok: false, error: err.message });
    });

    child.on('close', (code) => {
      if (code === 0) {
        finish({ ok: true });
      } else {
        finish({
          ok: false,
          error: stderrText.trim() || `${command} exited with code ${code}`,
        });
      }
    });

    timer = setTimeout(() => {
      if (!settled) {
        try {
          child.kill();
        } catch {
          // ignore kill errors
        }
        finish({ ok: false, error: `${command} timeout` });
      }
    }, timeoutMs);
  });
}

function pipeTextToClipboardTool(command, args, text, { timeoutMs = 2500, env } = {}) {
  return new Promise((resolveResult) => {
    let settled = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolveResult(result);
    };

    let child;
    try {
      // Keep stdout/stderr ignored so clipboard fork daemons (xclip/wl-copy) do not hold pipes open.
      child = spawn(command, args, {
        detached: false,
        stdio: ['pipe', 'ignore', 'ignore'],
        env,
      });
    } catch (err) {
      finish({ ok: false, error: err.message });
      return;
    }

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Prevent unhandled EPIPE if target tool is missing (ENOENT) or exits early.
      });
    }

    child.on('error', (err) => {
      finish({ ok: false, error: err.message });
    });

    child.on('close', (code) => {
      if (code === 0) {
        finish({ ok: true });
      } else {
        finish({ ok: false, error: `${command} exited with code ${code}` });
      }
    });

    timer = setTimeout(() => {
      if (!settled) {
        try {
          child.kill();
        } catch {
          // ignore kill errors
        }
        finish({ ok: false, error: `${command} timeout` });
      }
    }, timeoutMs);

    try {
      if (child.stdin) {
        child.stdin.end(String(text), 'utf8');
      }
    } catch (err) {
      finish({ ok: false, error: err.message });
    }
  });
}

// POST /api/action/open-default { path }
app.api('/api/action/open-default', async (data) => {
  const actualPath = resolveExactPath(data.path);
  if (!actualPath) {
    return { ok: false, error: '文件不存在或路径无效' };
  }

  const absPath = resolve(actualPath);
  const currentPlatform = platform();

  try {
    let result;
    if (currentPlatform === 'win32') {
      result = await runWinPowerShellAction((exe) => buildWinOpenArgs(absPath, exe));
    } else if (currentPlatform === 'darwin') {
      result = await spawnDetachedAndConfirm('open', [absPath]);
    } else {
      result = await spawnDetachedAndConfirm('xdg-open', [absPath]);
    }

    if (!result.ok) {
      return { ok: false, error: result.error || '打开失败' };
    }
    return { ok: true, message: `已在系统默认程序中打开：${basename(absPath)}` };
  } catch (err) {
    console.error('[open-default] Failed:', err);
    return { ok: false, error: err.message };
  }
});

// POST /api/action/reveal { path }
app.api('/api/action/reveal', async (data) => {
  const actualPath = resolveExactPath(data.path);
  if (!actualPath) {
    return { ok: false, error: '文件不存在或路径无效' };
  }

  const absPath = resolve(actualPath);
  const currentPlatform = platform();

  try {
    if (currentPlatform === 'win32') {
      const { command, args, verbatim } = buildWinRevealArgs(absPath);
      const result = await spawnDetachedAndConfirm(command, args, {
        detached: true,
        stdio: 'ignore',
        windowsVerbatimArguments: !!verbatim,
      });
      if (!result.ok) {
        return { ok: false, error: result.error || '定位失败' };
      }
      return { ok: true, message: `已在资源管理器中高亮定位：${basename(absPath)}` };
    }

    if (currentPlatform === 'darwin') {
      const { command, args } = buildMacRevealArgs(absPath);
      const result = await spawnDetachedAndConfirm(command, args);
      if (!result.ok) {
        return { ok: false, error: result.error || '定位失败' };
      }
      return { ok: true, message: `已在访达（Finder）中高亮定位：${basename(absPath)}` };
    }

    const revealChain = buildLinuxRevealChain(absPath);
    let lastError = '';
    for (const step of revealChain) {
      if (step.mode === 'dbus') {
        const res = await runCommandExpectZero(step.command, step.args, { timeoutMs: 2500 });
        if (res.ok) {
          return { ok: true, message: `已在文件管理器中高亮定位：${basename(absPath)}` };
        }
        lastError = res.error || lastError;
      } else {
        const res = await spawnDetachedAndConfirm(step.command, step.args);
        if (res.ok) {
          return { ok: true, message: `已在文件管理器中打开所在目录：${basename(absPath)}` };
        }
        lastError = res.error || lastError;
      }
    }

    return { ok: false, error: lastError || '定位失败' };
  } catch (err) {
    console.error('[reveal] Failed:', err);
    return { ok: false, error: err.message };
  }
});

// POST /api/action/copy-clipboard { text }
app.api('/api/action/copy-clipboard', async (data) => {
  const text = data.text;
  if (!text) {
    return { ok: false, error: '文本内容为空' };
  }

  const currentPlatform = platform();
  if (currentPlatform === 'win32') {
    return new Promise((resolveResult) => {
      const fallbackExe = resolveWinFallbackPowerShellExe();
      const runClipboard = (exeOverride, allowFallback) => {
        const { command, args } = buildWinClipboardArgs(text, exeOverride);
        execFile(command, args, { windowsHide: true }, (err) => {
          if (err) {
            if (allowFallback && command.toLowerCase() !== fallbackExe.toLowerCase()) {
              runClipboard(fallbackExe, false);
              return;
            }
            console.error('[copy-clipboard] Failed:', err);
            resolveResult({ ok: false, error: err.message });
          } else {
            resolveResult({ ok: true, message: '已成功复制到系统剪贴板' });
          }
        });
      };
      runClipboard(undefined, true);
    });
  }

  if (currentPlatform === 'darwin') {
    const res = await pipeTextToClipboardTool('pbcopy', [], text, {
      env: buildMacUtf8Env(process.env),
    });
    if (!res.ok) {
      console.error('[copy-clipboard] macOS pbcopy failed:', res.error);
      return { ok: false, error: res.error || '复制失败' };
    }
    return { ok: true, message: '已复制到剪贴板' };
  }

  const clipboardChain = buildLinuxClipboardChain(process.env);
  const errors = [];
  for (const step of clipboardChain) {
    const res = await pipeTextToClipboardTool(step.command, step.args, text);
    if (res.ok) {
      return { ok: true, message: '已复制到剪贴板' };
    }
    errors.push(`${step.command}: ${res.error}`);
  }
  console.error('[copy-clipboard] Linux clipboard tools failed:', errors.join('; '));
  return { ok: false, error: '未检测到可用的剪贴板工具（wl-copy / xclip / xsel）' };
});

app.run();

try {
  zhTitleService.start();
} catch (err) {
  console.error('[zh-title] Failed to start service:', err);
}

// Idle warmup for backend XLSX engine to avoid cold vm compilation on first open
const warmupTimer = setTimeout(() => {
  try {
    getBackendXLSX();
  } catch {
    // ignore warmup failure; will retry lazily on demand
  }
}, 1500);
if (typeof warmupTimer.unref === 'function') {
  warmupTimer.unref();
}
