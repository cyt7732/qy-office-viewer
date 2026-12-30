// QY Office Viewer - Frontend Logic
// Communicates with Sidecar backend & Antigravity host bridge

const sidecar = window.sidecar;
const $ = (id) => document.getElementById(id);
const CLIENT_PLATFORM = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '';
const IS_WINDOWS = /win/i.test(CLIENT_PLATFORM);
const IS_MAC = /mac/i.test(CLIENT_PLATFORM);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const DEFAULT_SHEET_MAX_ROWS = 2000;

let currentFile = null;
let currentZoom = 100;
let isAutoFit = true;
let currentDocNaturalWidth = 816;
let currentPdfNaturalWidth = 595;
let activeSheetName = null;
let toastTimer = null;

const viewerOptions = {
  watchEnabled: true,
  spreadsheetMode: 'auto', // 'auto' | 'client'
};

const sheetState = {
  mode: 'backend', // 'backend' | 'client'
  filePath: null,
  sheetNames: [],
  cache: Object.create(null), // sheetName -> { html, totalRows, shownRows, truncated }
  workbook: null,
};

// Concurrency cancellation tokens (prevent interleaved/stale renders & switches)
let activeOpenSeq = 0;
let activeRenderToken = 0;
let activeSheetSwitchToken = 0;

// URL & Query Routing State
let lastKnownSearch = '';

// Adaptive Watch State Check
let isCheckingModification = false;
let lastCheckTime = 0;
let lastActivityTime = Date.now();
let heartbeatTimer = null;

// Script Lazy-Loader Cache
const loadedScripts = new Map();

// PDF Lazy & TextLayer State
const pdfState = {
  doc: null,
  observer: null,
  pages: [],
  scale: 1.0,
  zoomDebounceTimer: null,
  visiblePages: new Set(),
};

