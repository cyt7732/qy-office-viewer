// QY Office Viewer - Pure Utility & Security Helpers
// Shared between main.mjs and unit verification scripts.

import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const ALLOWED_PREVIEW_EXTS = new Set([
  '.docx',
  '.doc',
  '.xlsx',
  '.xls',
  '.csv',
  '.pdf',
  '.pptx',
  '.ppt',
  '.txt',
  '.md',
  '.json',
]);

export const SPREADSHEET_EXTS = new Set(['.xlsx', '.xls', '.csv']);

export const MIME_TYPES = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.csv': 'text/csv; charset=utf-8',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

export function getFileType(ext) {
  switch ((ext || '').toLowerCase()) {
    case '.docx':
    case '.doc':
      return 'word';
    case '.xlsx':
    case '.xls':
    case '.csv':
      return 'excel';
    case '.pdf':
      return 'pdf';
    case '.pptx':
    case '.ppt':
      return 'ppt';
    case '.txt':
    case '.md':
    case '.json':
      return 'text';
    default:
      return 'other';
  }
}

export function isAllowedPreviewExt(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  return ALLOWED_PREVIEW_EXTS.has(extname(filePath).toLowerCase());
}

export function isSpreadsheetExt(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  return SPREADSHEET_EXTS.has(extname(filePath).toLowerCase());
}

export function safeStat(filePath) {
  try {
    const st = statSync(filePath);
    return {
      size: st.size,
      mtime: st.mtimeMs,
      isFile: st.isFile(),
      isDir: st.isDirectory(),
    };
  } catch {
    return null;
  }
}

/**
 * Resolves only an exact file match (allowing case-insensitive basename match
 * on case-sensitive filesystems). Never substitutes a different/similar file.
 */
export function resolveExactPath(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return null;
  const targetPath = inputPath.trim().replace(/^["']|["']$/g, '');
  if (!targetPath) return null;

  if (existsSync(targetPath)) {
    const st = safeStat(targetPath);
    if (st?.isFile) {
      return resolve(targetPath);
    }
    return null;
  }

  try {
    const dir = dirname(targetPath);
    if (!existsSync(dir)) return null;
    const targetLower = basename(targetPath).toLowerCase();
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isFile() && ent.name.toLowerCase() === targetLower) {
        return resolve(join(dir, ent.name));
      }
    }
  } catch {
    // ignore directory read error
  }

  return null;
}

/**
 * Finds similar previewable files in the same directory for user confirmation
 * when the exact target path does not exist.
 */
export function findSimilarCandidates(inputPath, maxResults = 5) {
  if (!inputPath || typeof inputPath !== 'string') return [];
  const targetPath = inputPath.trim().replace(/^["']|["']$/g, '');
  if (!targetPath) return [];

  try {
    const dir = dirname(targetPath);
    if (!existsSync(dir)) return [];

    const targetBase = basename(targetPath);
    const targetExt = extname(targetBase).toLowerCase();
    const targetStem = basename(targetBase, extname(targetBase)).toLowerCase();
    const cleanTarget = targetStem.replace(/[\s_\-\(\)（）【】\[\]]/g, '');
    if (!cleanTarget) return [];

    const targetChars = Array.from(cleanTarget);
    const entries = readdirSync(dir, { withFileTypes: true });
    const candidates = [];

    for (const ent of entries) {
      if (!ent.isFile()) continue;
      if (!isAllowedPreviewExt(ent.name)) continue;

      const fExt = extname(ent.name).toLowerCase();
      const fStem = basename(ent.name, extname(ent.name)).toLowerCase();
      const cleanCandidate = fStem.replace(/[\s_\-\(\)（）【】\[\]]/g, '');
      if (!cleanCandidate) continue;

      let matches = 0;
      const candidateChars = Array.from(cleanCandidate);
      for (const ch of targetChars) {
        const idx = candidateChars.indexOf(ch);
        if (idx !== -1) {
          matches++;
          candidateChars.splice(idx, 1);
        }
      }

      const similarity = (2 * matches) / (cleanTarget.length + cleanCandidate.length);
      if (similarity < 0.45) continue;

      const fullPath = resolve(join(dir, ent.name));
      const st = safeStat(fullPath);
      if (!st) continue;

      candidates.push({
        name: ent.name,
        path: fullPath,
        size: st.size,
        mtime: st.mtime,
        ext: fExt,
        type: getFileType(fExt),
        similarity: Number(similarity.toFixed(4)),
        _sameExt: fExt === targetExt ? 1 : 0,
      });
    }

    candidates.sort((a, b) => (
      (b.similarity - a.similarity) ||
      (b._sameExt - a._sameExt) ||
      (b.mtime - a.mtime)
    ));

    return candidates.slice(0, maxResults).map(({ _sameExt, ...rest }) => rest);
  } catch {
    return [];
  }
}

/**
 * Decodes CSV raw bytes with BOM inspection, strict UTF-8 validation,
 * and automatic GB18030 fallback for legacy Windows/Excel Chinese CSVs.
 */
export function decodeCsvBuffer(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.length === 0) return '';

  // UTF-8 BOM
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }

  // UTF-16LE BOM
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }

  // UTF-16BE BOM (swap pairs into LE copy)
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

  // Strict UTF-8 check, fallback to GB18030
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('gb18030').decode(bytes);
  }
}

