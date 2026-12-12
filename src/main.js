
// Safe IPC sender that prevents "Object has been destroyed" crashes
function safeSend(win, channel, ...args) {
  try {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, ...args);
    }
  } catch (e) {
    // Ignore destroyed window race conditions
  }
}

process.on('uncaughtException', (err) => {
  console.error('[Main Process Exception Guarded]:', err && err.stack ? err.stack : err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Main Process UnhandledRejection Guarded]:', reason);
});

// Polyfill web primitives for pdf-parse v2 in Electron runtime
if (typeof globalThis.DOMMatrix === 'undefined') {
  globalThis.DOMMatrix = class DOMMatrix {
    constructor() { this.a = 1; this.b = 0; this.c = 0; this.d = 1; this.e = 0; this.f = 0; }
  };
}
if (typeof globalThis.ImageData === 'undefined') {
  globalThis.ImageData = class ImageData {
    constructor(w, h) { this.width = w; this.height = h; this.data = new Uint8ClampedArray(w * h * 4); }
  };
}
if (typeof globalThis.Path2D === 'undefined') {
  globalThis.Path2D = class Path2D {};
}

const { app, BrowserWindow, ipcMain, globalShortcut, screen, shell, dialog, session, powerMonitor, powerSaveBlocker } = require('electron');
const path = require('path');
const fs = require('fs');
const { createMobileMirror } = require('./mobileServer');
const { buildSessionReportText, buildSessionReportHtmlAsync, buildSessionName, buildSessionExportFilename } = require('./sessionExport');

let appSuspensionBlockerId = null;

// Route Chromium cache to writable temp dir while keeping GPU shader/program caches enabled
const os = require('os');
const cacheDir = path.join(os.tmpdir(), 'InterviewAI-cache');
try { if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true }); } catch (_) {}
app.commandLine.appendSwitch('disk-cache-dir', cacheDir);

// Enable speech recognition & media
app.commandLine.appendSwitch('enable-features', 'MediaDevices,WebRTC,SpeechRecognition,WebSpeech');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream', 'false');
app.commandLine.appendSwitch('enable-speech-input');
app.commandLine.appendSwitch('allow-http-background-page');

let overlayWin = null;
let controlWin = null;
let currentOpacity = 0.92;
let overlayVisible = true;
let antiTabSwitchShield = true; // Solution C: Strict non-activating overlay
let mobileMirror = null;

const ALLOWED_MEDIA_PERMISSIONS = new Set([
  'media', 'audioCapture', 'videoCapture', 'display-capture',
  'clipboard-read', 'clipboard-sanitized-write', 'notifications',
  'fullscreen', 'mediaKeySystem'
]);
const MAX_REF_FILE_BYTES = 50 * 1024 * 1024;
const MAX_SAVED_SESSIONS = 40;

const appDataDir = app.getPath('appData');
const userDataPath = path.join(appDataDir, 'interviewai-pro');
try {
  if (!fs.existsSync(userDataPath)) fs.mkdirSync(userDataPath, { recursive: true });
  app.setPath('userData', userDataPath);
} catch (_) {}

const settingsFile = path.join(userDataPath, 'settings.json');
const sessionsFile = path.join(userDataPath, 'sessions.json');

let settingsCache = null;
let settingsDirty = false;
let settingsWriteGen = 0;
let settingsFlushTimer = null;
let settingsWriteChain = Promise.resolve();

let sessionsCache = null;
let sessionsDirty = false;
let sessionsWriteGen = 0;
let sessionsFlushTimer = null;
let sessionsWriteChain = Promise.resolve();

let tmpFileSeq = 0;
let isAppQuitting = false;
let isOverlayCollapsed = false;

async function writeFileAtomic(targetPath, content) {
  const tmpPath = `${targetPath}.${process.pid}.${++tmpFileSeq}.tmp`;
  try {
    await fs.promises.writeFile(tmpPath, content, 'utf8');
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await fs.promises.rename(tmpPath, targetPath);
        return;
      } catch (err) {
        const retryable = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
        if (!retryable || attempt === 2) throw err;
        await new Promise(r => setTimeout(r, 20 * (attempt + 1)));
      }
    }
  } catch (err) {
    try { await fs.promises.unlink(tmpPath); } catch (_) {}
    throw err;
  }
}