// ---------------------------------------------------------------------------
// Helpers & Toasts
// ---------------------------------------------------------------------------
function toast(message, type = 'info') {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast ${type}`;
  el.style.display = 'flex';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.style.display = 'none';
  }, 3200);
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

function formatDate(timestamp) {
  if (!timestamp) return '';
  const d = new Date(timestamp);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function callApi(path, { method = 'GET', body } = {}) {
  const res = await sidecar.fetch(path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `${res.status} ${res.statusText}`);
  }
  return data;
}

function parseBoolFlag(raw, defaultValue = true) {
  if (raw === null || raw === undefined || raw === '') return defaultValue;
  const v = String(raw).trim().toLowerCase();
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true;
  return defaultValue;
}

function getUrlParams() {
  try {
    const params = new URLSearchParams(window.location.search);
    const file = params.get('file') || params.get('path') || null;
    const timestamp = params.get('_t') || params.get('t') || null;
    const watch = parseBoolFlag(params.get('watch'), true);
    const spreadsheetRaw = (params.get('spreadsheet') || 'auto').trim().toLowerCase();
    const spreadsheet = spreadsheetRaw === 'client' ? 'client' : 'auto';
    return { file, timestamp, watch, spreadsheet };
  } catch {
    return { file: null, timestamp: null, watch: true, spreadsheet: 'auto' };
  }
}

function resetSheetState() {
  activeSheetSwitchToken++;
  sheetState.mode = 'backend';
  sheetState.filePath = null;
  sheetState.sheetNames = [];
  sheetState.cache = Object.create(null);
  sheetState.workbook = null;
  activeSheetName = null;
}

function clearViewportDomOnly() {
  const docxTarget = $('docx-render-target');
  if (docxTarget) docxTarget.innerHTML = '';
  const sheetTabs = $('sheet-tabs');
  if (sheetTabs) sheetTabs.innerHTML = '';
  const tableWrapper = $('xlsx-table-wrapper');
  if (tableWrapper) tableWrapper.innerHTML = '';
  const pdfContainer = $('pdf-pages-container');
  if (pdfContainer) pdfContainer.innerHTML = '';
  const textView = $('text-view');
  if (textView) textView.textContent = '';
}

function clearDocumentView() {
  activeOpenSeq++;
  activeRenderToken++;
  cleanupPdfState();
  resetSheetState();
  clearViewportDomOnly();
  currentFile = null;
  updateButtonsState(null);
  updateMetaDisplay(null);
  $('header-status').textContent = '就绪';
  hideAllViewports();
  $('zoom-controls').style.display = 'none';
}

function notifyHostReady() {
  if (window.parent && window.parent !== window) {
    try {
      window.parent.postMessage({ type: 'qy-viewer:ready' }, '*');
    } catch {}
  }
}

function normPath(p) {
  const normalized = (p || '').replace(/\\/g, '/');
  return IS_WINDOWS ? normalized.toLowerCase() : normalized;
}

function getBaseName(p) {
  return (p || '').split(/[\/\\]/).pop() || '';
}

function clampScale(scale) {
  return Math.max(0.25, Math.min(3.0, scale));
}

function decodeTextBuffer(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  if (bytes.length === 0) return '';

  // UTF-8 BOM
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  // UTF-16LE BOM
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  // UTF-16BE BOM
  if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
    const payload = bytes.subarray(2);
    const evenLen = payload.length - (payload.length % 2);
    const swapped = new Uint8Array(evenLen);
    for (let i = 0; i < evenLen; i += 2) {
      swapped[i] = payload[i + 1];
      swapped[i + 1] = payload[i];
    }
    return new TextDecoder('utf-16le').decode(swapped);
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('gb18030').decode(bytes);
  }
}

// ---------------------------------------------------------------------------
// On-Demand Vendor Script Loader
// ---------------------------------------------------------------------------
function loadScriptOnce(src) {
  if (loadedScripts.has(src)) {
    return loadedScripts.get(src);
  }

  const promise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      loadedScripts.delete(src);
      reject(new Error(`加载离线渲染引擎失败: ${src}`));
    };
    document.head.appendChild(script);
  });

  loadedScripts.set(src, promise);
  return promise;
}

async function ensureDocxEngine() {
  if (!window.JSZip) {
    await loadScriptOnce('/vendor/jszip.min.js');
  }
  if (!window.docx || !window.docx.renderAsync) {
    await loadScriptOnce('/vendor/docx-preview.min.js');
  }
  if (!window.docx || !window.docx.renderAsync) {
    throw new Error('docx-preview 引擎未就绪');
  }
}

async function ensureXlsxEngine() {
  if (!window.XLSX) {
    await loadScriptOnce('/vendor/xlsx.full.min.js');
  }
  if (!window.XLSX) {
    throw new Error('XLSX 引擎未就绪');
  }
}

async function ensurePdfEngine() {
  if (!window.pdfjsLib) {
    await loadScriptOnce('/vendor/pdf.min.js');
  }
  if (!window.pdfjsLib) {
    throw new Error('PDF 离线引擎 (pdf.min.js) 尚未完成加载');
  }
  if (!window.pdfjsLib.GlobalWorkerOptions.workerSrc) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.js';
  }
}

// ---------------------------------------------------------------------------
// View State Capture & Restore (Hot-Reload Scroll/Sheet Preservation)
// ---------------------------------------------------------------------------
function getActiveScrollElement() {
  if ($('docx-wrapper').style.display !== 'none') return $('viewport-container');
  if ($('pdf-wrapper').style.display !== 'none') return $('pdf-wrapper');
  if ($('xlsx-wrapper').style.display !== 'none') return $('xlsx-table-wrapper');
  if ($('text-view').style.display !== 'none') return $('text-view');
  return null;
}

function captureViewState() {
  const scrollEl = getActiveScrollElement();
  const scrollTop = scrollEl ? scrollEl.scrollTop : 0;
  const scrollLeft = scrollEl ? scrollEl.scrollLeft : 0;
  const maxScroll = scrollEl ? Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight) : 0;
  const scrollRatio = maxScroll > 0 ? scrollTop / maxScroll : 0;

  return {
    filePath: currentFile ? normPath(currentFile.path) : null,
    scrollTop,
    scrollLeft,
    scrollRatio,
    activeSheetName,
    isAutoFit,
    scale: currentZoom / 100,
  };
}

function restoreScrollPosition(scrollEl, viewState) {
  if (!scrollEl || !viewState) return;
  const applyScroll = () => {
    const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    if (maxScroll > 0 && viewState.scrollRatio > 0) {
      scrollEl.scrollTop = Math.min(maxScroll, Math.round(viewState.scrollRatio * maxScroll));
    } else if (viewState.scrollTop > 0) {
      scrollEl.scrollTop = Math.min(maxScroll, viewState.scrollTop);
    }
    if (viewState.scrollLeft > 0) {
      scrollEl.scrollLeft = viewState.scrollLeft;
    }
  };
  applyScroll();
  requestAnimationFrame(applyScroll);
}

// ---------------------------------------------------------------------------
// Document Route & Synchronizer
// ---------------------------------------------------------------------------
async function openDocumentByPath(
  targetPath,
  { force = false, watch, spreadsheet, clearBeforeLoad = false } = {}
) {
  if (watch !== undefined) {
    viewerOptions.watchEnabled = Boolean(watch);
    startAdaptiveHeartbeat();
  }
  if (spreadsheet !== undefined) {
    viewerOptions.spreadsheetMode = spreadsheet === 'client' ? 'client' : 'auto';
  }

  const reqSeq = ++activeOpenSeq;

  if (!targetPath) {
    if (!currentFile || clearBeforeLoad) {
      cleanupPdfState();
      resetSheetState();
      clearViewportDomOnly();
      currentFile = null;
      showEmptyState(
        '未指定预览文档',
        '请在对话中点击文档胶囊打开，或将本地文件拖入此处'
      );
      updateButtonsState(null);
      updateMetaDisplay(null);
      $('header-status').textContent = '就绪';
    }
    return;
  }

  const prevFile = currentFile;
  const isSameFile = Boolean(prevFile && normPath(prevFile.path) === normPath(targetPath));
  const shouldClearImmediately = !isSameFile || (clearBeforeLoad && force);
  const preserveViewState = isSameFile && !clearBeforeLoad ? captureViewState() : null;

  if (shouldClearImmediately) {
    activeRenderToken++;
    cleanupPdfState();
    resetSheetState();
    clearViewportDomOnly();
    currentFile = null;
    updateButtonsState(null);
    updateMetaDisplay(null);
    showLoading(`正在载入 ${getBaseName(targetPath) || '文档'}...`);
  }

  let meta = null;
  try {
    meta = await callApi(`/api/file/meta?path=${encodeURIComponent(targetPath)}&_t=${Date.now()}`);
  } catch (err) {
    console.warn('[openDocumentByPath] Meta query notice:', err);
  }

  if (reqSeq !== activeOpenSeq) return;

  if (meta && meta.exists === false) {
    showMissingFileState(targetPath, meta.candidates || []);
    return;
  }

  if (meta && meta.allowed === false) {
    activeRenderToken++;
    cleanupPdfState();
    resetSheetState();
    clearViewportDomOnly();
    currentFile = null;
    updateButtonsState(null);
    updateMetaDisplay(null);
    $('header-status').textContent = '不支持';
    showEmptyState(`暂不支持预览 ${meta.ext || '该'} 类型文件`, '仅支持常见 Office 与文本格式预览');
    return;
  }

  if (isSameFile && !force) {
    if (meta && prevFile.mtime && meta.mtime === prevFile.mtime && meta.size === prevFile.size) {
      return;
    }
  }

  const effectivePath = meta?.path || targetPath;
  const name = meta?.name || getBaseName(effectivePath);
  const ext = meta?.ext || (name.includes('.') ? '.' + name.split('.').pop().toLowerCase() : '');

  let watchVersion = prevFile?.watchVersion ?? 0;
  if (typeof meta?.watchVersion === 'number') {
    watchVersion = meta.watchVersion;
  } else if (!viewerOptions.watchEnabled) {
    watchVersion = 0;
  } else {
    try {
      const ws = await callApi(`/api/file/watch-state?path=${encodeURIComponent(effectivePath)}&_t=${Date.now()}`);
      if (reqSeq !== activeOpenSeq) return;
      if (ws && typeof ws.version === 'number') watchVersion = ws.version;
    } catch {
      // ignore initial watch-state error
    }
  }

  const fileInfo = {
    name,
    path: effectivePath,
    originalRequestedPath: targetPath,
    ext,
    size: meta?.size || 0,
    mtime: meta?.mtime || Date.now(),
    watchVersion,
  };

  markUserActivity();
  await loadFile(fileInfo, { preserveViewState });
}

async function syncWithUrl(force = false) {
  const { file: urlFile, watch, spreadsheet } = getUrlParams();
  lastKnownSearch = window.location.search || '';
  await openDocumentByPath(urlFile, { force, watch, spreadsheet });
}

async function reloadCurrentDocument(showToastNotice = true) {
  if (!currentFile || !currentFile.path || currentFile.isMemoryOnly) return;

  const preserveViewState = captureViewState();

  try {
    const meta = await callApi(`/api/file/meta?path=${encodeURIComponent(currentFile.path)}&_t=${Date.now()}`);
    if (meta && meta.exists === false) {
      showMissingFileState(currentFile.path, meta.candidates || []);
      return;
    }
    if (meta && meta.exists) {
      currentFile.size = meta.size;
      currentFile.mtime = meta.mtime;
      if (typeof meta.watchVersion === 'number') {
        currentFile.watchVersion = meta.watchVersion;
      }
    }
    if (viewerOptions.watchEnabled && typeof meta?.watchVersion !== 'number') {
      const ws = await callApi(`/api/file/watch-state?path=${encodeURIComponent(currentFile.path)}&_t=${Date.now()}`);
      if (ws && typeof ws.version === 'number') {
        currentFile.watchVersion = ws.version;
      }
    }
  } catch (err) {
    console.warn('[reloadCurrentDocument] meta fetch notice:', err);
  }

  await loadFile(currentFile, { preserveViewState });
  if (showToastNotice) {
    toast('已重新载入最新文档', 'success');
  }
}

// ---------------------------------------------------------------------------
// Adaptive File Change Watcher (Powered by Backend fs.watch + watch-state)
// ---------------------------------------------------------------------------
function markUserActivity() {
  lastActivityTime = Date.now();
}

async function checkAndReloadIfModified(force = false) {
  if (!viewerOptions.watchEnabled) return;
  if (!currentFile || !currentFile.path || currentFile.isMemoryOnly) return;
  if (!force && document.hidden) return;

  const now = Date.now();
  if (!force && now - lastCheckTime < 1000) return;
  if (isCheckingModification) return;

  lastCheckTime = now;
  isCheckingModification = true;

  try {
    const state = await callApi(`/api/file/watch-state?path=${encodeURIComponent(currentFile.path)}&_t=${now}`);
    if (!state) return;

    if (state.exists === false) {
      const missingPath = currentFile.path;
      let candidates = [];
      try {
        const meta = await callApi(`/api/file/meta?path=${encodeURIComponent(missingPath)}&_t=${now}`);
        candidates = meta?.candidates || [];
      } catch {}
      showMissingFileState(missingPath, candidates);
      return;
    }

    const versionChanged = typeof state.version === 'number' && state.version !== currentFile.watchVersion;
    const mtimeChanged = state.mtime && state.mtime !== currentFile.mtime;
    const sizeChanged = state.size !== undefined && state.size !== currentFile.size;

    if (versionChanged || mtimeChanged || sizeChanged) {
      const preserveViewState = captureViewState();
      currentFile.size = state.size;
      currentFile.mtime = state.mtime;
      currentFile.watchVersion = state.version ?? currentFile.watchVersion;
      await loadFile(currentFile, { preserveViewState });
      toast('文档已更新，已自动载入最新内容', 'success');
    }
  } catch {
    // ignore silent probe failure
  } finally {
    isCheckingModification = false;
  }
}

function startAdaptiveHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (!viewerOptions.watchEnabled) {
    heartbeatTimer = null;
    return;
  }
  let tick = 0;
  heartbeatTimer = setInterval(() => {
    if (!viewerOptions.watchEnabled || document.hidden || !currentFile || !currentFile.path || currentFile.isMemoryOnly) return;
    tick++;
    const idleSeconds = (Date.now() - lastActivityTime) / 1000;
    if (idleSeconds <= 30) {
      checkAndReloadIfModified();
    } else if (tick % 3 === 0) {
      // Every ~9-10s when reading calmly while visible
      checkAndReloadIfModified();
    }
  }, 3000);
}

// ---------------------------------------------------------------------------
// Load and Render File
// ---------------------------------------------------------------------------
async function loadFile(fileInfo, { preserveViewState = null } = {}) {
  if (!fileInfo || !fileInfo.path) return;
  const token = ++activeRenderToken;

  cleanupPdfState();
  resetSheetState();

  currentFile = fileInfo;
  updateButtonsState(fileInfo);
  updateMetaDisplay(fileInfo);

  const ext = (fileInfo.ext || '').toLowerCase();
  let typeLabel = 'Office 预览';
  if (ext === '.docx' || ext === '.doc') typeLabel = 'Word 文档';
  else if (ext === '.xlsx' || ext === '.xls' || ext === '.csv') typeLabel = 'Excel 表格';
  else if (ext === '.pdf') typeLabel = 'PDF 文档';
  else if (ext === '.txt' || ext === '.md' || ext === '.json') typeLabel = '文本预览';
  $('header-status').textContent = typeLabel;

  showLoading(`正在载入 ${fileInfo.name}...`);

  try {
    if (ext === '.docx') {
      await renderDocx(fileInfo.path, token, preserveViewState);
    } else if (ext === '.xlsx' || ext === '.xls' || ext === '.csv') {
      await renderSpreadsheet(fileInfo.path, ext, token, preserveViewState);
    } else if (ext === '.pdf') {
      await renderPdf(fileInfo.path, token, preserveViewState);
    } else if (ext === '.txt' || ext === '.md' || ext === '.json') {
      await renderTextDocument(fileInfo.path, ext, token, preserveViewState);
    } else {
      showEmptyState(
        `暂不支持在侧边栏直接预览 ${ext} 文件`,
        '请使用顶部「打开」按钮在本地默认程序中打开。'
      );
    }
  } catch (err) {
    if (token !== activeRenderToken) return;
    console.error('[render] Error:', err);
    showEmptyState(`渲染出错: ${err.message}`);
    toast(`渲染失败: ${err.message}`, 'error');
  }
}

function updateButtonsState(file) {
  const hasRealPath = !!(file && file.path && !file.isMemoryOnly);
  $('btn-open-default').disabled = !hasRealPath;
  $('btn-reveal').disabled = !hasRealPath;
  $('btn-copy-path').disabled = !hasRealPath;

  if (file) {
    const ext = (file.ext || '').toLowerCase();
    let label = '打开';
    if (ext === '.docx' || ext === '.doc') label = 'Word 打开';
    else if (ext === '.xlsx' || ext === '.xls' || ext === '.csv') label = 'Excel 打开';
    else if (ext === '.pdf') label = 'PDF 打开';
    $('btn-open-label').textContent = label;

    if (hasRealPath) {
      const revealLabel = IS_WINDOWS ? '资源管理器' : (IS_MAC ? '访达（Finder）' : '文件管理器');
      $('btn-open-default').title = `在系统默认程序中打开：${file.name}`;
      $('btn-reveal').title = `在${revealLabel}中定位：${file.name}`;
      $('btn-copy-path').title = `复制绝对路径：${file.path}`;
    } else {
      $('btn-open-default').title = '拖放的内存文件无本地完整路径';
      $('btn-reveal').title = '拖放的内存文件无本地完整路径';
      $('btn-copy-path').title = '拖放的内存文件无本地完整路径';
    }
  } else {
    $('btn-open-label').textContent = '打开';
    $('btn-open-default').title = '在系统默认程序中打开';
  }
}

function updateMetaDisplay(file) {
  if (!file) {
    $('file-meta-text').textContent = '未选择文件';
    return;
  }
  const parts = [
    file.name,
    formatBytes(file.size),
    formatDate(file.mtime),
  ];
  $('file-meta-text').textContent = parts.filter(Boolean).join(' · ');
}

async function fetchRawArrayBuffer(filePath, fallbackErrMsg) {
  const res = await sidecar.fetch(`/api/file/raw?path=${encodeURIComponent(filePath)}&_t=${Date.now()}`);
  if (!res.ok) {
    let errMsg = fallbackErrMsg || '无法读取文件内容 (文件可能不存在或无法访问)';
    try {
      const errJson = await res.json();
      if (errJson && errJson.error) errMsg = errJson.error;
    } catch {}
    throw new Error(errMsg);
  }
  return res.arrayBuffer();
}

// ---------------------------------------------------------------------------
// 1. DOCX Renderer
// ---------------------------------------------------------------------------
function containsUtf16LeAscii(bytes, ascii) {
  if (!bytes || bytes.length < ascii.length * 2) return false;
  const patternLen = ascii.length * 2;
  const limit = bytes.length - patternLen;
  outer: for (let i = 0; i <= limit; i++) {
    for (let j = 0; j < ascii.length; j++) {
      if (bytes[i + j * 2] !== ascii.charCodeAt(j) || bytes[i + j * 2 + 1] !== 0) {
        continue outer;
      }
    }
    return true;
  }
  return false;
}

function hasZipEndOfCentralDirectory(bytes) {
  if (!bytes || bytes.length < 22) return false;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4B &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      return true;
    }
  }
  return false;
}

function inspectDocxBuffer(arrayBuffer) {
  const bytes = arrayBuffer instanceof Uint8Array
    ? arrayBuffer
    : (arrayBuffer instanceof ArrayBuffer ? new Uint8Array(arrayBuffer) : new Uint8Array(0));

  if (bytes.length === 0) {
    return { kind: 'invalid_docx', realExt: '', label: '空文件或损坏文档' };
  }

  // %PDF-
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2D
  ) {
    return { kind: 'pdf', realExt: '.pdf', label: 'PDF 文档' };
  }

  // PK\x03\x04 + EOCD
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4B &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04 &&
    hasZipEndOfCentralDirectory(bytes)
  ) {
    return { kind: 'ooxml_zip', realExt: '.docx', label: 'OOXML 文档' };
  }

  // OLE2 Compound File: D0 CF 11 E0 A1 B1 1A E1
  if (
    bytes.length >= 8 &&
    bytes[0] === 0xD0 &&
    bytes[1] === 0xCF &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xE0 &&
    bytes[4] === 0xA1 &&
    bytes[5] === 0xB1 &&
    bytes[6] === 0x1A &&
    bytes[7] === 0xE1
  ) {
    if (containsUtf16LeAscii(bytes, 'EncryptedPackage') || containsUtf16LeAscii(bytes, 'EncryptionInfo')) {
      return { kind: 'ole2_encrypted', realExt: '.docx', label: '加密 Word 文档' };
    }
    if (containsUtf16LeAscii(bytes, 'WordDocument')) {
      return { kind: 'ole2_doc', realExt: '.doc', label: '旧版 Word (.doc)' };
    }
    if (containsUtf16LeAscii(bytes, 'Workbook') || containsUtf16LeAscii(bytes, 'Book')) {
      return { kind: 'ole2_xls', realExt: '.xls', label: '旧版 Excel (.xls)' };
    }
    if (containsUtf16LeAscii(bytes, 'PowerPoint Document')) {
      return { kind: 'ole2_ppt', realExt: '.ppt', label: '旧版 PowerPoint (.ppt)' };
    }
    return { kind: 'ole2_other', realExt: '.doc', label: '旧版 Office 二进制文档' };
  }

  const headLen = Math.min(bytes.length, 2048);
  const headText = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes.subarray(0, headLen))
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();

  if (headText.startsWith('{\\rtf')) {
    return { kind: 'rtf', realExt: '.rtf', label: 'RTF 富文本文档' };
  }
  if (
    headText.startsWith('mime-version:') ||
    (headText.startsWith('from:') && headText.includes('multipart/related'))
  ) {
    return { kind: 'mhtml', realExt: '.mht', label: 'MHTML 网页文档' };
  }
  if (
    headText.startsWith('<!doctype html') ||
    headText.startsWith('<html') ||
    headText.startsWith('<head') ||
    headText.startsWith('<body') ||
    headText.startsWith('<meta') ||
    headText.slice(0, 512).includes('<html')
  ) {
    return { kind: 'html', realExt: '.html', label: 'HTML 网页文档' };
  }
  if (headText.startsWith('<?xml')) {
    return { kind: 'word_xml', realExt: '.xml', label: 'Word XML 文档' };
  }

  return { kind: 'invalid_docx', realExt: '', label: '非标准 DOCX 文件' };
}

function isConvertibleDocxFallbackKind(kind) {
  return (
    kind === 'ole2_doc' ||
    kind === 'ole2_other' ||
    kind === 'rtf' ||
    kind === 'html' ||
    kind === 'mhtml' ||
    kind === 'word_xml'
  );
}

function formatDocxRenderError(err) {
  const msg = String(err?.message || err || '');
  if (/end of central directory|is this a zip file|corrupted zip/i.test(msg)) {
    return new Error('该 .docx 文件压缩结构不完整或已损坏，请点击顶部「Word 打开」查看。');
  }
  return err instanceof Error ? err : new Error(msg || 'Word 文档渲染失败');
}

async function renderDocx(filePath, token, preserveViewState = null) {
  const arrayBuffer = await fetchRawArrayBuffer(filePath, '无法读取文件内容 (文件可能不存在或无法访问)');
  if (token !== activeRenderToken) return;

  await mountDocxBuffer(arrayBuffer, token, preserveViewState, { filePath });
}

async function mountDocxBuffer(arrayBuffer, token, preserveViewState = null, { filePath = null } = {}) {
  const info = inspectDocxBuffer(arrayBuffer);

  if (info.kind === 'pdf') {
    await mountPdfBuffer(arrayBuffer, token, preserveViewState);
    return;
  }

  if (info.kind === 'ole2_encrypted') {
    showEmptyState(
      '该 Word 文档已加密或受密码保护，无法直接预览',
      '请点击顶部「Word 打开」输入密码查看。'
    );
    return;
  }

  if (isConvertibleDocxFallbackKind(info.kind)) {
    if (filePath) {
      showLoading(`检测到该 .docx 实际为${info.label}，正在转换版式预览...`);
      try {
        const res = await sidecar.fetch(`/api/file/docx-fallback-pdf?path=${encodeURIComponent(filePath)}&_t=${Date.now()}`);
        if (token !== activeRenderToken) return;

        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && contentType.includes('application/pdf')) {
          const pdfBuf = await res.arrayBuffer();
          if (token !== activeRenderToken) return;
          await mountPdfBuffer(pdfBuf, token, preserveViewState);
          return;
        }
      } catch (fallbackErr) {
        console.warn('[mountDocxBuffer] Fallback PDF conversion unavailable:', fallbackErr);
      }
      if (token !== activeRenderToken) return;
    }

    showEmptyState(
      `该文件虽以 .docx 命名，但实际为${info.label}格式`,
      '无法使用 docx 引擎直接解析，请点击顶部「Word 打开」在本地 Word / WPS 中查看。'
    );
    return;
  }

  if (info.kind !== 'ooxml_zip') {
    showEmptyState(
      '该 .docx 文件格式异常或内容不完整',
      '文件内容不是标准的 OOXML (.docx) 压缩包，请点击顶部「Word 打开」尝试查看。'
    );
    return;
  }

  await ensureDocxEngine();
  if (token !== activeRenderToken) return;

  hideAllViewports();
  $('docx-wrapper').style.display = 'flex';
  $('zoom-controls').style.display = 'flex';

  const container = $('docx-render-target');
  container.innerHTML = '';

  try {
    await window.docx.renderAsync(arrayBuffer, container, null, {
      inWrapper: true,
      ignoreWidth: false,
      ignoreHeight: true,
      renderHeaders: true,
      renderFooters: true,
      renderFootnotes: true,
      renderEndnotes: true,
      useBase64URL: true,
      experimental: true,
    });
  } catch (err) {
    throw formatDocxRenderError(err);
  }

  if (token !== activeRenderToken) return;

  // Single-pass conservative signature alignment (never touches tables/headers/footers/body)
  fixDocxSignatures(container);

  const section = container.querySelector('section.docx');
  currentDocNaturalWidth = section ? (section.offsetWidth || 816) : 816;

  if (preserveViewState && !preserveViewState.isAutoFit && preserveViewState.scale > 0) {
    isAutoFit = false;
    applyDocxZoom(clampScale(preserveViewState.scale));
  } else {
    isAutoFit = true;
    requestAnimationFrame(() => {
      if (token !== activeRenderToken) return;
      fitDocxToWidth();
    });
  }

  if (preserveViewState) {
    restoreScrollPosition($('viewport-container'), preserveViewState);
  } else {
    $('viewport-container').scrollTop = 0;
  }
}

// Conservative Government Signature Post-Processor (GB/T 9704-2012)
function fixDocxSignatures(container) {
  if (!container) return;
  const bodyRoot = container.querySelector('section.docx > article') || container.querySelector('section.docx') || container;

  // Exclude paragraphs inside tables, headers, footers, or lists
  const allEligible = Array.from(bodyRoot.querySelectorAll('p')).filter(
    (p) => !p.closest('table, header, footer, li')
  );
  if (allEligible.length === 0) return;

  // Only inspect the trailing tail of the document (last 15 non-empty paragraphs)
  const nonEmptyTail = allEligible
    .filter((p) => (p.textContent || '').replace(/[\s\u3000\u00a0]+/g, '').length > 0)
    .slice(-15);

  const dateRegex = /^[〇一二三四五六七八九十零0-9]{4}\s*年\s*[一二三四五六七八九十0-9]{1,2}\s*月\s*[一二三四五六七八九十0-9]{1,2}\s*日$/;
  const sentencePunctRegex = /[，。、；：？！,.;:?!]/;
  const orgSuffixRegex = /(?:公司|党委|办公室|纪委|工会|委员会|支部|部门|部|处|科|局|组|团委|支公司|分公司|中心)$/;

  for (let i = nonEmptyTail.length - 1; i >= 0; i--) {
    const p = nonEmptyTail[i];
    if (p.classList.contains('gov-signature-line')) continue;

    const rawText = (p.innerText || p.textContent || '').trim();
    if (sentencePunctRegex.test(rawText)) continue;

    const cleanText = rawText.replace(/[\s\t\u3000\u00a0]+/g, '');
    if (!dateRegex.test(cleanText)) continue;

    const sigGroup = [p];
    let j = i - 1;
    while (j >= 0 && sigGroup.length < 4) {
      const prevP = nonEmptyTail[j];
      if (prevP.classList.contains('gov-signature-line')) break;

      const prevRaw = (prevP.innerText || prevP.textContent || '').trim();
      const prevClean = prevRaw.replace(/[\s\t\u3000\u00a0]+/g, '');

      if (
        !prevClean ||
        prevClean.length > 35 ||
        /[。？！；：?!;:]/.test(prevRaw) ||
        prevClean.startsWith('附件') ||
        prevClean.includes('附件：') ||
        prevClean.includes('附件:')
      ) {
        break;
      }

      const hasTab = prevRaw.includes('\t') || !!prevP.querySelector('.docx-tab-stop');
      if (orgSuffixRegex.test(prevClean) || (hasTab && prevClean.length <= 35)) {
        sigGroup.unshift(prevP);
        j--;
      } else {
        break;
      }
    }

    let maxVisualWidth = 0;
    const groupData = sigGroup.map((sigP) => {
      const text = (sigP.innerText || sigP.textContent || '').replace(/[\t\r\n]+/g, '').trim();
      let w = 0;
      for (const char of text) {
        w += char.charCodeAt(0) > 255 ? 1 : 0.55;
      }
      if (w > maxVisualWidth) maxVisualWidth = w;
      return { p: sigP, text };
    });

    if (maxVisualWidth >= 2) {
      const targetWidthEm = Math.ceil(maxVisualWidth) + 0.5;
      groupData.forEach(({ p: sigP, text }) => {
        sigP.classList.add('gov-signature-line');
        sigP.style.setProperty('text-align', 'right', 'important');
        sigP.style.setProperty('padding-right', '4em', 'important');
        sigP.style.setProperty('margin-left', '0', 'important');
        sigP.style.setProperty('text-indent', '0', 'important');

        const block = document.createElement('span');
        block.className = 'gov-signature-block';
        block.style.setProperty('display', 'inline-block', 'important');
        block.style.setProperty('min-width', `${targetWidthEm}em`, 'important');
        block.style.setProperty('text-align', 'center', 'important');

        const validNodes = [];
        Array.from(sigP.childNodes).forEach((node) => {
          if (node.nodeType === Node.ELEMENT_NODE) {
            if (node.classList.contains('docx-tab-stop') || node.innerHTML === '&emsp;' || node.textContent === '\t') {
              return;
            }
          } else if (node.nodeType === Node.TEXT_NODE) {
            if (node.textContent.trim() === '') return;
            node.textContent = node.textContent.replace(/^[\t\s]+/, '');
          }
          validNodes.push(node);
        });

        sigP.innerHTML = '';
        if (validNodes.length > 0) {
          validNodes.forEach((n) => block.appendChild(n));
        } else {
          block.textContent = text;
        }
        sigP.appendChild(block);
      });
    }

    // Process only the final signature block at the end of the document
    break;
  }
}

function fitDocxToWidth() {
  const container = $('docx-render-target');
  const section = container.querySelector('section.docx');
  const viewport = $('viewport-container');
  if (!section || !viewport) return;

  const innerWrapper = container.querySelector('.docx-wrapper') || container;

  if (!currentDocNaturalWidth || currentDocNaturalWidth <= 0) {
    const prevZoom = innerWrapper.style.zoom;
    innerWrapper.style.zoom = '1';
    currentDocNaturalWidth = section.offsetWidth || 816;
    if (prevZoom) innerWrapper.style.zoom = prevZoom;
  }

  const availableWidth = viewport.clientWidth;
  if (availableWidth > 0 && currentDocNaturalWidth > 0) {
    applyDocxZoom(clampScale(availableWidth / currentDocNaturalWidth));
    isAutoFit = true;
  }
}

function applyDocxZoom(scale) {
  const safeScale = clampScale(scale);
  currentZoom = Math.round(safeScale * 100);
  $('zoom-label').textContent = `${currentZoom}%`;

  const container = $('docx-render-target');
  const innerWrapper = container.querySelector('.docx-wrapper') || container;

  if ('zoom' in innerWrapper.style) {
    innerWrapper.style.zoom = safeScale;
  } else {
    innerWrapper.style.transform = `scale(${safeScale})`;
    innerWrapper.style.transformOrigin = 'top center';
  }
}

// ---------------------------------------------------------------------------
// 2. Spreadsheet Renderer (Backend Lossless + Client Lazy Per-Sheet + Trimmed)
// ---------------------------------------------------------------------------
function hasCellDisplayContent(cell) {
  if (!cell || cell.t === 'z') return false;
  if (cell.w !== undefined && String(cell.w).trim() !== '') return true;
  if (cell.v !== undefined && cell.v !== null && String(cell.v).trim() !== '') return true;
  if (cell.f !== undefined && String(cell.f).trim() !== '') return true;
  return false;
}

function trimWorksheetRange(ws, xlsxUtils) {
  if (!ws || !ws['!ref'] || !xlsxUtils) return null;

  const orig = xlsxUtils.decode_range(ws['!ref']);
  let minR = Infinity;
  let maxR = -1;
  let minC = Infinity;
  let maxC = -1;

  for (const key of Object.keys(ws)) {
    if (!key || key.charCodeAt(0) === 33) continue; // skip '!' metadata keys
    if (!/^[A-Z]+\d+$/i.test(key)) continue;
    if (!hasCellDisplayContent(ws[key])) continue;

    const pos = xlsxUtils.decode_cell(key);
    if (pos.r < minR) minR = pos.r;
    if (pos.r > maxR) maxR = pos.r;
    if (pos.c < minC) minC = pos.c;
    if (pos.c > maxC) maxC = pos.c;
  }

  if (minR === Infinity) return null;

  if (Array.isArray(ws['!merges'])) {
    for (const m of ws['!merges']) {
      if (!m || !m.s || !m.e) continue;
      if (m.s.r < minR || m.s.r > maxR || m.s.c < minC || m.s.c > maxC) continue;
      if ((m.e.r - m.s.r) > 200 || (m.e.c - m.s.c) > 50) continue;
      const startAddr = xlsxUtils.encode_cell(m.s);
      if (!hasCellDisplayContent(ws[startAddr])) continue;
      maxR = Math.max(maxR, Math.min(m.e.r, orig.e.r));
      maxC = Math.max(maxC, Math.min(m.e.c, orig.e.c));
    }
  }

  return {
    s: { r: minR, c: minC },
    e: { r: maxR, c: maxC },
  };
}

function renderWorksheetToHtml(ws, xlsxUtils, { maxRows = DEFAULT_SHEET_MAX_ROWS } = {}) {
  const trimmed = trimWorksheetRange(ws, xlsxUtils);
  if (!trimmed) {
    return { html: '', totalRows: 0, shownRows: 0, truncated: false };
  }

  const totalRows = trimmed.e.r - trimmed.s.r + 1;
  const endR = (maxRows > 0 && totalRows > maxRows)
    ? (trimmed.s.r + maxRows - 1)
    : trimmed.e.r;
  const shownRows = endR - trimmed.s.r + 1;
  const truncated = shownRows < totalRows;

  const viewWs = { ...ws };
  viewWs['!ref'] = xlsxUtils.encode_range({
    s: trimmed.s,
    e: { r: endR, c: trimmed.e.c },
  });

  if (Array.isArray(ws['!merges'])) {
    viewWs['!merges'] = ws['!merges']
      .filter((m) => (
        m && m.s && m.e &&
        m.s.r >= trimmed.s.r && m.s.r <= endR &&
        m.s.c >= trimmed.s.c && m.s.c <= trimmed.e.c
      ))
      .map((m) => ({
        s: { r: m.s.r, c: m.s.c },
        e: { r: Math.min(m.e.r, endR), c: Math.min(m.e.c, trimmed.e.c) },
      }));
  }

  const html = xlsxUtils.sheet_to_html(viewWs, {
    header: '',
    footer: '',
    id: 'sheet-table',
    editable: false,
  });

  return { html, totalRows, shownRows, truncated };
}

async function mountClientWorkbook(wb, filePath, preferredSheetName = null, preserveViewState = null, token = activeRenderToken) {
  sheetState.mode = 'client';
  sheetState.filePath = filePath || null;
  sheetState.sheetNames = wb?.SheetNames || [];
  sheetState.workbook = wb || null;
  sheetState.cache = Object.create(null);

  const targetSheet = (preferredSheetName && sheetState.sheetNames.includes(preferredSheetName))
    ? preferredSheetName
    : (sheetState.sheetNames[0] || null);

  await mountSpreadsheetView(sheetState.sheetNames, targetSheet, preserveViewState, token);
}

async function renderSpreadsheet(filePath, ext, token, preserveViewState = null) {
  const preferredSheet = preserveViewState?.activeSheetName || null;

  const runClientSpreadsheet = async () => {
    const [, arrayBuffer] = await Promise.all([
      ensureXlsxEngine(),
      fetchRawArrayBuffer(filePath, '无法读取表格原始数据'),
    ]);
    if (token !== activeRenderToken) return;

    const wb = ext === '.csv'
      ? window.XLSX.read(decodeTextBuffer(arrayBuffer), { type: 'string' })
      : window.XLSX.read(new Uint8Array(arrayBuffer), { type: 'array' });

    await mountClientWorkbook(wb, filePath, preferredSheet, preserveViewState, token);
  };

  if (viewerOptions.spreadsheetMode === 'client') {
    await runClientSpreadsheet();
    return;
  }

  try {
    const sheetParam = preferredSheet ? `&sheet=${encodeURIComponent(preferredSheet)}` : '';
    const res = await callApi(`/api/file/spreadsheet?path=${encodeURIComponent(filePath)}${sheetParam}&_t=${Date.now()}`);
    if (token !== activeRenderToken) return;

    if (!res || !res.ok) {
      throw new Error((res && res.error) || '服务端解析表格失败');
    }

    const sheetNames = res.sheetNames || [];
    sheetState.mode = 'backend';
    sheetState.filePath = filePath;
    sheetState.sheetNames = sheetNames;
    sheetState.workbook = null;
    sheetState.cache = Object.create(null);

    if (res.sheets && typeof res.sheets === 'object') {
      for (const [sname, html] of Object.entries(res.sheets)) {
        const meta = res.sheetMeta?.[sname] || {};
        sheetState.cache[sname] = {
          html: html || '',
          totalRows: Number(meta.totalRows || 0),
          shownRows: Number(meta.shownRows || 0),
          truncated: Boolean(meta.truncated),
        };
      }
    }

    const targetSheet = (res.activeSheet && sheetNames.includes(res.activeSheet))
      ? res.activeSheet
      : ((preferredSheet && sheetNames.includes(preferredSheet)) ? preferredSheet : (sheetNames[0] || null));

    await mountSpreadsheetView(sheetNames, targetSheet, preserveViewState, token);
  } catch (backendErr) {
    if (token !== activeRenderToken) return;
    console.warn('[renderSpreadsheet] Backend parse failed, trying client fallback:', backendErr);
    await runClientSpreadsheet();
  }
}

async function mountSpreadsheetView(sheetNames, preferredSheetName = null, preserveViewState = null, token = activeRenderToken) {
  hideAllViewports();
  $('xlsx-wrapper').style.display = 'flex';
  $('zoom-controls').style.display = 'none';

  const tabsContainer = $('sheet-tabs');
  tabsContainer.innerHTML = '';

  if (!sheetNames || sheetNames.length === 0) {
    activeSheetName = null;
    $('xlsx-table-wrapper').innerHTML = '<div style="padding:20px;text-align:center;">工作簿为空</div>';
    return;
  }

  const targetSheet = (preferredSheetName && sheetNames.includes(preferredSheetName))
    ? preferredSheetName
    : sheetNames[0];

  sheetNames.forEach((name) => {
    const tab = document.createElement('div');
    tab.className = `sheet-tab ${name === targetSheet ? 'active' : ''}`;
    tab.textContent = name;
    tab.addEventListener('click', () => {
      tabsContainer.querySelectorAll('.sheet-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      renderSheetTable(name);
    });
    tabsContainer.appendChild(tab);
  });

  await renderSheetTable(targetSheet, { token });
  if (token !== activeRenderToken) return;

  if (preserveViewState) {
    restoreScrollPosition($('xlsx-table-wrapper'), preserveViewState);
  }
}

function promoteFirstRowToThead(table) {
  if (!table) return;
  if (table.querySelector('thead th')) return;

  const firstRow = table.querySelector('tbody tr') || table.querySelector('tr');
  if (!firstRow || firstRow.children.length === 0) return;

  const thead = document.createElement('thead');
  const headerTr = document.createElement('tr');
  for (const attr of firstRow.attributes) {
    headerTr.setAttribute(attr.name, attr.value);
  }

  Array.from(firstRow.children).forEach((cell) => {
    const th = document.createElement('th');
    for (const attr of cell.attributes) {
      th.setAttribute(attr.name, attr.value);
    }
    while (cell.firstChild) {
      th.appendChild(cell.firstChild);
    }
    headerTr.appendChild(th);
  });

  thead.appendChild(headerTr);
  firstRow.remove();
  table.insertBefore(thead, table.firstChild);
}

async function fetchOrBuildSheetEntry(sheetName, { loadFull = false, token = activeRenderToken, switchToken } = {}) {
  const existing = sheetState.cache[sheetName];
  if (existing && (!loadFull || !existing.truncated)) {
    return existing;
  }

  const maxRows = loadFull ? 0 : DEFAULT_SHEET_MAX_ROWS;
  if (sheetState.mode === 'client') {
    const ws = sheetState.workbook?.Sheets?.[sheetName];
    const rendered = ws
      ? renderWorksheetToHtml(ws, window.XLSX.utils, { maxRows })
      : { html: '', totalRows: 0, shownRows: 0, truncated: false };
    sheetState.cache[sheetName] = rendered;
    return rendered;
  }

  if (!sheetState.filePath) {
    return { html: '', totalRows: 0, shownRows: 0, truncated: false };
  }

  const fullParam = loadFull ? '&full=1' : '';
  const res = await callApi(
    `/api/file/spreadsheet?path=${encodeURIComponent(sheetState.filePath)}&sheet=${encodeURIComponent(sheetName)}${fullParam}&_t=${Date.now()}`
  );
  if (token !== activeRenderToken || switchToken !== activeSheetSwitchToken) {
    return null;
  }
  if (!res || !res.ok) {
    throw new Error((res && res.error) || '加载工作表失败');
  }

  const meta = res.sheetMeta?.[sheetName] || {};
  const rendered = {
    html: res.sheets?.[sheetName] || '',
    totalRows: Number(meta.totalRows || 0),
    shownRows: Number(meta.shownRows || 0),
    truncated: Boolean(meta.truncated),
  };
  sheetState.cache[sheetName] = rendered;
  return rendered;
}

async function renderSheetTable(sheetName, { loadFull = false, token = activeRenderToken } = {}) {
  if (!sheetName) return;
  const switchToken = ++activeSheetSwitchToken;
  activeSheetName = sheetName;

  const tableContainer = $('xlsx-table-wrapper');
  let entry = sheetState.cache[sheetName];
  if (!entry || (loadFull && entry.truncated)) {
    if (!entry) {
      tableContainer.innerHTML = '<div style="padding:20px;text-align:center;color:#64748b;font-size:12px;">正在加载工作表...</div>';
    }
    try {
      entry = await fetchOrBuildSheetEntry(sheetName, { loadFull, token, switchToken });
    } catch (err) {
      if (token === activeRenderToken && switchToken === activeSheetSwitchToken) {
        tableContainer.innerHTML = `<div style="padding:20px;text-align:center;color:#dc2626;font-size:12px;">工作表加载失败：${err.message}</div>`;
      }
      return;
    }
    if (!entry || token !== activeRenderToken || switchToken !== activeSheetSwitchToken) {
      return;
    }
  }

  tableContainer.innerHTML = entry.html || '<div style="padding:20px;text-align:center;color:#64748b;">当前工作表为空</div>';
  const table = tableContainer.querySelector('table');
  if (table) {
    table.className = 'sheet-table';
    promoteFirstRowToThead(table);
  }

  if (entry.truncated) {
    const bar = document.createElement('div');
    bar.className = 'sheet-truncate-bar';

    const info = document.createElement('span');
    info.textContent = `当前已展示前 ${entry.shownRows.toLocaleString()} 行（共 ${entry.totalRows.toLocaleString()} 行），其余行已延迟以保持流畅`;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sheet-expand-btn';
    btn.textContent = '展开全部行';
    btn.addEventListener('click', () => {
      btn.disabled = true;
      btn.textContent = '正在展开...';
      renderSheetTable(sheetName, { loadFull: true });
    });

    bar.appendChild(info);
    bar.appendChild(btn);
    tableContainer.appendChild(bar);
  }

  tableContainer.scrollTop = 0;
  tableContainer.scrollLeft = 0;
}

// ---------------------------------------------------------------------------
// 3. PDF Renderer (Offline CMap + IntersectionObserver Lazy + TextLayer + Sharp Zoom)
// ---------------------------------------------------------------------------
class SidecarCMapReaderFactory {
  constructor({ baseUrl = '/api/vendor/cmap?file=', isCompressed = true } = {}) {
    this.baseUrl = baseUrl || '/api/vendor/cmap?file=';
    this.isCompressed = isCompressed;
  }

  async fetch({ name }) {
    if (!name) throw new Error('CMap name must be specified.');
    const fileName = `${name}${this.isCompressed ? '.bcmap' : ''}`;
    const res = await sidecar.fetch(`${this.baseUrl}${encodeURIComponent(fileName)}`);
    if (!res.ok) {
      throw new Error(`Unable to load CMap: ${fileName} (${res.status})`);
    }
    const buf = await res.arrayBuffer();
    return {
      cMapData: new Uint8Array(buf),
      compressionType: this.isCompressed
        ? (window.pdfjsLib?.CMapCompressionType?.BINARY ?? 1)
        : (window.pdfjsLib?.CMapCompressionType?.NONE ?? 0),
    };
  }
}

function cleanupPdfState() {
  if (pdfState.zoomDebounceTimer) {
    clearTimeout(pdfState.zoomDebounceTimer);
    pdfState.zoomDebounceTimer = null;
  }
  if (pdfState.observer) {
    pdfState.observer.disconnect();
    pdfState.observer = null;
  }
  for (const meta of pdfState.pages) {
    try { meta.renderTask?.cancel?.(); } catch {}
    try { meta.textTask?.cancel?.(); } catch {}
  }
  pdfState.pages = [];
  pdfState.visiblePages.clear();

  if (pdfState.doc) {
    const oldDoc = pdfState.doc;
    pdfState.doc = null;
    oldDoc.destroy().catch(() => {});
  }

  const container = $('pdf-pages-container');
  if (container) container.innerHTML = '';
}

async function renderPdf(filePath, token, preserveViewState = null) {
  const [, arrayBuffer] = await Promise.all([
    ensurePdfEngine(),
    fetchRawArrayBuffer(filePath, '无法读取 PDF 文件数据 (文件可能不存在或无法访问)'),
  ]);
  if (token !== activeRenderToken) return;

  await mountPdfBuffer(arrayBuffer, token, preserveViewState);
}

function syncPdfPageDimensions(pageMeta, vp1, token) {
  if (!pageMeta || !vp1) return;
  const changed =
    Math.abs(pageMeta.baseWidth - vp1.width) > 0.5 ||
    Math.abs(pageMeta.baseHeight - vp1.height) > 0.5;
  pageMeta.baseWidth = vp1.width;
  pageMeta.baseHeight = vp1.height;
  pageMeta.sizeResolved = true;

  if (changed) {
    const scale = pdfState.scale || 1.0;
    pageMeta.card.style.width = `${Math.max(1, Math.floor(vp1.width * scale))}px`;
    pageMeta.card.style.height = `${Math.max(1, Math.floor(vp1.height * scale))}px`;
    if (pageMeta.renderedScale !== null) {
      pageMeta.renderedScale = null;
      if (pdfState.visiblePages.has(pageMeta.pageNum)) {
        renderPdfPage(pageMeta, token);
      }
    }
  }
}

async function resolveRemainingPdfPageSizes(pdfDoc, pages, token) {
  const BATCH = 6;
  for (let start = 2; start <= pages.length; start += BATCH) {
    if (token !== activeRenderToken || pdfState.doc !== pdfDoc) return;
    const batchNums = [];
    for (let p = start; p < start + BATCH && p <= pages.length; p++) {
      batchNums.push(p);
    }

    const settled = await Promise.all(
      batchNums.map((pageNum) =>
        pdfDoc.getPage(pageNum)
          .then((page) => ({ pageNum, page }))
          .catch(() => null)
      )
    );
    if (token !== activeRenderToken || pdfState.doc !== pdfDoc) return;

    for (const item of settled) {
      if (!item) continue;
      const meta = pages[item.pageNum - 1];
      if (!meta || meta.sizeResolved) continue;
      const vp1 = item.page.getViewport({ scale: 1.0 });
      syncPdfPageDimensions(meta, vp1, token);
    }
  }
}

async function mountPdfBuffer(arrayBuffer, token, preserveViewState = null) {
  await ensurePdfEngine();
  if (token !== activeRenderToken) return;

  const loadingTask = window.pdfjsLib.getDocument({
    data: arrayBuffer,
    cMapUrl: '/api/vendor/cmap?file=',
    cMapPacked: true,
    CMapReaderFactory: SidecarCMapReaderFactory,
  });

  const pdfDoc = await loadingTask.promise;
  if (token !== activeRenderToken) {
    pdfDoc.destroy().catch(() => {});
    return;
  }

  pdfState.doc = pdfDoc;
  const numPages = pdfDoc.numPages;

  hideAllViewports();
  $('pdf-wrapper').style.display = 'flex';
  $('zoom-controls').style.display = 'flex';

  const container = $('pdf-pages-container');
  container.innerHTML = '';
  container.style.zoom = '';
  container.style.transform = '';

  const firstPage = await pdfDoc.getPage(1);
  if (token !== activeRenderToken) return;

  const firstViewport = firstPage.getViewport({ scale: 1.0 });
  const baseW = firstViewport.width || 595;
  const baseH = firstViewport.height || 842;
  currentPdfNaturalWidth = baseW;

  const pdfWrapper = $('pdf-wrapper');
  const availableWidth = (pdfWrapper.clientWidth || $('viewport-container').clientWidth) - 24;

  let initialScale = 1.0;
  if (preserveViewState && !preserveViewState.isAutoFit && preserveViewState.scale > 0) {
    isAutoFit = false;
    initialScale = clampScale(preserveViewState.scale);
  } else {
    isAutoFit = true;
    initialScale = availableWidth > 0 && currentPdfNaturalWidth > 0
      ? clampScale(availableWidth / currentPdfNaturalWidth)
      : 1.0;
  }

  pdfState.scale = initialScale;
  currentZoom = Math.round(initialScale * 100);
  $('zoom-label').textContent = `${currentZoom}%`;

  const initW = Math.max(1, Math.floor(baseW * initialScale));
  const initH = Math.max(1, Math.floor(baseH * initialScale));
  const frag = document.createDocumentFragment();
  const pages = [];

  for (let pageNum = 1; pageNum <= numPages; pageNum++) {
    const card = document.createElement('div');
    card.className = 'pdf-page-card';
    card.setAttribute('data-page-number', String(pageNum));
    card.style.width = `${initW}px`;
    card.style.height = `${initH}px`;

    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-page-canvas';

    const textLayer = document.createElement('div');
    textLayer.className = 'textLayer';

    const badge = document.createElement('div');
    badge.className = 'pdf-page-badge';
    badge.textContent = `${pageNum} / ${numPages}`;

    card.appendChild(canvas);
    card.appendChild(textLayer);
    card.appendChild(badge);
    frag.appendChild(card);

    pages.push({
      pageNum,
      card,
      canvas,
      textLayer,
      baseWidth: baseW,
      baseHeight: baseH,
      sizeResolved: pageNum === 1,
      renderTask: null,
      textTask: null,
      renderedScale: null,
      renderingScale: null,
    });
  }

  container.appendChild(frag);
  pdfState.pages = pages;

  if (preserveViewState) {
    restoreScrollPosition(pdfWrapper, preserveViewState);
  } else {
    pdfWrapper.scrollTop = 0;
  }

  // Lazy-render visible & near-viewport pages via IntersectionObserver
  const observer = new IntersectionObserver(
    (entries) => {
      if (token !== activeRenderToken || !pdfState.doc) return;
      for (const entry of entries) {
        const pageNum = Number(entry.target.getAttribute('data-page-number'));
        if (!pageNum) continue;
        if (entry.isIntersecting) {
          pdfState.visiblePages.add(pageNum);
          const meta = pdfState.pages[pageNum - 1];
          if (meta) {
            renderPdfPage(meta, token);
          }
        } else {
          pdfState.visiblePages.delete(pageNum);
        }
      }
    },
    {
      root: pdfWrapper,
      rootMargin: '450px 0px',
      threshold: 0.01,
    }
  );

  pdfState.observer = observer;
  for (const meta of pages) {
    observer.observe(meta.card);
  }

  // Immediately render page 1 (or first visible fallback) without waiting for observer callback
  if (pages.length > 0 && !preserveViewState) {
    pdfState.visiblePages.add(1);
    renderPdfPage(pages[0], token);
  }

  if (numPages > 1) {
    resolveRemainingPdfPageSizes(pdfDoc, pages, token);
  }
}

async function renderPdfPage(pageMeta, token) {
  if (!pageMeta || token !== activeRenderToken || !pdfState.doc) return;
  const targetScale = pdfState.scale;

  if (pageMeta.renderedScale === targetScale || pageMeta.renderingScale === targetScale) {
    return;
  }

  try { pageMeta.renderTask?.cancel?.(); } catch {}
  try { pageMeta.textTask?.cancel?.(); } catch {}

  pageMeta.renderingScale = targetScale;

  try {
    const page = await pdfState.doc.getPage(pageMeta.pageNum);
    if (token !== activeRenderToken || !pdfState.doc || pdfState.scale !== targetScale) return;

    if (!pageMeta.sizeResolved) {
      syncPdfPageDimensions(pageMeta, page.getViewport({ scale: 1.0 }), token);
    }

    const displayViewport = page.getViewport({ scale: targetScale });
    const dpr = window.devicePixelRatio || 1;
    const backingRatio = Math.min(3.0, Math.max(1.25, dpr));
    const renderViewport = page.getViewport({ scale: targetScale * backingRatio });

    const { canvas, textLayer } = pageMeta;
    canvas.width = Math.max(1, Math.floor(renderViewport.width));
    canvas.height = Math.max(1, Math.floor(renderViewport.height));

    const ctx = canvas.getContext('2d');
    const renderTask = page.render({
      canvasContext: ctx,
      viewport: renderViewport,
    });
    pageMeta.renderTask = renderTask;
    await renderTask.promise;

    if (token !== activeRenderToken || !pdfState.doc || pdfState.scale !== targetScale) return;

    textLayer.innerHTML = '';
    textLayer.style.setProperty('--scale-factor', String(displayViewport.scale));
    const textTask = window.pdfjsLib.renderTextLayer({
      textContentSource: page.streamTextContent(),
      container: textLayer,
      viewport: displayViewport,
      textDivs: [],
    });
    pageMeta.textTask = textTask;
    await textTask.promise;

    if (token === activeRenderToken && pdfState.scale === targetScale) {
      pageMeta.renderedScale = targetScale;
    }
  } catch (err) {
    if (err?.name !== 'RenderingCancelledException') {
      console.warn(`[PDF] Page ${pageMeta.pageNum} render notice:`, err);
    }
  } finally {
    if (pageMeta.renderingScale === targetScale) {
      pageMeta.renderingScale = null;
    }
  }
}

function fitPdfToWidth() {
  const pdfWrapper = $('pdf-wrapper');
  const viewport = $('viewport-container');
  const widthSource = (pdfWrapper && pdfWrapper.clientWidth > 0) ? pdfWrapper.clientWidth : viewport?.clientWidth;
  if (!widthSource || !currentPdfNaturalWidth) return;

  const availableWidth = widthSource - 24;
  if (availableWidth > 0 && currentPdfNaturalWidth > 0) {
    applyPdfZoom(clampScale(availableWidth / currentPdfNaturalWidth));
    isAutoFit = true;
  }
}

function applyPdfZoom(scale) {
  const safeScale = clampScale(scale);
  if (Math.abs(safeScale - pdfState.scale) < 0.001 && pdfState.pages.length > 0) {
    currentZoom = Math.round(safeScale * 100);
    $('zoom-label').textContent = `${currentZoom}%`;
    return;
  }

  pdfState.scale = safeScale;
  currentZoom = Math.round(safeScale * 100);
  $('zoom-label').textContent = `${currentZoom}%`;

  // Immediately resize page cards so layout & existing bitmaps scale without layout jump
  for (const meta of pdfState.pages) {
    meta.card.style.width = `${Math.max(1, Math.floor(meta.baseWidth * safeScale))}px`;
    meta.card.style.height = `${Math.max(1, Math.floor(meta.baseHeight * safeScale))}px`;
    if (meta.renderedScale !== safeScale) {
      meta.renderedScale = null;
    }
  }

  // Debounce crisp high-DPI re-render of visible + adjacent pages
  clearTimeout(pdfState.zoomDebounceTimer);
  const zoomToken = activeRenderToken;
  pdfState.zoomDebounceTimer = setTimeout(() => {
    if (zoomToken !== activeRenderToken || !pdfState.doc) return;
    const targets = new Set(pdfState.visiblePages);
    for (const p of pdfState.visiblePages) {
      if (p > 1) targets.add(p - 1);
      if (p < pdfState.pages.length) targets.add(p + 1);
    }
    if (targets.size === 0 && pdfState.pages.length > 0) {
      targets.add(1);
    }
    for (const pageNum of targets) {
      const meta = pdfState.pages[pageNum - 1];
      if (meta) renderPdfPage(meta, zoomToken);
    }
  }, 160);
}

// ---------------------------------------------------------------------------
// 4. Plain Text / Markdown / JSON Renderer
// ---------------------------------------------------------------------------
async function renderTextDocument(filePath, ext, token, preserveViewState = null) {
  const res = await sidecar.fetch(`/api/file/raw?path=${encodeURIComponent(filePath)}&_t=${Date.now()}`);
  if (token !== activeRenderToken) return;

  if (!res.ok) {
    let errMsg = '无法读取文件内容';
    try {
      const errJson = await res.json();
      if (errJson && errJson.error) errMsg = errJson.error;
    } catch {}
    throw new Error(errMsg);
  }

  const arrayBuffer = await res.arrayBuffer();
  if (token !== activeRenderToken) return;

  mountTextContent(decodeTextBuffer(arrayBuffer), ext, preserveViewState);
}

function mountTextContent(rawText, ext, preserveViewState = null) {
  let content = rawText;
  if (ext === '.json') {
    try {
      content = JSON.stringify(JSON.parse(rawText), null, 2);
    } catch {
      // Keep original text when invalid JSON
    }
  }

  hideAllViewports();
  $('zoom-controls').style.display = 'none';
  const tv = $('text-view');
  tv.style.display = 'block';
  tv.textContent = content;

  if (preserveViewState) {
    restoreScrollPosition(tv, preserveViewState);
  } else {
    tv.scrollTop = 0;
  }
}

// ---------------------------------------------------------------------------
// Viewport State Switches & Missing File UI
// ---------------------------------------------------------------------------
function hideAllViewports() {
  $('empty-state').style.display = 'none';
  const candEl = $('empty-candidates');
  if (candEl) {
    candEl.style.display = 'none';
    candEl.innerHTML = '';
  }
  $('loading-state').style.display = 'none';
  $('docx-wrapper').style.display = 'none';
  $('xlsx-wrapper').style.display = 'none';
  $('pdf-wrapper').style.display = 'none';
  $('text-view').style.display = 'none';
}

function showEmptyState(title, subtitle = '') {
  hideAllViewports();
  $('empty-state').style.display = 'flex';
  $('zoom-controls').style.display = 'none';
  const titleEl = $('empty-title');
  const subtitleEl = $('empty-subtitle');
  if (titleEl) titleEl.textContent = title || '未指定预览文档';
  if (subtitleEl) subtitleEl.textContent = subtitle || '';
}

function showMissingFileState(requestedPath, candidates = []) {
  activeRenderToken++;
  cleanupPdfState();
  currentFile = null;
  updateButtonsState(null);
  updateMetaDisplay(null);
  $('header-status').textContent = '文件不存在';

  const fileName = getBaseName(requestedPath) || requestedPath;
  showEmptyState(
    `文件不存在：${fileName}`,
    candidates.length > 0
      ? '原始路径未找到精确匹配文件，请在下方确认是否为重命名/相邻文件：'
      : '请确认文件路径是否已被移动、重命名或删除。'
  );

  const candEl = $('empty-candidates');
  if (!candEl || !Array.isArray(candidates) || candidates.length === 0) return;

  candEl.innerHTML = '';
  const header = document.createElement('div');
  header.className = 'missing-candidates-title';
  header.textContent = '同目录相似文件（点击打开）：';
  candEl.appendChild(header);

  candidates.forEach((cand) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'candidate-btn';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'candidate-name';
    nameSpan.textContent = cand.name;
    nameSpan.title = cand.path;

    const metaSpan = document.createElement('span');
    metaSpan.className = 'candidate-meta';
    const pct = Math.round((cand.similarity || 0) * 100);
    metaSpan.textContent = `${pct}% · ${formatBytes(cand.size)}`;

    btn.appendChild(nameSpan);
    btn.appendChild(metaSpan);
    btn.addEventListener('click', () => {
      markUserActivity();
      loadFile({
        name: cand.name,
        path: cand.path,
        ext: cand.ext,
        size: cand.size,
        mtime: cand.mtime,
      });
    });

    candEl.appendChild(btn);
  });

  candEl.style.display = 'flex';
}

function showLoading(msg) {
  hideAllViewports();
  $('loading-state').style.display = 'flex';
  $('loading-text').textContent = msg || '正在加载文档渲染...';
}

// ---------------------------------------------------------------------------
// Zoom Controls (DOCX & PDF)
// ---------------------------------------------------------------------------
function updateZoom(newPercent) {
  isAutoFit = false;
  const scale = clampScale(newPercent / 100);
  if ($('docx-wrapper').style.display !== 'none') {
    applyDocxZoom(scale);
  } else if ($('pdf-wrapper').style.display !== 'none') {
    applyPdfZoom(scale);
  }
}

function resetZoom() {
  isAutoFit = false;
  if ($('docx-wrapper').style.display !== 'none') {
    applyDocxZoom(1.0);
  } else if ($('pdf-wrapper').style.display !== 'none') {
    applyPdfZoom(1.0);
  }
}

function fitCurrentToWidth() {
  isAutoFit = true;
  if ($('docx-wrapper').style.display !== 'none') {
    fitDocxToWidth();
  } else if ($('pdf-wrapper').style.display !== 'none') {
    fitPdfToWidth();
  }
}

// ---------------------------------------------------------------------------
// Native System Actions
// ---------------------------------------------------------------------------
async function openInDefaultApp() {
  if (!currentFile || !currentFile.path || currentFile.isMemoryOnly) return;
  try {
    const res = await callApi('/api/action/open-default', {
      method: 'POST',
      body: { path: currentFile.path },
    });
    if (!res.ok) {
      toast(res.error || '打开失败', 'error');
    }
  } catch (err) {
    toast(`启动失败: ${err.message}`, 'error');
  }
}

async function revealInExplorer() {
  if (!currentFile || !currentFile.path || currentFile.isMemoryOnly) return;
  try {
    const res = await callApi('/api/action/reveal', {
      method: 'POST',
      body: { path: currentFile.path },
    });
    if (!res.ok) {
      toast(res.error || '定位失败', 'error');
    }
  } catch (err) {
    toast(`定位失败: ${err.message}`, 'error');
  }
}

async function copyToClipboard(text) {
  // 1. Modern Clipboard API first
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback if iframe Permissions-Policy denies Clipboard API
    }
  }

  // 2. Legacy execCommand fallback
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    ta.setAttribute('readonly', '');
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const copied = document.execCommand('copy');
    document.body.removeChild(ta);
    if (copied) return true;
  } catch {
    // Fallback to OS command
  }

  // 3. Sidecar backend OS clipboard API
  try {
    const res = await callApi('/api/action/copy-clipboard', {
      method: 'POST',
      body: { text },
    });
    return !!res.ok;
  } catch (err) {
    console.error('[copy-clipboard] Error:', err);
    return false;
  }
}

async function copyFilePath() {
  if (!currentFile || !currentFile.path || currentFile.isMemoryOnly) return;
  const ok = await copyToClipboard(currentFile.path);
  if (ok) {
    toast('文件绝对路径已复制到剪贴板', 'success');
  } else {
    toast('复制失败，请检查剪贴板权限', 'error');
  }
}

// ---------------------------------------------------------------------------
// Drag and Drop
// ---------------------------------------------------------------------------
function setupDragAndDrop() {
  const overlay = $('drop-overlay');

  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    overlay.style.display = 'flex';
  });

  window.addEventListener('dragleave', (e) => {
    if (e.target === overlay || e.clientX === 0 || e.clientY === 0) {
      overlay.style.display = 'none';
    }
  });

  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    overlay.style.display = 'none';

    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      const file = files[0];
      const name = file.name;
      const ext = name.includes('.') ? '.' + name.split('.').pop().toLowerCase() : '';
      const localPath = file.path || '';
      markUserActivity();

      if (localPath) {
        loadFile({
          name,
          path: localPath,
          size: file.size,
          mtime: file.lastModified,
          ext,
          source: 'manual',
        });
        toast(`已载入文件：${name}`, 'info');
      } else {
        renderRawDroppedFile(file);
      }
    }
  });
}

async function renderRawDroppedFile(file) {
  const token = ++activeRenderToken;
  cleanupPdfState();
  resetSheetState();

  const ext = file.name.includes('.') ? '.' + file.name.split('.').pop().toLowerCase() : '';
  currentFile = {
    name: file.name,
    path: '',
    size: file.size,
    mtime: file.lastModified,
    ext,
    isMemoryOnly: true,
  };
  updateButtonsState(currentFile);
  updateMetaDisplay(currentFile);
  $('header-status').textContent = '拖放预览';
  showLoading(`正在读取本地文件 ${file.name}...`);

  try {
    const arrayBuffer = await file.arrayBuffer();
    if (token !== activeRenderToken) return;

    if (ext === '.docx') {
      await mountDocxBuffer(arrayBuffer, token, null, { filePath: null });
    } else if (ext === '.xlsx' || ext === '.xls' || ext === '.csv') {
      await ensureXlsxEngine();
      if (token !== activeRenderToken) return;

      const wb = ext === '.csv'
        ? window.XLSX.read(decodeTextBuffer(arrayBuffer), { type: 'string' })
        : window.XLSX.read(new Uint8Array(arrayBuffer), { type: 'array' });

      await mountClientWorkbook(wb, '', null, null, token);
    } else if (ext === '.pdf') {
      await mountPdfBuffer(arrayBuffer, token);
    } else if (ext === '.txt' || ext === '.md' || ext === '.json') {
      mountTextContent(decodeTextBuffer(arrayBuffer), ext);
    } else {
      showEmptyState(`暂不支持直接脱机解析 ${ext || '该'} 文件`);
    }
  } catch (err) {
    if (token !== activeRenderToken) return;
    showEmptyState(`解析失败: ${err.message}`);
  }
}

function handleHostMessage(event) {
  // Compatible with file:// parent windows whose origin is 'null': validate source rather than origin
  if (window.parent && window.parent !== window && event.source !== window.parent) {
    return;
  }
  const msg = event.data;
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
    return;
  }

  if (msg.type === 'qy-viewer:ping') {
    notifyHostReady();
    return;
  }

  if (msg.type === 'qy-viewer:clear') {
    clearDocumentView();
    return;
  }

  if (msg.type === 'qy-viewer:load') {
    const targetFile = msg.file || msg.path || '';
    if (!targetFile) {
      clearDocumentView();
      return;
    }

    lastKnownSearch = window.location.search || '';
    const watch = msg.watch !== undefined ? parseBoolFlag(msg.watch, true) : undefined;
    const spreadsheet = msg.spreadsheet !== undefined
      ? (String(msg.spreadsheet).trim().toLowerCase() === 'client' ? 'client' : 'auto')
      : undefined;
    const force = msg.force !== false;

    openDocumentByPath(targetFile, {
      force,
      watch,
      spreadsheet,
      clearBeforeLoad: true,
    });
  }
}

// ---------------------------------------------------------------------------
// Event Listeners Initialization
// ---------------------------------------------------------------------------
function initEvents() {
  $('btn-open-default').addEventListener('click', openInDefaultApp);
  $('btn-reveal').addEventListener('click', revealInExplorer);
  $('btn-copy-path').addEventListener('click', copyFilePath);

  const reloadUiBtn = $('btn-reload-ui');
  if (reloadUiBtn) {
    reloadUiBtn.addEventListener('click', async () => {
      markUserActivity();
      await reloadCurrentDocument(true);
    });
  }

  $('btn-zoom-in').addEventListener('click', () => updateZoom(currentZoom + 10));
  $('btn-zoom-out').addEventListener('click', () => updateZoom(currentZoom - 10));
  $('btn-zoom-reset').addEventListener('click', resetZoom);
  $('btn-zoom-fit').addEventListener('click', fitCurrentToWidth);

  // Ctrl/Cmd + Wheel zoom for DOCX and PDF: attach non-passive wheel listener ONLY
  // while Ctrl/Meta is held so normal scrolling stays 100% on Chromium's GPU compositor thread!
  const viewportEl = $('viewport-container');
  const handleCtrlWheelZoom = (e) => {
    if (e.ctrlKey || e.metaKey) {
      const isDocx = $('docx-wrapper').style.display !== 'none';
      const isPdf = $('pdf-wrapper').style.display !== 'none';
      if (isDocx || isPdf) {
        e.preventDefault();
        const step = e.deltaY < 0 ? 10 : -10;
        updateZoom(currentZoom + step);
      }
    }
  };
  let zoomWheelBound = false;
  const bindZoomWheel = () => {
    if (!zoomWheelBound && viewportEl) {
      viewportEl.addEventListener('wheel', handleCtrlWheelZoom, { passive: false });
      zoomWheelBound = true;
    }
  };
  const unbindZoomWheel = () => {
    if (zoomWheelBound && viewportEl) {
      viewportEl.removeEventListener('wheel', handleCtrlWheelZoom, { passive: false });
      zoomWheelBound = false;
    }
  };
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Control' || e.key === 'Meta') bindZoomWheel();
  });
  window.addEventListener('keyup', (e) => {
    if (e.key === 'Control' || e.key === 'Meta') unbindZoomWheel();
  });
  window.addEventListener('blur', unbindZoomWheel);

  setupDragAndDrop();

  if (window.ResizeObserver) {
    let resizeRaf = null;
    const ro = new ResizeObserver(() => {
      if (!isAutoFit || !currentFile) return;
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        if (!isAutoFit || !currentFile) return;
        fitCurrentToWidth();
      });
    });
    ro.observe($('viewport-container'));
  }

  window.addEventListener('message', handleHostMessage);

  window.addEventListener('popstate', () => syncWithUrl(true));
  window.addEventListener('hashchange', () => syncWithUrl(true));

  window.addEventListener('focus', () => {
    markUserActivity();
    checkAndReloadIfModified(true);
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      markUserActivity();
      checkAndReloadIfModified(true);
    }
  });

  // In-memory URL search watcher (zero network or disk I/O)
  setInterval(() => {
    const currentSearch = window.location.search || '';
    if (currentSearch !== lastKnownSearch) {
      lastKnownSearch = currentSearch;
      syncWithUrl(true);
    }
  }, 250);

  startAdaptiveHeartbeat();
  initZhTitleUI();
}

// ---------------------------------------------------------------------------
// Automatic Chinese Conversation Title UI Controller
// ---------------------------------------------------------------------------
const zhTitleUiState = {
  status: null,
  selectedProvider: 'antigravity',
  clearApiKeyPending: false,
  scannedCandidates: [],
};

const LLM_PRESETS = {
  deepseek: {
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  },
  gemini: {
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-flash-lite',
  },
  ollama: {
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
  },
};

function syncZhAgModeUI(mode) {
  const isDesktop = mode === 'desktop';
  const cliWrap = $('zh-ag-cli-model-wrap');
  const deskWrap = $('zh-ag-desktop-model-wrap');
  const hintEl = $('zh-ag-mode-hint');
  if (cliWrap) cliWrap.style.display = isDesktop ? 'none' : 'flex';
  if (deskWrap) deskWrap.style.display = isDesktop ? 'flex' : 'none';
  if (hintEl) {
    hintEl.textContent = isDesktop
      ? '直接复用桌面端隔离项目内置轻模型（免装 CLI，跑完自动删除临时会话）；完成时会触发系统任务提醒，异常自动降级免 Key 翻译。'
      : '常驻 stream-json 无头子进程复用提示词缓存（免每次冷启动、25 轮自动轮换、闲置休眠），0 弹窗且不污染桌面侧边栏；未装 CLI 或异常时自动降级免 Key 翻译。';
  }
}

function setZhProviderUI(provider) {
  zhTitleUiState.selectedProvider = ['antigravity', 'free', 'llm'].includes(provider) ? provider : 'antigravity';
  const seg = $('zh-provider-segment');
  if (seg) {
    seg.querySelectorAll('.zh-seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.provider === zhTitleUiState.selectedProvider);
    });
  }
  const agSection = $('zh-antigravity-section');
  const freeHint = $('zh-free-hint');
  const llmSection = $('zh-llm-section');
  if (agSection) agSection.style.display = zhTitleUiState.selectedProvider === 'antigravity' ? 'flex' : 'none';
  if (freeHint) freeHint.style.display = zhTitleUiState.selectedProvider === 'free' ? 'block' : 'none';
  if (llmSection) llmSection.style.display = zhTitleUiState.selectedProvider === 'llm' ? 'flex' : 'none';
}

function renderZhStatus(status) {
  zhTitleUiState.status = status;
  const triggerBtn = $('btn-zh-title');
  const dot = $('zh-title-dot');
  const badge = $('zh-modal-badge');
  const countEl = $('zh-history-count');

  if (!status || !status.available) {
    if (dot) dot.classList.remove('active');
    if (badge) {
      badge.textContent = '不可用';
      badge.classList.remove('online');
    }
    if (triggerBtn) triggerBtn.title = '自动中文会话标题（未检测到 Antigravity 接口凭据）';
    return;
  }

  const enabled = Boolean(status.config?.enabled);
  const watching = Boolean(status.watching);
  const total = status.stats?.translatedTotal ?? 0;

  if (dot) dot.classList.toggle('active', enabled);
  if (triggerBtn) {
    triggerBtn.title = enabled
      ? `自动中文会话标题：运行中（已转换 ${total} 条）`
      : '自动中文会话标题：已暂停（点击开启）';
  }
  if (badge) {
    badge.textContent = enabled ? (watching ? '实时监听中' : '已开启') : '已暂停';
    badge.classList.toggle('online', enabled);
  }
  if (countEl) countEl.textContent = String(total);

  const enabledToggle = $('zh-enabled-toggle');
  if (enabledToggle) enabledToggle.checked = enabled;

  setZhProviderUI(status.config?.provider || 'antigravity');

  const agMode = status.config?.antigravityMode === 'desktop' ? 'desktop' : 'agy_cli';
  const agModeEl = $('zh-ag-mode');
  if (agModeEl) agModeEl.value = agMode;
  syncZhAgModeUI(agMode);

  const agCliModelEl = $('zh-ag-cli-model');
  if (agCliModelEl) {
    agCliModelEl.value = status.config?.agyCliModel || 'gemini-4-hydrogen-low';
  }

  const agModelEl = $('zh-ag-model');
  if (agModelEl) {
    agModelEl.value = status.config?.antigravityModel === 'flash' ? 'flash' : 'flash_lite';
  }

  const cliPill = $('zh-cli-status');
  if (cliPill) {
    const cli = status.agyCli || {};
    cliPill.classList.remove('ready', 'missing');
    if (cli.installed) {
      cliPill.classList.add('ready');
      cliPill.textContent = cli.workerRunning
        ? `CLI 常驻热机 (${cli.turnCount} 轮)`
        : 'agy CLI 已就绪';
      cliPill.title = cli.path || '';
    } else {
      cliPill.classList.add('missing');
      cliPill.textContent = '未检测到 agy CLI';
      cliPill.title = '可通过官方脚本安装 Antigravity CLI，或切换至桌面内置会话 / 免 Key 直译';
    }
  }

  const cjkOnlyToggle = $('zh-cjk-only-toggle');
  if (cjkOnlyToggle) cjkOnlyToggle.checked = Boolean(status.config?.onlyWhenSummaryHasCjk);

  const termsInput = $('zh-protected-terms');
  if (termsInput) {
    termsInput.value = Array.isArray(status.config?.protectedTerms)
      ? status.config.protectedTerms.join(', ')
      : '';
  }

  const llm = status.config?.llm || {};
  const protoEl = $('zh-llm-protocol');
  const modelEl = $('zh-llm-model');
  const urlEl = $('zh-llm-baseurl');
  const keyInput = $('zh-llm-apikey');
  const keyStatus = $('zh-apikey-status');
  const clearKeyBtn = $('btn-zh-clear-key');

  if (protoEl) protoEl.value = llm.protocol === 'gemini' ? 'gemini' : 'openai';
  if (modelEl) modelEl.value = llm.model || '';
  if (urlEl) urlEl.value = llm.baseUrl || '';
  if (keyInput) keyInput.value = '';
  zhTitleUiState.clearApiKeyPending = false;

  if (keyStatus) {
    keyStatus.textContent = llm.hasApiKey ? `（已存：${llm.apiKeyMasked}）` : '（未设置）';
  }
  if (clearKeyBtn) {
    clearKeyBtn.style.display = llm.hasApiKey ? 'inline' : 'none';
  }

  renderZhRecordsList(status.recentRecords || []);
}

function setButtonLoading(btn, label) {
  btn.replaceChildren();
  const spinner = document.createElement('span');
  spinner.className = 'zh-btn-spinner';
  spinner.setAttribute('aria-hidden', 'true');
  const text = document.createElement('span');
  text.textContent = label;
  btn.appendChild(spinner);
  btn.appendChild(text);
}

function updateZhTranslatedCounter() {
  const records = zhTitleUiState.status?.recentRecords || [];
  const translatedCount = records.filter((r) => r.status === 'translated').length;
  const countEl = $('zh-history-count');
  if (countEl) countEl.textContent = String(translatedCount);
}

function renderZhRecordCard(rec) {
  const card = document.createElement('div');
  card.className = 'zh-item-card';
  card.dataset.recordId = rec.id;

  const main = document.createElement('div');
  main.className = 'zh-item-main';

  const newTitle = document.createElement('div');
  newTitle.className = 'zh-item-title-new';

  const oldTitle = document.createElement('div');
  oldTitle.className = 'zh-item-title-old';

  const meta = document.createElement('div');
  meta.className = 'zh-item-meta';

  main.appendChild(newTitle);
  main.appendChild(oldTitle);
  main.appendChild(meta);
  card.appendChild(main);

  const actionsCol = document.createElement('div');
  actionsCol.className = 'zh-item-actions';

  const revertBtn = document.createElement('button');
  revertBtn.type = 'button';
  revertBtn.className = 'zh-mini-btn';

  const polishBtn = document.createElement('button');
  polishBtn.type = 'button';
  polishBtn.className = 'zh-mini-btn zh-mini-btn-primary';
  polishBtn.title = '结合原英文标题与首句语境，直接调用轻模型重新润色';

  let currentRec = rec;
  let doneResetTimer = null;

  const applyRecordView = (r, { keepPolishDone = false } = {}) => {
    currentRec = r;
    const isReverted = r.status === 'reverted';
    newTitle.textContent = isReverted
      ? `${r.sourceTitle}（已还原）`
      : r.translatedTitle;
    oldTitle.textContent = isReverted
      ? `原译文：${r.translatedTitle}`
      : `原标题：${r.sourceTitle}`;

    const createdLabel = r.conversationCreatedAt ? `创建于 ${formatDate(r.conversationCreatedAt)}` : '';
    const updatedLabel = r.updatedAt ? `更新 ${formatDate(r.updatedAt)}` : '';
    const parts = [r.provider || 'free', createdLabel || updatedLabel].filter(Boolean);
    meta.textContent = parts.join(' · ');

    if (isReverted) {
      revertBtn.textContent = '已还原';
      revertBtn.disabled = true;
    } else {
      revertBtn.textContent = '还原';
      revertBtn.disabled = false;
    }

    if (!keepPolishDone) {
      polishBtn.classList.remove('zh-mini-btn-done');
      polishBtn.textContent = '模型润色';
      polishBtn.disabled = false;
    }
  };

  applyRecordView(rec);

  revertBtn.addEventListener('click', async () => {
    if (doneResetTimer) {
      clearTimeout(doneResetTimer);
      doneResetTimer = null;
    }
    revertBtn.disabled = true;
    polishBtn.disabled = true;
    setButtonLoading(revertBtn, '还原中');
    try {
      const res = await callApi('/api/zh-title/revert', {
        method: 'POST',
        body: { conversationId: currentRec.id },
      });
      const updated = res?.record || { ...currentRec, status: 'reverted', updatedAt: Date.now() };
      applyRecordView(updated);
      const list = zhTitleUiState.status?.recentRecords || [];
      const idx = list.findIndex((item) => item.id === updated.id);
      if (idx !== -1) list[idx] = updated;
      updateZhTranslatedCounter();
      toast('已还原原英文标题（后续不再自动修改该会话）', 'success');
    } catch (err) {
      toast(`还原失败: ${err.message}`, 'error');
      applyRecordView(currentRec);
    }
  });

  polishBtn.addEventListener('click', async () => {
    if (doneResetTimer) {
      clearTimeout(doneResetTimer);
      doneResetTimer = null;
    }
    polishBtn.disabled = true;
    revertBtn.disabled = true;
    polishBtn.classList.remove('zh-mini-btn-done');
    setButtonLoading(polishBtn, '润色中');
    try {
      const res = await callApi('/api/zh-title/polish', {
        method: 'POST',
        body: { conversationId: currentRec.id },
      });
      const updated = res?.record || currentRec;
      // Update strictly in-place without reordering or resetting scrollTop!
      applyRecordView(updated, { keepPolishDone: true });
      polishBtn.classList.add('zh-mini-btn-done');
      polishBtn.textContent = '✓ 润色完成';
      polishBtn.disabled = false;

      card.classList.remove('zh-card-flash');
      void card.offsetWidth;
      card.classList.add('zh-card-flash');
      setTimeout(() => card.classList.remove('zh-card-flash'), 1600);

      const list = zhTitleUiState.status?.recentRecords || [];
      const idx = list.findIndex((item) => item.id === updated.id);
      if (idx !== -1) list[idx] = updated;
      updateZhTranslatedCounter();

      // Update CLI status pill quietly if worker became warm
      const cliPill = $('zh-cli-status');
      if (cliPill && updated.provider?.startsWith('agy-cli:')) {
        cliPill.classList.remove('missing');
        cliPill.classList.add('ready');
        cliPill.textContent = 'CLI 常驻热机';
      }

      const elapsedLabel = res?.elapsedMs ? ` · ${(res.elapsedMs / 1000).toFixed(1)}s` : '';
      toast(`润色完成：${updated.translatedTitle}${elapsedLabel}`, 'success');

      doneResetTimer = setTimeout(() => {
        doneResetTimer = null;
        polishBtn.classList.remove('zh-mini-btn-done');
        polishBtn.textContent = '模型润色';
      }, 2200);
    } catch (err) {
      toast(`模型润色失败: ${err.message}`, 'error');
      applyRecordView(currentRec);
    }
  });

  actionsCol.appendChild(revertBtn);
  actionsCol.appendChild(polishBtn);
  card.appendChild(actionsCol);
  return card;
}

function renderZhRecordsList(records) {
  const listEl = $('zh-records-list');
  const metaEl = $('zh-records-meta');
  if (!listEl) return;

  const prevScrollTop = listEl.scrollTop;
  listEl.innerHTML = '';
  if (metaEl) metaEl.textContent = records.length > 0 ? `共 ${records.length} 条` : '';

  if (!records || records.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'zh-empty-hint';
    empty.textContent = '暂无转换记录；新会话出现英文标题时会自动转为中文';
    listEl.appendChild(empty);
    return;
  }

  for (const rec of records) {
    listEl.appendChild(renderZhRecordCard(rec));
  }

  listEl.scrollTop = prevScrollTop;
}

function renderZhScanResults(candidates) {
  zhTitleUiState.scannedCandidates = candidates || [];
  const box = $('zh-scan-box');
  const summaryEl = $('zh-scan-summary');
  const listEl = $('zh-scan-list');
  const batchBtn = $('btn-zh-batch');
  const selectAllChk = $('zh-select-all-chk');
  if (!box || !listEl) return;

  box.style.display = 'flex';
  listEl.innerHTML = '';

  if (zhTitleUiState.scannedCandidates.length === 0) {
    if (summaryEl) summaryEl.textContent = '扫描结果：未发现英文会话标题';
    if (batchBtn) {
      batchBtn.disabled = true;
      batchBtn.textContent = '批量转为中文';
    }
    const empty = document.createElement('div');
    empty.className = 'zh-empty-hint';
    empty.textContent = '所有顶层会话标题均已包含中文，无需转换';
    listEl.appendChild(empty);
    return;
  }

  if (summaryEl) {
    summaryEl.textContent = `发现 ${zhTitleUiState.scannedCandidates.length} 条英文标题`;
  }

  const updateBatchBtn = () => {
    const allChecks = listEl.querySelectorAll('input[data-conv-id]');
    const checkedCount = listEl.querySelectorAll('input[data-conv-id]:checked').length;
    if (selectAllChk) {
      selectAllChk.checked = allChecks.length > 0 && checkedCount === allChecks.length;
    }
    if (batchBtn) {
      batchBtn.disabled = checkedCount === 0;
      batchBtn.textContent = checkedCount > 0 ? `批量转为中文 (${checkedCount})` : '批量转为中文';
    }
  };

  for (const item of zhTitleUiState.scannedCandidates) {
    const card = document.createElement('label');
    card.className = 'zh-item-card';
    card.style.cursor = 'pointer';

    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = !item.previouslyReverted;
    chk.dataset.convId = item.id;
    chk.style.marginTop = '2px';
    chk.addEventListener('change', updateBatchBtn);

    const main = document.createElement('div');
    main.className = 'zh-item-main';

    const titleEl = document.createElement('div');
    titleEl.className = 'zh-item-title-new';
    titleEl.textContent = item.previouslyReverted ? `${item.title}（曾撤销）` : item.title;

    const subEl = document.createElement('div');
    subEl.className = 'zh-item-title-old';
    subEl.textContent = item.summary || '（无首句摘要）';

    main.appendChild(titleEl);
    main.appendChild(subEl);

    card.appendChild(chk);
    card.appendChild(main);
    listEl.appendChild(card);
  }

  updateBatchBtn();
}

function collectZhConfigFromForm() {
  const termsRaw = ($('zh-protected-terms')?.value || '').trim();
  const protectedTerms = termsRaw
    ? termsRaw.split(/[,，\r\n]+/).map((s) => s.trim()).filter(Boolean)
    : [];

  return {
    enabled: Boolean($('zh-enabled-toggle')?.checked),
    provider: zhTitleUiState.selectedProvider,
    antigravityMode: $('zh-ag-mode')?.value === 'desktop' ? 'desktop' : 'agy_cli',
    agyCliModel: $('zh-ag-cli-model')?.value || 'gemini-4-hydrogen-low',
    antigravityModel: $('zh-ag-model')?.value === 'flash' ? 'flash' : 'flash_lite',
    onlyWhenSummaryHasCjk: Boolean($('zh-cjk-only-toggle')?.checked),
    protectedTerms,
    llm: {
      protocol: $('zh-llm-protocol')?.value || 'openai',
      baseUrl: ($('zh-llm-baseurl')?.value || '').trim(),
      model: ($('zh-llm-model')?.value || '').trim(),
      apiKey: ($('zh-llm-apikey')?.value || '').trim(),
      clearApiKey: zhTitleUiState.clearApiKeyPending,
    },
  };
}

async function refreshZhTitleStatus() {
  try {
    const status = await callApi('/api/zh-title/status');
    renderZhStatus(status);
    return status;
  } catch {
    const btn = $('btn-zh-title');
    if (btn) btn.style.display = 'none';
    return null;
  }
}

function openZhTitleModal() {
  const modal = $('zh-title-modal');
  if (!modal) return;
  modal.style.display = 'flex';
  const testOut = $('zh-test-output');
  if (testOut) testOut.style.display = 'none';
  refreshZhTitleStatus();
}

function closeZhTitleModal() {
  const modal = $('zh-title-modal');
  if (modal) modal.style.display = 'none';
}

function initZhTitleUI() {
  const triggerBtn = $('btn-zh-title');
  const modal = $('zh-title-modal');
  if (!triggerBtn || !modal) return;

  // Hide button inside embedded third-party iframe mode if desired? Keep accessible unless API unavailable.
  refreshZhTitleStatus();

  triggerBtn.addEventListener('click', openZhTitleModal);
  $('btn-zh-close')?.addEventListener('click', closeZhTitleModal);

  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeZhTitleModal();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal.style.display !== 'none') {
      closeZhTitleModal();
    }
  });

  // Tab switch
  modal.querySelectorAll('.zh-tab').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      const target = tabBtn.dataset.tab;
      modal.querySelectorAll('.zh-tab').forEach((b) => {
        const active = b.dataset.tab === target;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      $('zh-panel-settings')?.classList.toggle('active', target === 'settings');
      $('zh-panel-history')?.classList.toggle('active', target === 'history');
    });
  });

  // Instant toggle for main enabled switch
  $('zh-enabled-toggle')?.addEventListener('change', async (e) => {
    const enabled = Boolean(e.target.checked);
    try {
      const status = await callApi('/api/zh-title/config', {
        method: 'POST',
        body: { enabled },
      });
      renderZhStatus(status);
      toast(enabled ? '已开启自动中文会话标题' : '已暂停自动中文会话标题', 'success');
    } catch (err) {
      e.target.checked = !enabled;
      toast(`切换失败: ${err.message}`, 'error');
    }
  });

  // Provider segmented buttons
  $('zh-provider-segment')?.querySelectorAll('.zh-seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => setZhProviderUI(btn.dataset.provider));
  });

  // Antigravity built-in execution mode switch (agy_cli vs desktop)
  $('zh-ag-mode')?.addEventListener('change', (e) => {
    syncZhAgModeUI(e.target.value);
  });

  // LLM preset chips
  modal.querySelectorAll('.zh-preset-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const preset = LLM_PRESETS[chip.dataset.preset];
      if (!preset) return;
      if ($('zh-llm-protocol')) $('zh-llm-protocol').value = preset.protocol;
      if ($('zh-llm-baseurl')) $('zh-llm-baseurl').value = preset.baseUrl;
      if ($('zh-llm-model')) $('zh-llm-model').value = preset.model;
      toast(`已填入 ${chip.textContent} 预设参数`, 'info');
    });
  });

  // Clear stored API key
  $('btn-zh-clear-key')?.addEventListener('click', () => {
    zhTitleUiState.clearApiKeyPending = true;
    if ($('zh-llm-apikey')) $('zh-llm-apikey').value = '';
    if ($('zh-apikey-status')) $('zh-apikey-status').textContent = '（保存后将清除）';
  });

  // Save config
  $('btn-zh-save')?.addEventListener('click', async () => {
    const btn = $('btn-zh-save');
    btn.disabled = true;
    try {
      const payload = collectZhConfigFromForm();
      const status = await callApi('/api/zh-title/config', {
        method: 'POST',
        body: payload,
      });
      renderZhStatus(status);
      toast('自动中文标题配置已保存', 'success');
    } catch (err) {
      toast(`保存失败: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Test translation
  $('btn-zh-test')?.addEventListener('click', async () => {
    const btn = $('btn-zh-test');
    const outEl = $('zh-test-output');
    btn.disabled = true;
    btn.textContent = '测试中...';
    if (outEl) {
      outEl.style.display = 'none';
      outEl.classList.remove('error');
    }
    try {
      const res = await callApi('/api/zh-title/test', {
        method: 'POST',
        body: {
          text: 'Dungeon Record Deletion Logic',
          summary: '目前最后一条记录不能删除，删除时要求删除整条打本记录。',
          config: collectZhConfigFromForm(),
        },
      });
      if (outEl) {
        outEl.style.display = 'block';
        outEl.textContent = `测试成功（${res.provider} · ${res.elapsedMs}ms）：${res.input} → ${res.output}` +
          (res.fallbackReason ? `（已自动降级：${res.fallbackReason}）` : '');
      }
    } catch (err) {
      if (outEl) {
        outEl.style.display = 'block';
        outEl.classList.add('error');
        outEl.textContent = `测试失败：${err.message}`;
      }
    } finally {
      btn.disabled = false;
      btn.textContent = '测试翻译';
    }
  });

  // Scan historical English conversations
  $('btn-zh-scan')?.addEventListener('click', async () => {
    const btn = $('btn-zh-scan');
    btn.disabled = true;
    btn.textContent = '扫描中...';
    try {
      const res = await callApi('/api/zh-title/scan');
      renderZhScanResults(res.candidates || []);
    } catch (err) {
      toast(`扫描失败: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '扫描英文会话';
    }
  });

  // Select all toggle
  $('zh-select-all-chk')?.addEventListener('change', (e) => {
    const checked = Boolean(e.target.checked);
    const listEl = $('zh-scan-list');
    if (!listEl) return;
    listEl.querySelectorAll('input[data-conv-id]').forEach((chk) => {
      chk.checked = checked;
    });
    const batchBtn = $('btn-zh-batch');
    const count = checked ? listEl.querySelectorAll('input[data-conv-id]').length : 0;
    if (batchBtn) {
      batchBtn.disabled = count === 0;
      batchBtn.textContent = count > 0 ? `批量转为中文 (${count})` : '批量转为中文';
    }
  });

  // Batch translate selected
  $('btn-zh-batch')?.addEventListener('click', async () => {
    const listEl = $('zh-scan-list');
    const batchBtn = $('btn-zh-batch');
    if (!listEl || !batchBtn) return;

    const ids = Array.from(listEl.querySelectorAll('input[data-conv-id]:checked'))
      .map((chk) => chk.dataset.convId)
      .filter(Boolean);
    if (ids.length === 0) return;

    batchBtn.disabled = true;
    batchBtn.textContent = `转换中 (0/${ids.length})...`;
    try {
      const res = await callApi('/api/zh-title/batch', {
        method: 'POST',
        body: { ids },
      });
      toast(`批量转换完成：成功 ${res.translatedCount} 条` + (res.errorCount ? `，失败 ${res.errorCount} 条` : ''), 'success');
      await refreshZhTitleStatus();
      // Refresh scan list so completed items disappear
      const scanRes = await callApi('/api/zh-title/scan');
      renderZhScanResults(scanRes.candidates || []);
    } catch (err) {
      toast(`批量转换失败: ${err.message}`, 'error');
      batchBtn.disabled = false;
      batchBtn.textContent = `批量转为中文 (${ids.length})`;
    }
  });
}

// ---------------------------------------------------------------------------
// Host Light/Dark Theme Synchronization (Matches Antigravity Native Surface)
// ---------------------------------------------------------------------------
function syncHostColorScheme() {
  try {
    const bg = getComputedStyle(document.body).backgroundColor || '';
    const m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (m) {
      const lum = (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
      document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
      return;
    }
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.dataset.theme = prefersDark ? 'dark' : 'light';
  } catch {
    // ignore theme probe error
  }
}

window.addEventListener('message', (event) => {
  if (event.data?.type === 'theme-change') {
    requestAnimationFrame(syncHostColorScheme);
  }
});

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------
document.addEventListener('DOMContentLoaded', () => {
  syncHostColorScheme();
  initEvents();
  lastKnownSearch = window.location.search || '';
  syncWithUrl(true);
  notifyHostReady();
});