/**
 * Validates and sanitizes CMap filenames to prevent directory traversal.
 */
export function sanitizeCmapFileName(name) {
  if (typeof name !== 'string' || !name) return null;
  if (name.includes('..') || name.includes('/') || name.includes('\\')) return null;
  if (!/^[A-Za-z0-9._-]+\.bcmap$/.test(name)) return null;
  return name;
}

// ---------------------------------------------------------------------------
// Safe Windows PowerShell & Explorer Command Builders
// ---------------------------------------------------------------------------
let cachedPsExe = null;

function canStatOrLstat(filePath) {
  if (existsSync(filePath)) return true;
  try {
    lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function resolveWinFallbackPowerShellExe() {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const sysPs = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(sysPs) ? sysPs : 'powershell.exe';
}

export function resolveWinPowerShellExe() {
  if (cachedPsExe) return cachedPsExe;

  const pathEntries = (process.env.PATH || '').split(';').filter(Boolean);
  for (const dir of pathEntries) {
    const candidate = join(dir, 'pwsh.exe');
    if (canStatOrLstat(candidate)) {
      cachedPsExe = candidate;
      return cachedPsExe;
    }
  }

  const programFilesPwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  if (canStatOrLstat(programFilesPwsh)) {
    cachedPsExe = programFilesPwsh;
    return cachedPsExe;
  }

  cachedPsExe = resolveWinFallbackPowerShellExe();
  return cachedPsExe;
}

export function escapePsSingleQuoted(str) {
  return String(str).replace(/'/g, "''");
}

export function encodePsCommand(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64');
}

function buildWinPsInvocation(script, exeOverride) {
  return {
    command: exeOverride || resolveWinPowerShellExe(),
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      encodePsCommand(script),
    ],
    script,
  };
}

export function buildWinOpenArgs(absPath, exeOverride) {
  const escaped = escapePsSingleQuoted(absPath);
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$psi = New-Object System.Diagnostics.ProcessStartInfo',
    `$psi.FileName = '${escaped}'`,
    '$psi.UseShellExecute = $true',
    '[void][System.Diagnostics.Process]::Start($psi)',
  ].join('; ');
  return buildWinPsInvocation(script, exeOverride);
}

export function buildWinRevealArgs(absPath) {
  const cleanPath = String(absPath).replace(/"/g, '');
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const explorerPath = join(systemRoot, 'explorer.exe');
  return {
    command: existsSync(explorerPath) ? explorerPath : 'explorer.exe',
    args: [`/select,"${cleanPath}"`],
    verbatim: true,
  };
}

export function buildWinClipboardArgs(text, exeOverride) {
  const escaped = escapePsSingleQuoted(text);
  return buildWinPsInvocation(`Set-Clipboard -Value '${escaped}'`, exeOverride);
}

// ---------------------------------------------------------------------------
// Cross-Platform macOS & Linux Command Builders
// ---------------------------------------------------------------------------
export function buildMacUtf8Env(baseEnv = process.env) {
  const env = { ...baseEnv };
  const hasUtf8 = [env.LC_ALL, env.LC_CTYPE, env.LANG].some(
    (val) => typeof val === 'string' && /utf-?8/i.test(val)
  );
  if (!hasUtf8) {
    env.LANG = (baseEnv.LANG && /utf-?8/i.test(baseEnv.LANG)) ? baseEnv.LANG : 'en_US.UTF-8';
    env.LC_CTYPE = 'UTF-8';
  }
  return env;
}

export function buildMacRevealArgs(absPath) {
  return {
    command: 'open',
    args: ['-R', String(absPath)],
  };
}

export function toSafeFileUri(absPath) {
  const raw = String(absPath || '');
  const uri = raw.startsWith('/')
    ? `file://${raw.split('/').map((seg, idx) => (idx === 0 ? '' : encodeURIComponent(seg))).join('/')}`
    : pathToFileURL(raw).href;
  return uri.replace(/'/g, '%27');
}

export function buildLinuxRevealChain(absPath) {
  const pathStr = String(absPath);
  const uri = toSafeFileUri(pathStr);
  return [
    {
      command: 'gdbus',
      args: [
        'call',
        '--session',
        '--dest',
        'org.freedesktop.FileManager1',
        '--object-path',
        '/org/freedesktop/FileManager1',
        '--method',
        'org.freedesktop.FileManager1.ShowItems',
        `['${uri}']`,
        '',
      ],
      mode: 'dbus',
    },
    {
      command: 'dbus-send',
      args: [
        '--session',
        '--print-reply',
        '--dest=org.freedesktop.FileManager1',
        '/org/freedesktop/FileManager1',
        'org.freedesktop.FileManager1.ShowItems',
        `array:string:${uri}`,
        'string:',
      ],
      mode: 'dbus',
    },
    {
      command: 'xdg-open',
      args: [dirname(pathStr)],
      mode: 'fallback-dir',
    },
  ];
}

export function buildLinuxClipboardChain(env = process.env) {
  const isWayland =
    Boolean(env.WAYLAND_DISPLAY) ||
    String(env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland';

  const wlCopy = { command: 'wl-copy', args: [] };
  const xclip = { command: 'xclip', args: ['-selection', 'clipboard'] };
  const xsel = { command: 'xsel', args: ['--clipboard', '--input'] };

  return isWayland ? [wlCopy, xclip, xsel] : [xclip, xsel, wlCopy];
}

// ---------------------------------------------------------------------------
// Spreadsheet Trimming & Row-Bounded HTML Rendering
// ---------------------------------------------------------------------------
export const DEFAULT_SHEET_MAX_ROWS = 2000;

function hasCellDisplayContent(cell) {
  if (!cell || cell.t === 'z') return false;
  if (cell.w !== undefined && String(cell.w).trim() !== '') return true;
  if (cell.v !== undefined && cell.v !== null && String(cell.v).trim() !== '') return true;
  if (cell.f !== undefined && String(cell.f).trim() !== '') return true;
  return false;
}

export function trimWorksheetRange(ws, xlsxUtils) {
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

export function renderWorksheetToHtml(ws, xlsxUtils, { maxRows = DEFAULT_SHEET_MAX_ROWS } = {}) {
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

// ---------------------------------------------------------------------------
// Office File Magic Inspection & LibreOffice Discovery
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

export function inspectOfficeBuffer(buf) {
  const bytes = buf instanceof Uint8Array
    ? buf
    : (buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(0));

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

  // Text-based masqueraded documents (RTF / MHTML / HTML / Word XML)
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

export function isConvertibleDocxFallbackKind(kind) {
  return (
    kind === 'ole2_doc' ||
    kind === 'ole2_other' ||
    kind === 'rtf' ||
    kind === 'html' ||
    kind === 'mhtml' ||
    kind === 'word_xml'
  );
}

export function findLibreOfficeExe(env = process.env, plat = process.platform) {
  if (plat === 'win32') {
    const winCandidates = [
      'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
      'C:\\Program Files\\LibreOffice\\program\\soffice.com',
      'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
      'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.com',
    ];
    for (const candidate of winCandidates) {
      if (canStatOrLstat(candidate)) return candidate;
    }
    const pathEntries = (env.PATH || env.Path || '').split(';').filter(Boolean);
    for (const dir of pathEntries) {
      for (const name of ['soffice.exe', 'soffice.com', 'soffice']) {
        const candidate = join(dir, name);
        if (canStatOrLstat(candidate)) return candidate;
      }
    }
    return null;
  }

  if (plat === 'darwin') {
    const macCandidates = [
      '/Applications/LibreOffice.app/Contents/MacOS/soffice',
      '/opt/homebrew/bin/soffice',
      '/usr/local/bin/soffice',
    ];
    for (const candidate of macCandidates) {
      if (canStatOrLstat(candidate)) return candidate;
    }
  } else {
    const linuxCandidates = [
      '/usr/bin/soffice',
      '/usr/bin/libreoffice',
      '/usr/local/bin/soffice',
    ];
    for (const candidate of linuxCandidates) {
      if (canStatOrLstat(candidate)) return candidate;
    }
  }

  const pathEntries = (env.PATH || '').split(':').filter(Boolean);
  for (const dir of pathEntries) {
    for (const name of ['soffice', 'libreoffice']) {
      const candidate = join(dir, name);
      if (canStatOrLstat(candidate)) return candidate;
    }
  }
  return null;
}