function writeFileAtomicSync(targetPath, content) {
  const tmpPath = `${targetPath}.${process.pid}.${++tmpFileSeq}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
}

function loadSettings() {
  if (settingsCache === null) {
    try { settingsCache = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) || {}; } catch { settingsCache = {}; }
  }
  return {
    ...settingsCache,
    apiKeys: settingsCache.apiKeys ? { ...settingsCache.apiKeys } : {}
  };
}

function saveSettings(data) {
  if (!data || typeof data !== 'object') return;
  settingsCache = {
    ...data,
    apiKeys: data.apiKeys ? { ...data.apiKeys } : {}
  };
  settingsDirty = true;
  const gen = ++settingsWriteGen;
  if (settingsFlushTimer) clearTimeout(settingsFlushTimer);
  settingsFlushTimer = setTimeout(() => {
    settingsFlushTimer = null;
    if (!settingsDirty || isAppQuitting) return;
    const payload = JSON.stringify(settingsCache, null, 2);
    settingsWriteChain = settingsWriteChain
      .then(() => writeFileAtomic(settingsFile, payload))
      .then(() => {
        if (settingsWriteGen === gen) settingsDirty = false;
      })
      .catch((err) => console.warn('[Settings] Async save failed:', err.message));
  }, 220);
}

function loadSessions() {
  if (sessionsCache === null) {
    try {
      const parsed = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
      sessionsCache = Array.isArray(parsed) ? parsed : [];
    } catch {
      sessionsCache = [];
    }
  }
  return sessionsCache.slice();
}

function saveSessions(data) {
  sessionsCache = Array.isArray(data) ? data.slice(0, MAX_SAVED_SESSIONS) : [];
  sessionsDirty = true;
  const gen = ++sessionsWriteGen;
  if (sessionsFlushTimer) clearTimeout(sessionsFlushTimer);
  sessionsFlushTimer = setTimeout(() => {
    sessionsFlushTimer = null;
    if (!sessionsDirty || isAppQuitting) return;
    const payload = JSON.stringify(sessionsCache);
    sessionsWriteChain = sessionsWriteChain
      .then(() => writeFileAtomic(sessionsFile, payload))
      .then(() => {
        if (sessionsWriteGen === gen) sessionsDirty = false;
      })
      .catch((err) => console.warn('[Sessions] Async save failed:', err.message));
  }, 900);
}

function flushDirtyDataSync() {
  if (settingsFlushTimer) { clearTimeout(settingsFlushTimer); settingsFlushTimer = null; }
  if (sessionsFlushTimer) { clearTimeout(sessionsFlushTimer); sessionsFlushTimer = null; }
  if (settingsDirty && settingsCache) {
    settingsDirty = false;
    try { writeFileAtomicSync(settingsFile, JSON.stringify(settingsCache, null, 2)); } catch {}
  }
  if (sessionsDirty && sessionsCache) {
    sessionsDirty = false;
    try { writeFileAtomicSync(sessionsFile, JSON.stringify(sessionsCache)); } catch {}
  }
}

function hardenWindowNavigation(win) {
  if (!win || win.isDestroyed()) return;
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e, targetUrl) => {
    if (!String(targetUrl || '').startsWith('file://')) {
      e.preventDefault();
    }
  });
}

function configureSessionPermissions(sess) {
  if (!sess) return;
  sess.setPermissionRequestHandler((wc, permission, callback) => {
    callback(ALLOWED_MEDIA_PERMISSIONS.has(permission));
  });
  sess.setPermissionCheckHandler((wc, permission) => ALLOWED_MEDIA_PERMISSIONS.has(permission));
}

process.on('exit', (code) => {
  console.log('[PROCESS EXIT EVENT] Process exiting with code:', code);
});
app.on('before-quit', () => {
  console.log('[APP BEFORE-QUIT EVENT]');
  flushDirtyDataSync();
});
app.on('will-quit', () => {
  console.log('[APP WILL-QUIT EVENT]');
});
app.on('quit', (event, exitCode) => {
  console.log('[APP QUIT EVENT] Exit code:', exitCode);
});

const SUPPORTED_REFERENCE_EXTENSIONS = new Set([
  '.pdf', '.doc', '.docx', '.txt', '.md', '.markdown', '.csv', '.png', '.jpg', '.jpeg'
]);

function stripXml(value) {
  return String(value)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

async function extractPdfText(buffer) {
  let parser = null;
  try {
    const pdfPkg = require('pdf-parse');
    const PDFClass = pdfPkg.PDFParse || (typeof pdfPkg === 'function' ? pdfPkg : null);
    if (PDFClass && typeof PDFClass === 'function' && PDFClass.prototype && PDFClass.prototype.load) {
      parser = new PDFClass({ data: buffer });
      await parser.load();
      const res = await parser.getText();
      const txt = (res && typeof res.text === 'string') ? res.text : (typeof res === 'string' ? res : '');
      if (txt && txt.trim().length > 50) {
        console.log(`[PDF Extractor] Success via PDFParse: ${txt.length} chars extracted`);
        return txt.trim();
      }
    } else if (typeof pdfPkg === 'function') {
      const data = await pdfPkg(buffer);
      if (data && data.text && data.text.trim().length > 50) {
        console.log(`[PDF Extractor] Success via function: ${data.text.length} chars extracted`);
        return data.text.trim();
      }
    }
  } catch (err) {
    console.warn('[PDF Extractor] pdf-parse error:', err);
  } finally {
    if (parser && typeof parser.destroy === 'function') {
      try { await parser.destroy(); } catch (_) {}
    }
  }

  return '';
}

const MAX_DOCX_XML_BYTES = 16 * 1024 * 1024;

function extractZipEntryBuffer(zipBuf, targetEntryName, maxBytes = MAX_DOCX_XML_BYTES) {
  return new Promise((resolve) => {
    if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) { resolve(null); return; }
    // Locate End of Central Directory (0x06054b50) scanning backward up to 64KB + 22 bytes
    const minOff = Math.max(0, zipBuf.length - 65557);
    let eocdOff = -1;
    for (let i = zipBuf.length - 22; i >= minOff; i--) {
      if (zipBuf.readUInt32LE(i) === 0x06054b50) {
        eocdOff = i;
        break;
      }
    }
    if (eocdOff < 0) { resolve(null); return; }
    const entryCount = zipBuf.readUInt16LE(eocdOff + 10);
    const cdOffset = zipBuf.readUInt32LE(eocdOff + 16);
    if (cdOffset >= zipBuf.length) { resolve(null); return; }

    let pos = cdOffset;
    for (let n = 0; n < entryCount && pos + 46 <= zipBuf.length; n++) {
      if (zipBuf.readUInt32LE(pos) !== 0x02014b50) break;
      const compression = zipBuf.readUInt16LE(pos + 10);
      const compSize = zipBuf.readUInt32LE(pos + 20);
      const uncompSize = zipBuf.readUInt32LE(pos + 24);
      const nameLen = zipBuf.readUInt16LE(pos + 28);
      const extraLen = zipBuf.readUInt16LE(pos + 30);
      const commentLen = zipBuf.readUInt16LE(pos + 32);
      const localHdrOff = zipBuf.readUInt32LE(pos + 42);
      const nameStart = pos + 46;
      const nameEnd = nameStart + nameLen;
      if (nameEnd > zipBuf.length) break;
      const entryName = zipBuf.toString('utf8', nameStart, nameEnd);
      pos = nameEnd + extraLen + commentLen;
      if (entryName !== targetEntryName) continue;

      if (uncompSize > maxBytes || localHdrOff + 30 > zipBuf.length || zipBuf.readUInt32LE(localHdrOff) !== 0x04034b50) {
        resolve(null);
        return;
      }
      const lhNameLen = zipBuf.readUInt16LE(localHdrOff + 26);
      const lhExtraLen = zipBuf.readUInt16LE(localHdrOff + 28);
      const dataStart = localHdrOff + 30 + lhNameLen + lhExtraLen;
      const dataEnd = dataStart + compSize;
      if (dataEnd > zipBuf.length) { resolve(null); return; }
      const compressedSlice = zipBuf.subarray(dataStart, dataEnd);
      if (compression === 0) {
        resolve(compressedSlice.length <= maxBytes ? compressedSlice : null);
        return;
      }
      if (compression !== 8) { resolve(null); return; }
      const zlib = require('zlib');
      const inflater = zlib.createInflateRaw();
      const chunks = [];
      let total = 0;
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      inflater.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          inflater.destroy();
          finish(null);
          return;
        }
        chunks.push(chunk);
      });
      inflater.on('end', () => finish(Buffer.concat(chunks, total)));
      inflater.on('error', () => finish(null));
      inflater.end(compressedSlice);
      return;
    }
    resolve(null);
  });
}

async function extractDocxBuffer(buffer) {
  try {
    const xmlBuf = await extractZipEntryBuffer(buffer, 'word/document.xml', MAX_DOCX_XML_BYTES);
    return xmlBuf ? stripXml(xmlBuf.toString('utf8')) : '';
  } catch (err) {
    console.warn('[DOCX Extractor] Error:', err.message);
    return '';
  }
}

async function extractDocxText(filePath) {
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size > MAX_REF_FILE_BYTES) return '';
    const buffer = await fs.promises.readFile(filePath);
    return await extractDocxBuffer(buffer);
  } catch (err) {
    console.warn('[DOCX Extractor] File read error:', err.message);
    return '';
  }
}

async function extractReferenceFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const stat = await fs.promises.stat(filePath);
  const base = {
    name: path.basename(filePath),
    path: filePath,
    size: stat.size,
    type: ext.replace('.', '') || 'file',
    text: '',
    warning: ''
  };

  if (stat.size > MAX_REF_FILE_BYTES) {
    return { ...base, warning: 'File exceeds 50 MB limit and was skipped to protect memory.' };
  }

  if (!SUPPORTED_REFERENCE_EXTENSIONS.has(ext)) {
    return { ...base, warning: 'Unsupported file type skipped.' };
  }

  if (['.txt', '.md', '.markdown', '.csv'].includes(ext)) {
    return { ...base, text: await fs.promises.readFile(filePath, 'utf8') };
  }

  if (ext === '.docx') {
    const text = await extractDocxText(filePath);
    return { ...base, text, warning: text ? '' : 'Could not extract DOCX text.' };
  }

  if (ext === '.doc') {
    return { ...base, warning: 'Legacy .doc files are attached by name only. Save as .docx or .txt for text context.' };
  }

  if (ext === '.pdf') {
    const text = await extractPdfText(await fs.promises.readFile(filePath));
    return { ...base, text, warning: text ? '' : 'PDF text extraction found no selectable text.' };
  }

  return { ...base, warning: 'Image attached. OCR is not available in this local build, so only filename metadata is used.' };
}

// Apply WDA_EXCLUDEFROMCAPTURE cleanly whenever a window is created, shown, or restyled.
function applyContentProtection(win) {
  if (!win || win.isDestroyed()) return;
  try {
    win.setContentProtection(true);
  } catch (e) {
    console.warn('[Stealth] setContentProtection failed:', e.message);
  }
}

function rectsOverlap(a, b) {
  if (!a || !b) return false;
  return a.x < (b.x + b.width) && (a.x + a.width) > b.x && a.y < (b.y + b.height) && (a.y + a.height) > b.y;
}

let lastControlSkipTaskbar = false;
let controlBlurRestoreTimer = null;

function setControlSkipTaskbar(skip) {
  const next = Boolean(skip);
  if (!controlWin || controlWin.isDestroyed()) return;
  if (lastControlSkipTaskbar === next) return;
  lastControlSkipTaskbar = next;
  try { controlWin.setSkipTaskbar(next); } catch (_) {}
}

function hideControlWindow() {
  if (controlBlurRestoreTimer) { clearTimeout(controlBlurRestoreTimer); controlBlurRestoreTimer = null; }
  if (controlWin && !controlWin.isDestroyed()) {
    setControlSkipTaskbar(true);
    controlWin.hide();
    syncControlVisibility(false);
  }
  restoreOverlayTopMost();
}

function syncControlVisibility(isVisible) {
  if (controlWin && !controlWin.isDestroyed()) {
    safeSend(controlWin, 'control-visibility-changed', Boolean(isVisible));
  }
}

function lowerOverlayIfOverlappingControl() {
  if (controlBlurRestoreTimer) { clearTimeout(controlBlurRestoreTimer); controlBlurRestoreTimer = null; }
  if (!overlayWin || overlayWin.isDestroyed() || !overlayVisible) return;
  if (!controlWin || controlWin.isDestroyed() || !controlWin.isVisible()) return;
  try {
    if (rectsOverlap(controlWin.getBounds(), overlayWin.getBounds())) {
      overlayWin.setAlwaysOnTop(false);
    }
  } catch (_) {}
}

function restoreOverlayTopMost() {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  try {
    overlayWin.setAlwaysOnTop(true, 'screen-saver', 1);
  } catch (_) {}
}

function clampOverlayBounds(rawX, rawY, rawW, rawH) {
  const width = Math.max(300, Number.isFinite(Number(rawW)) ? Math.round(Number(rawW)) : 440);
  const height = Math.max(180, Number.isFinite(Number(rawH)) ? Math.round(Number(rawH)) : 560);
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay().workArea;
  const x = Number.isFinite(Number(rawX)) ? Math.round(Number(rawX)) : (primary.x + Math.max(0, primary.width - width - 20));
  const y = Number.isFinite(Number(rawY)) ? Math.round(Number(rawY)) : (primary.y + 20);
  const fitsAny = displays.some(d => {
    const wa = d.workArea;
    return (x + 60) > wa.x && x < (wa.x + wa.width - 40) && (y + 40) > wa.y && y < (wa.y + wa.height - 40);
  });
  if (fitsAny) return { x, y, width, height };
  return {
    x: primary.x + Math.max(0, primary.width - width - 20),
    y: primary.y + 20,
    width,
    height
  };
}

function showControlWindowSafe(shouldFocus = false) {
  if (controlBlurRestoreTimer) { clearTimeout(controlBlurRestoreTimer); controlBlurRestoreTimer = null; }
  if (!controlWin || controlWin.isDestroyed()) return;
  if (controlWin.isMinimized()) controlWin.restore();
  applyContentProtection(controlWin);
  // Ensure an always-on-top overlay overlapping controlWin does not swallow clicks on tabs/inputs.
  if (overlayWin && !overlayWin.isDestroyed() && overlayVisible) {
    try {
      if (rectsOverlap(controlWin.getBounds(), overlayWin.getBounds())) {
        overlayWin.setAlwaysOnTop(false);
      }
    } catch (_) {}
  }
  if (shouldFocus) {
    controlWin.show();
    controlWin.focus();
  } else {
    controlWin.showInactive();
  }
  try { controlWin.moveTop(); } catch (_) {}
  setControlSkipTaskbar(false);
  applyContentProtection(controlWin);
  syncControlVisibility(true);
}

let overlayCrashCount = 0;
let lastOverlayCrashAt = 0;

function createOverlay() {
  const settings = loadSettings();
  if (settings.antiTabSwitchShield !== undefined) {
    antiTabSwitchShield = !!settings.antiTabSwitchShield;
  }
  const initBounds = clampOverlayBounds(
    settings.overlayX,
    settings.overlayY,
    settings.overlayWidth,
    settings.overlayHeight
  );
  overlayVisible = false;

  overlayWin = new BrowserWindow({
    width: initBounds.width,
    height: initBounds.height,
    x: initBounds.x,
    y: initBounds.y,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    // focusable:false => the overlay never becomes the OS foreground window.
    // Clicking it still works (mouse messages are delivered), but the other
    // app keeps foreground focus, so it never receives a blur event.
    focusable: false,
    show: false,
    hasShadow: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      backgroundThrottling: false
    }
  });

  applyContentProtection(overlayWin);
  hardenWindowNavigation(overlayWin);
  overlayWin.setTitle('');
  overlayWin.setAlwaysOnTop(true, 'screen-saver', 1);
  currentOpacity = Math.max(0.1, Math.min(1.0, Number(settings.opacity) || 0.92));
  overlayWin.setOpacity(currentOpacity);
  overlayWin.loadFile(path.join(__dirname, 'overlay.html'));

  overlayWin.webContents.on('render-process-gone', (event, details) => {
    console.error('[OverlayWin Crash Guard] Renderer process gone:', details.reason);
    const now = Date.now();
    if (now - lastOverlayCrashAt > 15000) overlayCrashCount = 0;
    lastOverlayCrashAt = now;
    overlayCrashCount++;
    if (overlayCrashCount > 3) {
      console.error('[OverlayWin Crash Guard] Reload loop stopped after repeated crashes.');
      return;
    }
    if (overlayWin && !overlayWin.isDestroyed()) {
      overlayWin.loadFile(path.join(__dirname, 'overlay.html'));
    }
  });

  overlayWin.webContents.on('console-message', (event, level, message) => {
    if (level >= 2) console.log('[Overlay Console Error]:', message);
  });

  let boundsSaveTimer = null;
  const persistOverlayBounds = () => {
    if (isOverlayCollapsed) return;
    if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
    boundsSaveTimer = setTimeout(() => {
      boundsSaveTimer = null;
      if (isOverlayCollapsed || !overlayWin || overlayWin.isDestroyed()) return;
      const [x, y] = overlayWin.getPosition();
      const [w, h] = overlayWin.getSize();
      saveSettings({ ...loadSettings(), overlayX: x, overlayY: y, overlayWidth: w, overlayHeight: h });
    }, 250);
  };
  overlayWin.on('moved', persistOverlayBounds);
  overlayWin.on('resized', persistOverlayBounds);

  // Release the temporary focus we took for typing as soon as focus leaves.
  overlayWin.on('blur', () => {
    setOverlayFocusable(false);
    if (overlayWin && !overlayWin.isDestroyed()) {
      overlayWin.setSkipTaskbar(true);
    }
  });

  // The window is created with show:false, so it is already hidden here.
  // Do NOT call hide() on it: a hide -> show cycle leaves a non-activating
  // window without mouse input.
  overlayWin.webContents.on('did-finish-load', () => {
    const s = loadSettings();
    applyContentProtection(overlayWin);
    safeSend(overlayWin, 'set-theme', s.theme || 'dark');
    if (s.fontSize) safeSend(overlayWin, 'set-fontsize', s.fontSize);
    safeSend(overlayWin, 'auto-send-state', lastAutoSendState);
    safeSend(overlayWin, 'anti-tab-shield-state', antiTabSwitchShield);
    safeSend(overlayWin, 'overlay-visibility', overlayVisible);
    safeSend(controlWin, 'overlay-visibility', overlayVisible);
    mobileMirror?.updateState({ overlayVisible });
  });

  overlayWin.on('closed', () => {
    if (boundsSaveTimer) { clearTimeout(boundsSaveTimer); boundsSaveTimer = null; }
    overlayWin = null;
  });
}

// ── FOCUS HYGIENE ──────────────────────────────────────────────────
// The overlay is created non-activating so it can never become the OS
// foreground window. Any app in front (meeting / assessment web page) keeps
// foreground focus, so it never receives a window blur and never reports
// "do not switch windows". Focus is only borrowed while the user is
// actually typing in the overlay's follow-up box, and handed straight back.
let overlayFocusable = false;

function setOverlayFocusable(focusable) {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  // Solution C: If Anti-Tab Switch Shield is active, refuse to make window focusable
  if (antiTabSwitchShield && focusable) {
    focusable = false;
  }
  if (overlayFocusable === focusable) return;
  overlayFocusable = focusable;
  try {
    overlayWin.setFocusable(focusable);
    overlayWin.setSkipTaskbar(true);
    applyContentProtection(overlayWin);
  } catch (e) {
    console.warn('[Focus] setFocusable failed:', e.message);
  }
}

function toggleAntiTabShield(forcedVal) {
  antiTabSwitchShield = typeof forcedVal === 'boolean' ? forcedVal : !antiTabSwitchShield;
  saveSettings({ ...loadSettings(), antiTabSwitchShield });

  if (antiTabSwitchShield) {
    setOverlayFocusable(false);
  }

  safeSend(overlayWin, 'anti-tab-shield-state', antiTabSwitchShield);
  safeSend(controlWin, 'anti-tab-shield-state', antiTabSwitchShield);
  console.log('[Anti-Tab Switch Shield] State changed to:', antiTabSwitchShield ? 'ON (Safe Mode)' : 'OFF (Normal Mode)');
}

ipcMain.on('toggle-anti-tab-shield', (_, val) => {
  toggleAntiTabShield(val);
});
ipcMain.handle('get-anti-tab-shield-state', () => antiTabSwitchShield);

function showOverlay() {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  overlayWin.setSkipTaskbar(true);
  overlayWin.setIgnoreMouseEvents(false);
  overlayWin.setOpacity(currentOpacity);
  overlayWin.showInactive();
  applyContentProtection(overlayWin);
}

// Hiding the overlay must NOT call hide(): a hide -> show cycle permanently
// strips mouse input from a non-activating window, leaving every button dead.
// Fading it out and letting clicks pass through keeps the window alive.
function hideOverlay() {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  overlayWin.setIgnoreMouseEvents(true, { forward: true });
  overlayWin.setOpacity(0);
}

function setOverlayVisible(visible) {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  overlayVisible = visible;
  if (visible) showOverlay(); else hideOverlay();
  safeSend(overlayWin, 'overlay-visibility', visible);
  mobileMirror?.updateState({ overlayVisible });
  if (controlWin && !controlWin.isDestroyed()) {
    safeSend(controlWin, 'overlay-visibility', visible);
  }
}

function shutdownApp(exitCode = 0) {
  if (isAppQuitting) return;
  isAppQuitting = true;
  flushChunkBufferToOverlay();
  flushDirtyDataSync();
  try { globalShortcut.unregisterAll(); } catch (_) {}
  if (appSuspensionBlockerId !== null && powerSaveBlocker && powerSaveBlocker.isStarted(appSuspensionBlockerId)) {
    try { powerSaveBlocker.stop(appSuspensionBlockerId); } catch (_) {}
    appSuspensionBlockerId = null;
  }
  const stopMirrorPromise = mobileMirror ? mobileMirror.stop().catch(() => {}) : Promise.resolve();
  Promise.race([
    stopMirrorPromise,
    new Promise(resolve => setTimeout(resolve, 250))
  ]).finally(() => {
    if (overlayWin && !overlayWin.isDestroyed()) {
      try { overlayWin.destroy(); } catch (_) {}
    }
    if (controlWin && !controlWin.isDestroyed()) {
      try { controlWin.destroy(); } catch (_) {}
    }
    app.exit(exitCode);
  });
}

let controlCrashCount = 0;
let lastControlCrashAt = 0;

function createControl() {
  controlWin = new BrowserWindow({
    width: 430,
    height: 700,
    minWidth: 380,
    minHeight: 600,
    frame: false,
    transparent: false,
    backgroundColor: '#0d1117',
    skipTaskbar: false,
    resizable: true,
    // Created hidden and shown without activation: launching the app must not
    // pull the foreground away from a browser page (a page that is in an
    // assessment treats losing focus as "the candidate switched away").
    show: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webSecurity: false,
      backgroundThrottling: false
    }
  });

  applyContentProtection(controlWin);
  hardenWindowNavigation(controlWin);
  controlWin.setTitle('');

  // Grant only required permissions locally (microphone, screen loopback, clipboard, notifications)
  configureSessionPermissions(controlWin.webContents.session);

  controlWin.loadFile(path.join(__dirname, 'control.html'));

  controlWin.webContents.on('render-process-gone', (event, details) => {
    console.error('[ControlWin Crash Guard] Renderer process gone:', details.reason);
    if (appSuspensionBlockerId !== null && powerSaveBlocker && powerSaveBlocker.isStarted(appSuspensionBlockerId)) {
      try { powerSaveBlocker.stop(appSuspensionBlockerId); } catch (_) {}
      appSuspensionBlockerId = null;
    }
    const now = Date.now();
    if (now - lastControlCrashAt > 15000) controlCrashCount = 0;
    lastControlCrashAt = now;
    controlCrashCount++;
    if (controlCrashCount > 3) {
      console.error('[ControlWin Crash Guard] Reload loop stopped after repeated crashes.');
      return;
    }
    if (controlWin && !controlWin.isDestroyed()) {
      controlWin.loadFile(path.join(__dirname, 'control.html'));
    }
  });

  controlWin.webContents.on('console-message', (event, level, message) => {
    if (level >= 2) console.log('[Control Console Error]:', message);
  });

  controlWin.webContents.on('unresponsive', () => {
    console.warn('[ControlWin] Window unresponsive.');
  });

  let readyShowFallbackTimer = null;
  controlWin.once('ready-to-show', () => {
    if (readyShowFallbackTimer) { clearTimeout(readyShowFallbackTimer); readyShowFallbackTimer = null; }
    if (!controlWin || controlWin.isDestroyed()) return;
    applyContentProtection(controlWin);
    controlWin.show();
    applyContentProtection(controlWin);
    controlWin.focus();
  });

  // Guarantee window is always shown even if ready-to-show event is delayed
  readyShowFallbackTimer = setTimeout(() => {
    readyShowFallbackTimer = null;
    if (controlWin && !controlWin.isDestroyed() && !controlWin.isVisible()) {
      applyContentProtection(controlWin);
      controlWin.show();
      applyContentProtection(controlWin);
      controlWin.focus();
    }
  }, 1000);

  controlWin.on('show', () => syncControlVisibility(true));
  controlWin.on('restore', () => syncControlVisibility(true));
  controlWin.on('hide', () => {
    if (controlBlurRestoreTimer) { clearTimeout(controlBlurRestoreTimer); controlBlurRestoreTimer = null; }
    syncControlVisibility(false);
    restoreOverlayTopMost();
  });
  controlWin.on('minimize', () => {
    if (controlBlurRestoreTimer) { clearTimeout(controlBlurRestoreTimer); controlBlurRestoreTimer = null; }
    syncControlVisibility(false);
    restoreOverlayTopMost();
  });
  controlWin.on('focus', () => lowerOverlayIfOverlappingControl());
  controlWin.on('blur', () => {
    if (controlBlurRestoreTimer) clearTimeout(controlBlurRestoreTimer);
    controlBlurRestoreTimer = setTimeout(() => {
      controlBlurRestoreTimer = null;
      if (overlayVisible && (!controlWin || controlWin.isDestroyed() || !controlWin.isFocused())) {
        restoreOverlayTopMost();
      }
    }, 80);
  });

  controlWin.on('closed', () => {
    if (controlBlurRestoreTimer) { clearTimeout(controlBlurRestoreTimer); controlBlurRestoreTimer = null; }
    console.log('[MAIN] controlWin was closed by user or system');
    if (readyShowFallbackTimer) { clearTimeout(readyShowFallbackTimer); readyShowFallbackTimer = null; }
    controlWin = null;
    if (!isAppQuitting) {
      shutdownApp(0);
    }
  });
}

app.setName('AMD Audio Service');

// Only one instance may run: a second copy would fight over the global
// hotkeys (Alt+A / Alt+H / ...) and leave two overlapping control windows,
// which reads as "the app is not responding".
const isPrimaryInstance = app.requestSingleInstanceLock();
if (!isPrimaryInstance) {
  app.exit(0);
} else {
  app.on('second-instance', () => {
    if (!app.isReady()) return;
    if (controlWin && !controlWin.isDestroyed()) {
      showControlWindowSafe(true);
    } else {
      createControl();
    }
  });

  app.whenReady().then(() => {
    configureSessionPermissions(session.defaultSession);

    createOverlay();
    createControl();
    registerShortcuts();

    mobileMirror = createMobileMirror({
      onClientsChanged: (count) => safeSend(controlWin, 'mobile-mirror-clients', count),
      onAction: (msg) => {
        if (!msg || !msg.action) return;
        if (msg.action === 'ask') {
          const q = typeof msg.question === 'string' ? msg.question.trim() : '';
          if (q) safeSend(controlWin, 'ask-followup', q);
        } else if (msg.action === 'trigger-answer') {
          safeSend(controlWin, 'force-trigger-answer');
          safeSend(overlayWin, 'user-triggered-answer');
        } else if (msg.action === 'send-pending') {
          safeSend(controlWin, 'send-pending-question');
          safeSend(overlayWin, 'user-triggered-answer');
        } else if (msg.action === 'discard-pending') {
          safeSend(controlWin, 'discard-pending-question');
        } else if (msg.action === 'capture-screen' || msg.action === 'capture-screen-stage') {
          stageDesktopScreenCapture().catch((err) => {
            console.error('Failed to capture screen for mobile staging:', err);
            safeSend(controlWin, 'status', '❌ Screen capture failed: ' + err.message);
          });
        } else if (msg.action === 'clear-staged-shots') {
          clearStagedScreenshotsEverywhere();
        } else if (msg.action === 'ask-staged') {
          submitStagedCapture(
            typeof msg.question === 'string' ? msg.question : '',
            Boolean(msg.includeSpeech)
          );
        } else if (msg.action === 'toggle-followup') {
          safeSend(controlWin, 'toggle-followup-remote');
        } else if (msg.action === 'toggle-autosend') {
          safeSend(controlWin, 'toggle-autosend-remote');
        } else if (msg.action === 'toggle-overlay') {
          setOverlayVisible(!overlayVisible);
        } else if (msg.action === 'clear') {
          flushChunkBufferToOverlay();
          safeSend(overlayWin, 'answer-clear');
          safeSend(controlWin, 'abort-generation');
          safeSend(controlWin, 'discard-pending-question');
          mobileMirror?.onAnswerClear();
          desktopStagedFallback = [];
          safeSend(overlayWin, 'staged-screenshots-sync', []);
          safeSend(controlWin, 'staged-screenshots-count', 0);
        } else if (msg.action === 'scroll') {
          safeSend(overlayWin, 'mobile-scroll-sync', {
            ratio: Number(msg.ratio) || 0,
            pairIndex: Number.isInteger(msg.pairIndex) ? msg.pairIndex : -1,
            pairRatio: Number(msg.pairRatio) || 0
          });
        }
      }
    });
    mobileMirror.updateState({ autoSend: lastAutoSendState, overlayVisible });
    mobileMirror.start().catch((err) => {
      console.warn('[MobileMirror] Startup failed:', err.message);
    });

    if (powerMonitor) {
      let powerSuspended = false;
      let lastPowerResumeAt = 0;
      const notifyPowerResume = (label) => {
        const now = Date.now();
        if (!powerSuspended && now - lastPowerResumeAt < 3000) return;
        powerSuspended = false;
        lastPowerResumeAt = now;
        console.log(label);
        applyContentProtection(overlayWin);
        applyContentProtection(controlWin);
        safeSend(controlWin, 'system-power-resume');
        safeSend(overlayWin, 'system-power-resume');
      };
      powerMonitor.on('suspend', () => {
        if (powerSuspended) return;
        powerSuspended = true;
        console.log('[PowerMonitor] System is suspending (entering sleep/standby)...');
        safeSend(controlWin, 'system-power-suspend');
        safeSend(overlayWin, 'system-power-suspend');
      });
      powerMonitor.on('resume', () => notifyPowerResume('[PowerMonitor] System resumed from sleep/standby'));
      powerMonitor.on('unlock-screen', () => notifyPowerResume('[PowerMonitor] System screen unlocked'));
    }
  });
}

function toggleOverlayVisibility() {
  if (!overlayWin) return;
  setOverlayVisible(!overlayVisible);
}

function toggleControlPanel() {
  if (controlWin && !controlWin.isDestroyed()) {
    if (controlWin.isVisible() && !controlWin.isMinimized()) {
      // Hide Control Panel & REVERT focus to Overlay Window
      hideControlWindow();
      if (overlayWin && !overlayWin.isDestroyed()) {
        setOverlayVisible(true);
      }
    } else {
      // Bring Control Panel to front cleanly above overlay if overlapping
      showControlWindowSafe(!antiTabSwitchShield);
    }
  } else {
    createControl();
  }
}

function safeRegisterShortcut(shortcut, callback) {
  try {
    const success = globalShortcut.register(shortcut, callback);
    console.log(`[Shortcut] Register ${shortcut}: ${success ? 'SUCCESS' : 'FAILED / CONFLICT'}`);
    return success;
  } catch (err) {
    console.warn(`[Shortcut] Failed to register ${shortcut}:`, err.message);
    return false;
  }
}


ipcMain.on('toggle-overlay-visibility', () => toggleOverlayVisibility());
ipcMain.on('show-control-panel', () => toggleControlPanel());
ipcMain.on('force-trigger-answer', () => {
  handleTriggerAnswer();
});
ipcMain.on('switch-overlay-model', (_, data) => safeSend(controlWin, 'switch-overlay-model', data));
ipcMain.on('sync-active-model', (_, data) => {
  safeSend(overlayWin, 'sync-active-model', data);
  mobileMirror?.updateState({ model: data || {} });
});

// Pending-question confirm flow (Auto-send OFF)
let lastAutoSendState = true;
ipcMain.on('auto-send-state', (_, enabled) => {
  lastAutoSendState = enabled !== false;
  safeSend(overlayWin, 'auto-send-state', lastAutoSendState);
  mobileMirror?.updateState({ autoSend: lastAutoSendState });
});
ipcMain.on('pending-question', (_, data) => {
  safeSend(overlayWin, 'pending-question', data);
  mobileMirror?.onPendingQuestion(data);
});
ipcMain.on('pending-question-rejected', (_, data) => {
  safeSend(overlayWin, 'pending-question-rejected', data);
  mobileMirror?.onPendingRejected(data);
});
ipcMain.on('pending-question-cleared', () => {
  safeSend(overlayWin, 'pending-question-cleared');
  mobileMirror?.onPendingCleared();
});
ipcMain.on('send-pending-question', () => {
  safeSend(controlWin, 'send-pending-question');
  safeSend(overlayWin, 'user-triggered-answer');
});
ipcMain.on('discard-pending-question', () => safeSend(controlWin, 'discard-pending-question'));

// Focus borrowing for the overlay's follow-up box. The overlay is normally
// non-activating; the renderer asks for keyboard focus only when the user
// starts typing, and gives it back as soon as the text is sent or focus moves
// away.
ipcMain.on('overlay-request-focus', () => {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  if (antiTabSwitchShield) {
    safeSend(overlayWin, 'anti-tab-shield-alert', {
      message: '🛡️ Anti-Tab Switch Shield is ON: Focus borrowing blocked to protect test tab. Press Alt+T to turn Shield OFF to type.'
    });
    return;
  }
  setOverlayFocusable(true);
  overlayWin.focus();
});
ipcMain.on('overlay-release-focus', () => {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  setOverlayFocusable(false);
});


function registerShortcuts() {
  globalShortcut.unregisterAll();

  // 1. Hide / Show Overlay (Supports Ctrl+Shift+H, Alt+H, and Ctrl+Shift+O)
  ['CommandOrControl+Shift+H', 'Alt+H', 'CommandOrControl+Shift+O'].forEach(key => {
    safeRegisterShortcut(key, toggleOverlayVisibility);
  });

  // 2. Open / Show Control Panel (Supports Ctrl+Shift+C and Ctrl+Shift+M)
  ['CommandOrControl+Shift+C', 'CommandOrControl+Shift+M'].forEach(key => {
    safeRegisterShortcut(key, toggleControlPanel);
  });

  // Focus Overlay Input (Alt+C)
  safeRegisterShortcut('Alt+C', () => {
    if (overlayWin && !overlayWin.isDestroyed()) {
      setOverlayVisible(true);
      if (antiTabSwitchShield) {
        safeSend(overlayWin, 'anti-tab-shield-alert', {
          message: '🛡️ Anti-Tab Switch Shield is ON: Focus borrowing blocked. Press Alt+T to turn Shield OFF to type.'
        });
        return;
      }
      setOverlayFocusable(true);
      overlayWin.focus();
      safeSend(overlayWin, 'focus-followup-input');
    }
  });

  // Toggle Anti-Tab Switch Shield (Alt+T)
  safeRegisterShortcut('Alt+T', () => {
    toggleAntiTabShield();
  });

  // Capture Multi-Part Screenshot (Alt+P)
  safeRegisterShortcut('Alt+P', () => {
    stageDesktopScreenCapture().catch((err) => {
      console.error('Failed to stage multi-part screen via Alt+P:', err);
      safeSend(controlWin, 'status', '❌ Screen capture failed: ' + err.message);
    });
  });

  // 3. Clear Overlay & Abort Answer (Ctrl+Shift+X and Alt+X)
  ['CommandOrControl+Shift+X', 'Alt+X'].forEach(key => {
    safeRegisterShortcut(key, () => {
      clearStagedScreenshotsEverywhere();
      safeSend(overlayWin, 'answer-clear');
      safeSend(controlWin, 'abort-generation');
      safeSend(controlWin, 'discard-pending-question');
    });
  });

  // 4. Force Trigger Answer (Ctrl+Shift+A and Alt+A)
  ['CommandOrControl+Shift+A', 'Alt+A'].forEach(key => {
    safeRegisterShortcut(key, () => {
      handleTriggerAnswer();
    });
  });

  // 5. Capture & Stage Screen / Screenshot (Ctrl+Shift+S and Alt+S)
  ['CommandOrControl+Shift+S', 'Alt+S'].forEach(key => {
    safeRegisterShortcut(key, () => {
      stageDesktopScreenCapture().catch((err) => {
        console.error('Failed to stage screen via Alt+S:', err);
        safeSend(controlWin, 'status', '❌ Screen capture failed: ' + err.message);
      });
    });
  });

  // 6. Opacity & Position Controls
  safeRegisterShortcut('CommandOrControl+Shift+Up', () => {
    if (!overlayWin) return;
    currentOpacity = Math.min(1.0, currentOpacity + 0.08);
    if (overlayVisible) overlayWin.setOpacity(currentOpacity);
    saveSettings({ ...loadSettings(), opacity: currentOpacity });
    if (controlWin) safeSend(controlWin, 'opacity-changed', Math.round(currentOpacity * 100));
  });

  safeRegisterShortcut('CommandOrControl+Shift+Down', () => {
    if (!overlayWin) return;
    currentOpacity = Math.max(0.1, currentOpacity - 0.08);
    if (overlayVisible) overlayWin.setOpacity(currentOpacity);
    saveSettings({ ...loadSettings(), opacity: currentOpacity });
    if (controlWin) safeSend(controlWin, 'opacity-changed', Math.round(currentOpacity * 100));
  });

  safeRegisterShortcut('CommandOrControl+Shift+Left', () => {
    if (!overlayWin || overlayWin.isDestroyed()) return;
    const bounds = overlayWin.getBounds();
    const wa = screen.getDisplayMatching(bounds).workArea;
    overlayWin.setPosition(Math.max(wa.x, bounds.x - 20), bounds.y);
  });

  safeRegisterShortcut('CommandOrControl+Shift+Right', () => {
    if (!overlayWin || overlayWin.isDestroyed()) return;
    const bounds = overlayWin.getBounds();
    const wa = screen.getDisplayMatching(bounds).workArea;
    overlayWin.setPosition(Math.min(wa.x + wa.width - Math.min(bounds.width, 120), bounds.x + 20), bounds.y);
  });
}


ipcMain.on('enter-stealth-mode', () => {
  // Hide all windows from Task Manager "Apps" tab
  // The overlay already has skipTaskbar: true
  // Control window already gets skipTaskbar: true when interview starts
  
  // Rename the window titles to generic system names
  if (overlayWin) {
    overlayWin.setTitle('');
    overlayWin.setSkipTaskbar(true);
  }
  if (controlWin) {
    controlWin.setTitle('');
    controlWin.setSkipTaskbar(true);
  }
});

ipcMain.on('exit-stealth-mode', () => {
  if (controlWin) {
    controlWin.setTitle('InterviewAI Pro');
    controlWin.setSkipTaskbar(false);
  }
  if (overlayWin) {
    overlayWin.setTitle('');
    overlayWin.setSkipTaskbar(true);
  }
});

app.on('will-quit', () => {
  flushDirtyDataSync();
  globalShortcut.unregisterAll();
  if (appSuspensionBlockerId !== null && powerSaveBlocker && powerSaveBlocker.isStarted(appSuspensionBlockerId)) {
    try { powerSaveBlocker.stop(appSuspensionBlockerId); } catch (_) {}
    appSuspensionBlockerId = null;
  }
  mobileMirror?.stop().catch(() => {});
});
app.on('window-all-closed', () => app.quit());

let pendingOverlayChunkBuf = '';
let pendingOverlayChunkTimer = null;

function flushChunkBufferToOverlay() {
  if (pendingOverlayChunkTimer) {
    clearTimeout(pendingOverlayChunkTimer);
    pendingOverlayChunkTimer = null;
  }
  if (pendingOverlayChunkBuf) {
    const out = pendingOverlayChunkBuf;
    pendingOverlayChunkBuf = '';
    safeSend(overlayWin, 'answer-chunk', out);
  }
}

ipcMain.on('question-asked', (_, q) => {
  flushChunkBufferToOverlay();
  safeSend(overlayWin, 'show-question', q);
  mobileMirror?.onQuestionAsked(q);
});
ipcMain.on('candidate-spoke', (_, text) => safeSend(overlayWin, 'candidate-spoke', text));
ipcMain.on('candidate-interim', (_, text) => safeSend(overlayWin, 'candidate-interim', text));
ipcMain.on('interviewer-interim', (_, text) => {
  safeSend(overlayWin, 'interviewer-interim', text);
  mobileMirror?.onInterviewerInterim(text);
});
ipcMain.on('answer-chunk', (_, chunk) => {
  const s = typeof chunk === 'string' ? chunk : String(chunk || '');
  if (s) {
    pendingOverlayChunkBuf += s;
    if (!pendingOverlayChunkTimer) {
      pendingOverlayChunkTimer = setTimeout(flushChunkBufferToOverlay, 16);
    }
    mobileMirror?.onAnswerChunk(s);
  }
});
ipcMain.on('answer-done', () => {
  flushChunkBufferToOverlay();
  safeSend(overlayWin, 'answer-done');
  mobileMirror?.onAnswerDone();
});
ipcMain.on('answer-clear', () => {
  flushChunkBufferToOverlay();
  desktopStagedFallback = [];
  safeSend(overlayWin, 'answer-clear');
  safeSend(overlayWin, 'staged-screenshots-sync', []);
  safeSend(controlWin, 'staged-screenshots-count', 0);
  safeSend(controlWin, 'abort-generation');
  mobileMirror?.onAnswerClear();
});
ipcMain.on('abort-generation', () => safeSend(controlWin, 'abort-generation'));

ipcMain.on('set-opacity', (_, val) => {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  const clamped = Math.max(0.1, Math.min(1.0, Number.isFinite(Number(val)) ? Number(val) : 0.92));
  currentOpacity = clamped;
  if (overlayVisible) overlayWin.setOpacity(clamped);
  saveSettings({ ...loadSettings(), opacity: clamped });
  safeSend(overlayWin, 'opacity-updated', clamped);
  safeSend(controlWin, 'opacity-updated', clamped);
});

ipcMain.on('toggle-overlay', () => {
  if (!overlayWin) return;
  setOverlayVisible(!overlayVisible);
});

ipcMain.on('set-control-taskbar', (_, skip) => {
  if (controlWin && !controlWin.isDestroyed()) {
    setControlSkipTaskbar(skip);
    if (skip) hideControlWindow();
  }
});

ipcMain.on('hide-control-window', () => {
  hideControlWindow();
});
let preCollapseBounds = null;
ipcMain.on('toggle-collapse-overlay', () => {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  if (!preCollapseBounds) {
    preCollapseBounds = overlayWin.getBounds();
    isOverlayCollapsed = true;
    overlayWin.setBounds({ x: preCollapseBounds.x, y: preCollapseBounds.y, width: preCollapseBounds.width, height: 45 });
    safeSend(overlayWin, 'overlay-collapsed', true);
  } else {
    const [curX, curY] = overlayWin.getPosition();
    const restore = { ...preCollapseBounds, x: curX, y: curY };
    preCollapseBounds = null;
    isOverlayCollapsed = false;
    overlayWin.setBounds(restore);
    safeSend(overlayWin, 'overlay-collapsed', false);
  }
});

ipcMain.on('set-ignore-mouse', (event, ignore) => {
  // Disabled to prevent window freezing
});
ipcMain.on('show-overlay', () => {
  hideControlWindow();
  if (overlayWin && !overlayWin.isDestroyed()) {
    overlayWin.setSkipTaskbar(true);
    restoreOverlayTopMost();
    setOverlayVisible(true);
  }
});

ipcMain.on('hide-overlay', () => {
  if (overlayWin) {
    setOverlayVisible(false);
  }
});

ipcMain.on('show-control-window', () => {
  showControlWindowSafe(!antiTabSwitchShield);
});

ipcMain.on('move-overlay-to-display', (_, displayIndex) => {
  const displays = screen.getAllDisplays();
  if (displayIndex < displays.length) {
    const d = displays[displayIndex];
    overlayWin?.setPosition(d.bounds.x + d.bounds.width - 460, d.bounds.y + 20);
    applyContentProtection(overlayWin);
  }
});

ipcMain.on('end-session-from-overlay', () => {
  if (overlayWin && !overlayWin.isDestroyed()) {
    setOverlayVisible(false);
  }
  if (controlWin && !controlWin.isDestroyed()) {
    showControlWindowSafe(false);
    safeSend(controlWin, 'end-session-remote');
  }
});

// Mic Toggle from Overlay
ipcMain.on('toggle-mic-from-overlay', () => safeSend(controlWin, 'toggle-mic-remote'));
ipcMain.on('mic-state-changed', (_, isListening) => {
  safeSend(overlayWin, 'mic-state-changed', isListening);
  mobileMirror?.updateState({ micListening: !!isListening });
  try {
    if (powerSaveBlocker) {
      if (isListening) {
        if (appSuspensionBlockerId === null || !powerSaveBlocker.isStarted(appSuspensionBlockerId)) {
          appSuspensionBlockerId = powerSaveBlocker.start('prevent-app-suspension');
          console.log('[Power] prevent-app-suspension active while listening (Blocker ID:', appSuspensionBlockerId, ')');
        }
      } else {
        if (appSuspensionBlockerId !== null && powerSaveBlocker.isStarted(appSuspensionBlockerId)) {
          powerSaveBlocker.stop(appSuspensionBlockerId);
          console.log('[Power] prevent-app-suspension released');
          appSuspensionBlockerId = null;
        }
      }
    }
  } catch (err) {
    console.warn('[Power] powerSaveBlocker error:', err.message);
  }
});

// Long Question Toggle
ipcMain.on('toggle-long-q-from-overlay', () => safeSend(controlWin, 'toggle-long-q-remote'));
ipcMain.on('long-q-state-changed', (_, state) => safeSend(overlayWin, 'long-q-state-changed', state));

// Follow-up Toggle from Overlay
ipcMain.on('toggle-followup-from-overlay', () => safeSend(controlWin, 'toggle-followup-remote'));
ipcMain.on('followup-state-changed', (_, state) => {
  safeSend(overlayWin, 'followup-state-changed', state);
  mobileMirror?.updateState({ followUp: !!state });
});

// Auto-send Toggle from Overlay
ipcMain.on('toggle-autosend-from-overlay', () => safeSend(controlWin, 'toggle-autosend-remote'));

// Desktop Screenshot Capture
ipcMain.handle('get-desktop-audio-source', async () => {
  try {
    const { desktopCapturer } = require('electron');
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } });
    return sources.length > 0 ? sources[0].id : null;
  } catch (err) {
    console.error('Failed to get desktop audio source:', err);
    return null;
  }
});

ipcMain.on('ask-followup', (_, q) => {
    safeSend(controlWin, 'ask-followup', q);
  });
  
const MAX_RETAINED_SCREENSHOTS = 120;
let inFlightScreenCapture = null;

async function pruneOldScreenshots(screenshotsDir) {
  try {
    const entries = await fs.promises.readdir(screenshotsDir);
    if (entries.length <= MAX_RETAINED_SCREENSHOTS) return;
    const jpgs = entries.filter(f => /^screenshot_.*\.(?:jpe?g|png|webp)$/i.test(f)).sort();
    const removeCount = jpgs.length - MAX_RETAINED_SCREENSHOTS;
    for (let i = 0; i < removeCount; i++) {
      await fs.promises.unlink(path.join(screenshotsDir, jpgs[i])).catch(() => {});
    }
  } catch (_) {}
}

async function captureDesktopScreen() {
  if (inFlightScreenCapture) return inFlightScreenCapture;
  inFlightScreenCapture = (async () => {
    const { desktopCapturer } = require('electron');
    // Fast 1024x576 HD capture: sharp code/text with ~45% fewer vision tokens and faster encoding
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1024, height: 576 } });
    if (!sources || sources.length === 0) return null;
    const thumb = sources[0].thumbnail;
    if (!thumb || thumb.isEmpty()) {
      throw new Error('Captured screen frame is empty (screen may be locked or protected).');
    }
    const jpegBuffer = thumb.toJPEG(70);
    if (!jpegBuffer || jpegBuffer.length === 0) {
      throw new Error('Failed to encode captured screen frame.');
    }
    const base64 = 'data:image/jpeg;base64,' + jpegBuffer.toString('base64');

    const screenshotsDir = path.join(userDataPath, 'screenshots');
    const filename = `screenshot_${new Date().toISOString().replace(/[:.]/g, '-')}.jpg`;
    const filePath = path.join(screenshotsDir, filename);
    await fs.promises.mkdir(screenshotsDir, { recursive: true });
    await fs.promises.writeFile(filePath, jpegBuffer);
    pruneOldScreenshots(screenshotsDir).catch(() => {});
    console.log('[Screen Capture] Ready:', filename, 'Size:', Math.round(base64.length / 1024), 'KB');
    return { base64, filePath, filename };
  })().finally(() => {
    inFlightScreenCapture = null;
  });
  return inFlightScreenCapture;
}

let desktopStagedFallback = [];

function clearStagedScreenshotsEverywhere() {
  desktopStagedFallback = [];
  mobileMirror?.onClearStagedScreenshots();
  safeSend(overlayWin, 'staged-screenshots-sync', []);
  safeSend(controlWin, 'staged-screenshots-count', 0);
}

async function stageDesktopScreenCapture() {
  const shot = await captureDesktopScreen();
  if (!shot) return null;
  let stagedPayload;
  if (mobileMirror) {
    const list = mobileMirror.onStagedScreenshot(shot);
    stagedPayload = list.map((s, idx) => ({
      id: s.id || (idx + 1),
      filename: s.filename,
      filePath: s.filePath,
      dataUri: s.dataUri || s.base64
    }));
  } else {
    desktopStagedFallback.push({
      id: Date.now(),
      filename: shot.filename,
      filePath: shot.filePath,
      dataUri: shot.base64
    });
    if (desktopStagedFallback.length > 6) {
      desktopStagedFallback.splice(0, desktopStagedFallback.length - 6);
    }
    stagedPayload = desktopStagedFallback;
  }
  safeSend(overlayWin, 'staged-screenshots-sync', stagedPayload);
  safeSend(controlWin, 'staged-screenshots-count', stagedPayload.length);
  safeSend(overlayWin, 'screenshot-saved', { filePath: shot.filePath, filename: shot.filename });
  safeSend(controlWin, 'status', `📸 Screen staged (${stagedPayload.length} part${stagedPayload.length > 1 ? 's' : ''}) — write note, append speech, or click Answer`);
  return stagedPayload;
}

function submitStagedCapture(question = '', includeSpeech = true) {
  let shots = [];
  if (mobileMirror) {
    shots = mobileMirror.consumeStagedScreenshots();
  } else {
    shots = desktopStagedFallback.map(s => ({
      base64: s.dataUri,
      filePath: s.filePath,
      filename: s.filename
    }));
    desktopStagedFallback = [];
  }
  safeSend(overlayWin, 'staged-screenshots-sync', []);
  safeSend(controlWin, 'staged-screenshots-count', 0);
  if (!shots.length && !String(question || '').trim()) return;
  safeSend(controlWin, 'process-staged-screenshot', {
    parts: shots,
    question: typeof question === 'string' ? question : '',
    includeSpeech: includeSpeech !== false
  });
  safeSend(overlayWin, 'user-triggered-answer');
}

function handleTriggerAnswer() {
  const stagedCount = mobileMirror ? mobileMirror.getStagedCount() : desktopStagedFallback.length;
  if (stagedCount > 0) {
    if (overlayWin && !overlayWin.isDestroyed()) {
      safeSend(overlayWin, 'trigger-staged-submit');
    } else {
      submitStagedCapture('', true);
    }
    safeSend(overlayWin, 'user-triggered-answer');
    return;
  }
  safeSend(controlWin, 'force-trigger-answer');
  safeSend(overlayWin, 'user-triggered-answer');
}

ipcMain.on('capture-screen', async () => {
  try {
    await stageDesktopScreenCapture();
  } catch (err) {
    console.error('Failed to capture screen:', err);
    safeSend(controlWin, 'status', '❌ Screen capture failed: ' + err.message);
  }
});

ipcMain.on('submit-staged-screenshots', (_, payload = {}) => {
  submitStagedCapture(
    typeof payload?.question === 'string' ? payload.question : '',
    payload?.includeSpeech !== false
  );
});

ipcMain.on('discard-staged-screenshots', () => {
  clearStagedScreenshotsEverywhere();
});

ipcMain.on('process-multi-screenshot', (_, parts) => {
  safeSend(controlWin, 'process-multi-screenshot', parts);
});

ipcMain.on('open-screenshots-folder', () => {
  const screenshotsDir = path.join(userDataPath, 'screenshots');
  fs.promises.mkdir(screenshotsDir, { recursive: true })
    .then(() => shell.openPath(screenshotsDir))
    .catch(() => {});
});

ipcMain.on('open-screenshot-file', (_, targetPath) => {
  if (typeof targetPath !== 'string' || !targetPath) return;
  const screenshotsDir = path.resolve(path.join(userDataPath, 'screenshots'));
  const resolved = path.resolve(targetPath);
  const ext = path.extname(resolved).toLowerCase();
  if (!['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) return;
  if (!resolved.startsWith(screenshotsDir + path.sep)) return;
  shell.openPath(resolved);
});

ipcMain.on('save-session', (_, sessionData) => {
  if (!sessionData || typeof sessionData !== 'object') return;
  const sessions = loadSessions();
  const safeQa = Array.isArray(sessionData.qa)
    ? sessionData.qa.slice(-300).map(item => {
        if (!item || typeof item !== 'object') return item;
        if (item.role === 'candidate') {
          return { ...item, text: String(item.text || '').slice(0, 8000) };
        }
        return {
          ...item,
          question: String(item.question || '').slice(0, 12000),
          answer: String(item.answer || '').slice(0, 30000)
        };
      })
    : [];
  const existingIdx = sessionData.id ? sessions.findIndex(s => s.id === sessionData.id) : -1;
  const existing = existingIdx >= 0 ? sessions[existingIdx] : null;
  const cleanDate = sessionData.date || (existing && existing.date) || new Date().toISOString();
  const cleanCompany = String(sessionData.company ?? (existing && existing.company) ?? '').trim().slice(0, 120);
  const cleanName = String(sessionData.name || '').trim().slice(0, 180) || buildSessionName(cleanCompany, cleanDate);
  const normalized = {
    ...sessionData,
    date: cleanDate,
    company: cleanCompany,
    name: cleanName,
    qa: safeQa
  };
  if (existingIdx >= 0) {
    sessions[existingIdx] = { ...existing, ...normalized };
  } else {
    sessions.unshift({ ...normalized, id: normalized.id || Date.now() });
    if (sessions.length > MAX_SAVED_SESSIONS) sessions.length = MAX_SAVED_SESSIONS;
  }
  saveSessions(sessions);
});

ipcMain.handle('get-sessions', () => loadSessions());
ipcMain.handle('get-session-summaries', () => {
  return loadSessions().map((s, index) => ({
    index,
    id: s?.id,
    name: s?.name || '',
    date: s?.date || '',
    role: s?.role || 'General',
    company: s?.company || '',
    qaCount: Array.isArray(s?.qa) ? s.qa.length : 0
  }));
});
ipcMain.handle('get-session-by-index', (_, index) => {
  const list = loadSessions();
  const idx = Number(index);
  return Number.isInteger(idx) && idx >= 0 && idx < list.length ? list[idx] : null;
});
ipcMain.handle('get-settings', () => loadSettings());
ipcMain.handle('save-settings', (_, s) => { saveSettings(s); return true; });
ipcMain.handle('save-settings-patch', (_, patch) => {
  if (!patch || typeof patch !== 'object') return false;
  saveSettings({ ...loadSettings(), ...patch });
  return true;
});
ipcMain.handle('get-env-config', () => {
  const settings = loadSettings();
  return {
    cerebrasApiKeyAvailable: Boolean(process.env.CEREBRAS_API_KEY),
    cerebrasApiKey: process.env.CEREBRAS_API_KEY || '',
    cerebrasApiBase: process.env.CEREBRAS_API_BASE || 'https://api.cerebras.ai/v1',
    savedApiKeys: settings.apiKeys || {}
  };
});
ipcMain.handle('save-api-key', (_, payload) => {
  if (!payload || typeof payload.provider !== 'string' || !payload.provider) return false;
  const settings = loadSettings();
  if (!settings.apiKeys) settings.apiKeys = {};
  settings.apiKeys[payload.provider] = typeof payload.key === 'string' ? payload.key : '';
  saveSettings(settings);
  return true;
});
ipcMain.handle('parse-pdf-path', async (_, filePath) => {
  try {
    if (typeof filePath !== 'string' || !filePath) return '';
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size > MAX_REF_FILE_BYTES) return '';
    const buffer = await fs.promises.readFile(filePath);
    return await extractPdfText(buffer);
  } catch (err) {
    console.error('parse-pdf-path error:', err);
    return '';
  }
});

ipcMain.handle('parse-pdf-base64', async (_, base64Str) => {
  try {
    if (typeof base64Str !== 'string' || base64Str.length > MAX_REF_FILE_BYTES * 1.4) return '';
    const buffer = Buffer.from(base64Str, 'base64');
    return await extractPdfText(buffer);
  } catch (err) {
    console.error('parse-pdf-base64 error:', err);
    return '';
  }
});

ipcMain.handle('parse-docx-path', async (_, filePath) => {
  try {
    if (typeof filePath !== 'string' || !filePath) return '';
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size > MAX_REF_FILE_BYTES) return '';
    const buffer = await fs.promises.readFile(filePath);
    return await extractDocxBuffer(buffer);
  } catch (err) {
    console.error('parse-docx-path error:', err);
    return '';
  }
});

ipcMain.handle('parse-docx-base64', async (_, base64Str) => {
  try {
    if (typeof base64Str !== 'string' || base64Str.length > MAX_REF_FILE_BYTES * 1.4) return '';
    const buffer = Buffer.from(base64Str, 'base64');
    return await extractDocxBuffer(buffer);
  } catch (err) {
    console.error('parse-docx-base64 error:', err);
    return '';
  }
});

ipcMain.handle('extract-reference-files', async (_, filePaths) => {
  const safePaths = Array.isArray(filePaths) ? filePaths.filter(p => typeof p === 'string' && p).slice(0, 20) : [];
  const results = [];
  for (const filePath of safePaths) {
    try {
      results.push(await extractReferenceFile(filePath));
    } catch (err) {
      results.push({
        name: path.basename(filePath),
        path: filePath,
        size: 0,
        type: path.extname(filePath).replace('.', '') || 'file',
        text: '',
        warning: err.message || 'Extraction failed.'
      });
    }
  }
  return results;
});
ipcMain.handle('get-displays', () =>
  screen.getAllDisplays().map((d, i) => ({
    index: i,
    label: `Display ${i + 1} (${d.bounds.width}×${d.bounds.height})`
  }))
);

ipcMain.handle('export-session-pdf', async (_, session) => {
  const defaultBase = buildSessionExportFilename(session);
  const parentWin = controlWin && !controlWin.isDestroyed() ? controlWin : undefined;
  const { canceled, filePath } = await dialog.showSaveDialog(parentWin, {
    title: 'Export Interview Session as PDF',
    defaultPath: `${defaultBase}.pdf`,
    filters: [
      { name: 'PDF Document', extensions: ['pdf'] },
      { name: 'Text File', extensions: ['txt'] }
    ]
  });
  if (canceled || !filePath) return { saved: false, canceled: true };

  if (path.extname(filePath).toLowerCase() === '.txt') {
    await fs.promises.writeFile(filePath, buildSessionReportText(session), 'utf8');
    shell.openPath(filePath);
    return { saved: true, filePath, format: 'txt' };
  }

  let pdfWin = null;
  let exportTimer = null;
  const tmpHtmlPath = path.join(os.tmpdir(), `interviewai-session-${process.pid}-${Date.now()}-${++tmpFileSeq}.html`);
  try {
    const htmlContent = await buildSessionReportHtmlAsync(session);
    await fs.promises.writeFile(tmpHtmlPath, htmlContent, 'utf8');
    pdfWin = new BrowserWindow({
      show: false,
      skipTaskbar: true,
      width: 794,
      height: 1123,
      webPreferences: {
        sandbox: true,
        contextIsolation: true
      }
    });
    hardenWindowNavigation(pdfWin);

    let crashReject = null;
    const crashPromise = new Promise((_, reject) => { crashReject = reject; });
    pdfWin.webContents.once('render-process-gone', (_, details) => {
      crashReject(new Error(`PDF renderer exited (${details?.reason || 'unknown'})`));
    });
    pdfWin.webContents.once('did-fail-load', (_, code, desc) => {
      crashReject(new Error(`PDF document failed to load (${code}: ${desc})`));
    });

    const exportPromise = (async () => {
      await pdfWin.loadFile(tmpHtmlPath);
      await pdfWin.webContents.executeJavaScript(
        'document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true'
      ).catch(() => true);
      return await pdfWin.webContents.printToPDF({
        printBackground: true,
        pageSize: 'A4'
      });
    })();

    const timeoutPromise = new Promise((_, reject) => {
      exportTimer = setTimeout(() => reject(new Error('PDF rendering timed out after 30s')), 30000);
    });

    const pdfBuffer = await Promise.race([exportPromise, crashPromise, timeoutPromise]);
    clearTimeout(exportTimer);
    exportTimer = null;

    await fs.promises.writeFile(filePath, pdfBuffer);
    shell.openPath(filePath);
    return { saved: true, filePath, format: 'pdf' };
  } catch (err) {
    console.error('[PDF Export Error]:', err);
    return { saved: false, error: err.message || 'Failed to generate PDF.' };
  } finally {
    if (exportTimer) clearTimeout(exportTimer);
    if (pdfWin && !pdfWin.isDestroyed()) {
      try { pdfWin.destroy(); } catch (_) {}
    }
    try { await fs.promises.unlink(tmpHtmlPath); } catch (_) {}
  }
});

ipcMain.on('minimize-control', () => {
  if (controlWin && !controlWin.isDestroyed()) {
    controlWin.minimize();
  }
});
ipcMain.on('close-app', () => {
  console.log('[MAIN] close-app IPC was invoked');
  shutdownApp(0);
});
ipcMain.on('reasoning-status', (_, data) => {
  safeSend(overlayWin, 'reasoning-status', data);
  mobileMirror?.onReasoningStatus(data);
});
ipcMain.on('overlay-theme', (_, theme) => {
  const validTheme = (theme === 'light' || theme === 'midnight') ? theme : 'dark';
  saveSettings({ ...loadSettings(), theme: validTheme });
  safeSend(overlayWin, 'set-theme', validTheme);
});
ipcMain.on('overlay-fontsize', (_, size) => {
  const parsed = parseInt(size, 10);
  if (Number.isFinite(parsed) && parsed >= 10 && parsed <= 28) {
    saveSettings({ ...loadSettings(), fontSize: parsed });
    safeSend(overlayWin, 'set-fontsize', parsed);
  }
});

ipcMain.handle('get-mobile-mirror-info', async (_, preferredIp) => {
  if (!mobileMirror) return { running: false };
  return await mobileMirror.getInfo(preferredIp || null);
});
ipcMain.handle('regenerate-mobile-mirror-token', async (_, preferredIp) => {
  if (!mobileMirror) return { running: false };
  return await mobileMirror.regenerateToken(preferredIp || null);
});
ipcMain.handle('toggle-mobile-mirror', async (_, enable) => {
  if (!mobileMirror) return { running: false };
  if (enable) {
    return await mobileMirror.start();
  }
  await mobileMirror.stop();
  return await mobileMirror.getInfo();
});
