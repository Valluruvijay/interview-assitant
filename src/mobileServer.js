const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const QRCode = require('qrcode');

const DEFAULT_PORT = 47832;
const MAX_PAIRS = 40;
const MAX_SHOT_PAIRS = 8;
const MAX_CLIENTS = 10;
const MAX_WS_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_DATA_URI_CHARS = 5 * 1024 * 1024;
const RASTER_DATA_URI_RE = /^data:image\/(?:png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/i;
const MAX_STAGED_SHOTS = 6;
const MAX_PAIR_ANSWER_CHARS = 48000;
const CHUNK_BATCH_MS = 16;
const ALLOWED_ACTIONS = new Set([
  'ask', 'ask-staged', 'trigger-answer', 'send-pending', 'discard-pending',
  'capture-screen', 'capture-screen-stage', 'clear-staged-shots',
  'toggle-followup', 'toggle-autosend', 'toggle-overlay', 'clear', 'scroll'
]);
const ALLOWED_STATE_KEYS = new Set(['autoSend', 'followUp', 'micListening', 'overlayVisible', 'model']);
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store'
};
const MOBILE_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

/**
 * Enumerate external IPv4 addresses sorted so real Wi-Fi/Ethernet LAN adapters appear first.
 */
function getLanAddresses() {
  const ifaces = os.networkInterfaces();
  const candidates = [];

  for (const [name, list] of Object.entries(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('169.254.')) continue; // link-local APIPA
      let score = 0;
      const lower = name.toLowerCase();
      if (/wi-?fi|wlan|wireless/.test(lower)) score += 40;
      else if (/ethernet|lan/.test(lower)) score += 30;
      if (/vethernet|wsl|virtual|vbox|vmware|hyper-v|docker|tailscale|zerotier|loopback/.test(lower)) score -= 50;
      if (info.address.startsWith('192.168.')) score += 20;
      else if (info.address.startsWith('10.')) score += 15;
      candidates.push({ name, address: info.address, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

function constantTimeMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Creates a LAN HTTP + WebSocket companion server that mirrors interview Q&A state
 * to mobile browsers authenticated via a single-session QR token.
 */
function createMobileMirror(options = {}) {
  const htmlPath = options.htmlPath || path.join(__dirname, 'mobile.html');
  const markdownJsPath = options.markdownJsPath || path.join(__dirname, 'markdownRenderer.js');
  const onAction = typeof options.onAction === 'function' ? options.onAction : () => {};
  const onClientsChanged = typeof options.onClientsChanged === 'function' ? options.onClientsChanged : () => {};

  let server = null;
  let wss = null;
  let port = DEFAULT_PORT;
  let enabled = false;
  let token = crypto.randomBytes(12).toString('hex');
  let nextPairId = 1;
  let heartbeatTimer = null;
  const assetCache = new Map();
  const authFailures = new Map();

  const state = {
    pairs: [],
    stagedScreenshots: [],
    interviewerInterim: '',
    pendingQuestion: null,
    isReasoning: false,
    autoSend: true,
    followUp: false,
    micListening: false,
    overlayVisible: false,
    model: { provider: '', model: '' }
  };

  function getActivePair() {
    const last = state.pairs[state.pairs.length - 1];
    return (last && !last.done && !last.rejected) ? last : null;
  }

  function trimHistory() {
    let pruned = false;
    if (state.pairs.length > MAX_PAIRS) {
      state.pairs.splice(0, state.pairs.length - MAX_PAIRS);
      pruned = true;
    }
    const imageCutoff = state.pairs.length - MAX_SHOT_PAIRS;
    let strippedShots = false;
    for (let i = 0; i < imageCutoff; i++) {
      if (state.pairs[i] && state.pairs[i].screenshots && state.pairs[i].screenshots.length > 0) {
        state.pairs[i].screenshots = [];
        strippedShots = true;
      }
    }
    if ((pruned || strippedShots) && state.pairs.length > 0) {
      const minPairId = state.pairs[0].id;
      const stripBeforeId = imageCutoff > 0 && state.pairs[imageCutoff] ? state.pairs[imageCutoff].id : 0;
      broadcast({ type: 'prune', minPairId, stripBeforeId });
    }
  }

  function broadcast(payload, { droppable = false } = {}) {
    if (!wss) return;
    let msg = null;
    wss.clients.forEach((client) => {
      if (client.readyState !== WebSocket.OPEN) return;
      if (client.bufferedAmount > MAX_BACKPRESSURE_BYTES * 2) {
        try { client.terminate(); } catch (_) {}
        return;
      }
      if (droppable && client.bufferedAmount > 256 * 1024) {
        return;
      }
      if (!msg) msg = JSON.stringify(payload);
      try { client.send(msg); } catch (_) {}
    });
  }

  async function readCachedAsset(filePath) {
    const now = Date.now();
    const prev = assetCache.get(filePath);
    if (prev && now - (prev.checkedAt || 0) < 2000) {
      return prev.content;
    }
    const stat = await fs.promises.stat(filePath);
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
      prev.checkedAt = now;
      return prev.content;
    }
    const content = await fs.promises.readFile(filePath, 'utf8');
    assetCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, checkedAt: now, content });
    return content;
  }

  function getClientIp(req) {
    return String(req?.socket?.remoteAddress || 'unknown');
  }

  function isRateLimited(ip) {
    const entry = authFailures.get(ip);
    if (!entry) return false;
    if (Date.now() > entry.resetAt) {
      authFailures.delete(ip);
      return false;
    }
    return entry.count >= 25;
  }

  function recordAuthFailure(ip) {
    if (authFailures.size > 200) authFailures.clear();
    const now = Date.now();
    const cur = authFailures.get(ip);
    if (!cur || now > cur.resetAt) {
      authFailures.set(ip, { count: 1, resetAt: now + 60000 });
    } else {
      cur.count++;
    }
  }

  function isValidOrigin(req) {
    const origin = req?.headers?.origin;
    if (!origin) return true;
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const reqHost = String(req.headers.host || '').toLowerCase();
      return !!reqHost && originHost === reqHost;
    } catch {
      return false;
    }
  }

  function sendSnapshot(client) {
    if (!client || client.readyState !== WebSocket.OPEN) return;
    try {
      const pairs = state.pairs;
      const keepShotsFrom = Math.max(0, pairs.length - 3);
      const compactPairs = pairs.map((p, idx) => (
        idx < keepShotsFrom && p && Array.isArray(p.screenshots) && p.screenshots.length > 0
          ? { ...p, screenshots: [] }
          : p
      ));
      client.send(JSON.stringify({ type: 'snapshot', state: { ...state, pairs: compactPairs } }));
    } catch (_) {}
  }

  function notifyClientCount() {
    const count = getConnectedCount();
    onClientsChanged(count);
  }

  function getConnectedCount() {
    if (!wss) return 0;
    let count = 0;
    wss.clients.forEach((c) => {
      if (c.readyState === WebSocket.OPEN) count++;
    });
    return count;
  }

  function buildUrl(address) {
    return `http://${address}:${port}/?token=${token}`;
  }

  async function getInfo(preferredIp = null) {
    const interfaces = getLanAddresses();
    const chosen = (preferredIp && interfaces.find(i => i.address === preferredIp))
      || interfaces[0]
      || { name: 'Localhost', address: '127.0.0.1' };
    const url = buildUrl(chosen.address);
    const allUrls = interfaces.map(i => ({ name: i.name, address: i.address, url: buildUrl(i.address) }));
    const qrDataUrl = await QRCode.toDataURL(url, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 260,
      color: { dark: '#0d1117', light: '#ffffff' }
    });
    return {
      running: enabled && Boolean(server && server.listening),
      port,
      token,
      activeIp: chosen.address,
      activeAdapter: chosen.name,
      url,
      interfaces: allUrls,
      qrDataUrl,
      connectedClients: getConnectedCount()
    };
  }

  function parseRequestAuth(reqUrl) {
    try {
      const parsed = new URL(reqUrl, 'http://localhost');
      return {
        pathname: parsed.pathname,
        token: parsed.searchParams.get('token') || ''
      };
    } catch {
      return { pathname: '/', token: '' };
    }
  }

  let lifecycleChain = Promise.resolve();

  function listenOnPort(targetPort) {
    return new Promise((resolve, reject) => {
      const s = http.createServer(async (req, res) => {
        try {
          const clientIp = getClientIp(req);
          if (isRateLimited(clientIp)) {
            res.writeHead(429, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('429 Too Many Requests — wait 60s before retrying.');
            return;
          }
          const { pathname, token: reqToken } = parseRequestAuth(req.url || '/');
          if (!constantTimeMatch(reqToken, token)) {
            recordAuthFailure(clientIp);
            res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('403 Unauthorized — scan a fresh QR code from the desktop app.');
            return;
          }

          if (pathname === '/' || pathname === '/index.html') {
            try {
              const html = await readCachedAsset(htmlPath);
              res.writeHead(200, {
                ...SECURITY_HEADERS,
                'Content-Security-Policy': MOBILE_CSP,
                'Content-Type': 'text/html; charset=utf-8'
              });
              res.end(html);
            } catch (err) {
              res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
              res.end('Mobile UI missing');
            }
            return;
          }

          if (pathname === '/markdown.js') {
            try {
              const js = await readCachedAsset(markdownJsPath);
              res.writeHead(200, {
                ...SECURITY_HEADERS,
                'Content-Type': 'application/javascript; charset=utf-8'
              });
              res.end(js);
            } catch (err) {
              res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
              res.end('Markdown helper missing');
            }
            return;
          }

          if (pathname === '/health') {
            res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, clients: getConnectedCount() }));
            return;
          }

          res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not found');
        } catch (err) {
          try {
            if (!res.headersSent) {
              res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
            }
            res.end('Internal server error');
          } catch (_) {}
        }
      });

      s.once('error', (err) => reject(err));
      s.keepAliveTimeout = 10000;
      s.headersTimeout = 15000;
      s.listen(targetPort, '0.0.0.0', () => resolve(s));
    });
  }

  async function startInternal(preferredPort = DEFAULT_PORT) {
    if (server && server.listening) return await getInfo();
    try {
      server = await listenOnPort(preferredPort);
    } catch (err) {
      if (err && err.code === 'EADDRINUSE' && preferredPort !== 0) {
        server = await listenOnPort(0);
      } else {
        throw err;
      }
    }

    server.on('error', (err) => {
      console.warn('[MobileMirror] HTTP server error:', err?.message || err);
    });

    const addr = server.address();
    port = (addr && typeof addr === 'object' && addr.port) ? addr.port : DEFAULT_PORT;
    enabled = true;

    wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
    wss.on('error', (err) => {
      console.warn('[MobileMirror] WebSocketServer error:', err?.message || err);
    });
    server.on('upgrade', (request, socket, head) => {
      socket.on('error', () => { try { socket.destroy(); } catch (_) {} });
      const clientIp = getClientIp(request);
      if (isRateLimited(clientIp)) {
        try { socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n'); } catch (_) {}
        socket.destroy();
        return;
      }
      const { token: wsToken } = parseRequestAuth(request.url || '/');
      if (!constantTimeMatch(wsToken, token) || !isValidOrigin(request)) {
        recordAuthFailure(clientIp);
        try { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); } catch (_) {}
        socket.destroy();
        return;
      }
      if (getConnectedCount() >= MAX_CLIENTS) {
        try { socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); } catch (_) {}
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    });

    wss.on('connection', (ws) => {
      ws.isAlive = true;
      ws.on('pong', () => { ws.isAlive = true; });
      sendSnapshot(ws);
      notifyClientCount();

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw));
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'ping') {
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'pong' }));
            return;
          }
          if (typeof msg.action === 'string' && ALLOWED_ACTIONS.has(msg.action)) {
            const sanitized = { action: msg.action };
            if (msg.action === 'ask') {
              if (typeof msg.question !== 'string') return;
              sanitized.question = msg.question.trim().slice(0, 4000);
              if (!sanitized.question) return;
            } else if (msg.action === 'ask-staged') {
              sanitized.question = typeof msg.question === 'string' ? msg.question.trim().slice(0, 4000) : '';
              sanitized.includeSpeech = Boolean(msg.includeSpeech);
            } else if (msg.action === 'scroll') {
              sanitized.ratio = Number.isFinite(Number(msg.ratio)) ? Math.max(0, Math.min(1, Number(msg.ratio))) : 0;
              sanitized.pairIndex = Number.isInteger(msg.pairIndex) ? Math.max(-1, msg.pairIndex) : -1;
              sanitized.pairRatio = Number.isFinite(Number(msg.pairRatio)) ? Math.max(0, Math.min(1, Number(msg.pairRatio))) : 0;
            }
            onAction(sanitized);
          }
        } catch (_) {}
      });

      ws.on('close', () => notifyClientCount());
      ws.on('error', () => notifyClientCount());
    });

    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (!wss) return;
      wss.clients.forEach((ws) => {
        if (ws.isAlive === false) {
          try { ws.terminate(); } catch (_) {}
          return;
        }
        ws.isAlive = false;
        try { ws.ping(); } catch (_) {}
      });
    }, 10000);

    console.log(`[MobileMirror] Listening on 0.0.0.0:${port}`);
    return await getInfo();
  }

  function start(preferredPort = DEFAULT_PORT) {
    const p = lifecycleChain.then(() => startInternal(preferredPort));
    lifecycleChain = p.catch(() => {});
    return p;
  }

  async function stopInternal() {
    enabled = false;
    flushChunkBuffer();
    authFailures.clear();
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (wss) {
      wss.clients.forEach((ws) => { try { ws.close(1000, 'server stopped'); } catch (_) {} });
      try { wss.close(); } catch (_) {}
      wss = null;
    }
    if (server) {
      await new Promise((resolve) => {
        try {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          server.close(() => resolve());
        } catch { resolve(); }
      });
      server = null;
    }
    notifyClientCount();
  }

  function stop() {
    const p = lifecycleChain.then(() => stopInternal());
    lifecycleChain = p.catch(() => {});
    return p;
  }

  async function regenerateToken(preferredIp = null) {
    token = crypto.randomBytes(12).toString('hex');
    authFailures.clear();
    if (wss) {
      wss.clients.forEach((ws) => {
        try { ws.close(4403, 'QR token regenerated'); } catch (_) {}
      });
      notifyClientCount();
    }
    return await getInfo(preferredIp);
  }

  // ── State Event Ingestion (called from main.js IPC handlers) ──
  let pendingChunkPairId = null;
  let pendingChunkText = '';
  let pendingChunkTtft = null;
  let pendingChunkTimer = null;

  function flushChunkBuffer() {
    if (pendingChunkTimer) {
      clearTimeout(pendingChunkTimer);
      pendingChunkTimer = null;
    }
    if (!pendingChunkText || pendingChunkPairId === null) {
      pendingChunkText = '';
      pendingChunkPairId = null;
      pendingChunkTtft = null;
      return;
    }
    const pairId = pendingChunkPairId;
    const chunk = pendingChunkText;
    const ttftSec = pendingChunkTtft;
    pendingChunkPairId = null;
    pendingChunkText = '';
    pendingChunkTtft = null;
    broadcast({ type: 'answer-chunk', pairId, chunk, ttftSec });
  }

  function onQuestionAsked(qData) {
    flushChunkBuffer();
    const prev = getActivePair();
    if (prev) {
      prev.done = true;
      if (prev.startTime && prev.durationSec == null) {
        prev.durationSec = Number(((Date.now() - prev.startTime) / 1000).toFixed(1));
      }
      broadcast({ type: 'answer-done', pairId: prev.id, durationSec: prev.durationSec, ttftSec: prev.ttftSec });
    }

    const qText = (typeof qData === 'object' && qData && qData.question) ? String(qData.question) : String(qData || '');
    const intent = (typeof qData === 'object' && qData && qData.intent) ? String(qData.intent) : '';
    const startTime = (typeof qData === 'object' && qData && Number.isFinite(Number(qData.startTime))) ? Number(qData.startTime) : Date.now();
    const screenshots = (typeof qData === 'object' && qData && Array.isArray(qData.screenshots))
      ? qData.screenshots.filter(s => typeof s === 'string' && s.length <= MAX_IMAGE_DATA_URI_CHARS && RASTER_DATA_URI_RE.test(s)).slice(0, 8)
      : [];

    state.interviewerInterim = '';
    state.pendingQuestion = null;
    state.isReasoning = false;

    const pair = {
      id: nextPairId++,
      question: qText,
      intent,
      startTime,
      screenshots,
      answer: '',
      done: false,
      rejected: false,
      ttftSec: null,
      durationSec: null
    };
    state.pairs.push(pair);
    trimHistory();
    broadcast({ type: 'question-asked', pair });
  }

  function onInterviewerInterim(text) {
    state.interviewerInterim = String(text || '');
    broadcast({ type: 'interviewer-interim', text: state.interviewerInterim }, { droppable: true });
  }

  function onAnswerChunk(chunk) {
    const chunkStr = String(chunk || '');
    if (!chunkStr) return;
    let pair = getActivePair();
    if (!pair) {
      flushChunkBuffer();
      pair = {
        id: nextPairId++,
        question: '⚡ AI Answer',
        intent: '',
        startTime: Date.now(),
        answer: '',
        done: false,
        rejected: false,
        ttftSec: null,
        durationSec: null
      };
      state.pairs.push(pair);
      trimHistory();
      broadcast({ type: 'question-asked', pair });
    }
    state.isReasoning = false;
    if (pair.ttftSec === null && pair.startTime) {
      pair.ttftSec = Number(((Date.now() - pair.startTime) / 1000).toFixed(1));
    }
    if (pair.answer.length < MAX_PAIR_ANSWER_CHARS) {
      const remaining = MAX_PAIR_ANSWER_CHARS - pair.answer.length;
      const hitCap = chunkStr.length > remaining;
      const clipped = hitCap
        ? chunkStr.slice(0, Math.max(0, remaining - 38)) + '\n\n_[Response clipped at 48KB mobile limit]_'
        : chunkStr;
      const isFirstChunk = pair.answer.length === 0;
      pair.answer += clipped;
      if (pendingChunkPairId !== null && pendingChunkPairId !== pair.id) {
        flushChunkBuffer();
      }
      pendingChunkPairId = pair.id;
      pendingChunkText += clipped;
      pendingChunkTtft = pair.ttftSec;
      if (isFirstChunk || hitCap) {
        flushChunkBuffer();
      } else if (!pendingChunkTimer) {
        pendingChunkTimer = setTimeout(flushChunkBuffer, CHUNK_BATCH_MS);
      }
    }
  }

  function onAnswerDone() {
    flushChunkBuffer();
    state.isReasoning = false;
    const pair = getActivePair();
    if (pair) {
      pair.done = true;
      if (pair.startTime) {
        pair.durationSec = Number(((Date.now() - pair.startTime) / 1000).toFixed(1));
      }
      broadcast({ type: 'answer-done', pairId: pair.id, durationSec: pair.durationSec, ttftSec: pair.ttftSec });
    } else {
      broadcast({ type: 'answer-done', pairId: null });
    }
  }

  function onAnswerClear() {
    flushChunkBuffer();
    state.pairs = [];
    state.stagedScreenshots = [];
    state.interviewerInterim = '';
    state.pendingQuestion = null;
    state.isReasoning = false;
    broadcast({ type: 'answer-clear' });
  }

  function onStagedScreenshot(shot) {
    if (!shot || typeof shot.base64 !== 'string' || shot.base64.length > MAX_IMAGE_DATA_URI_CHARS || !RASTER_DATA_URI_RE.test(shot.base64)) {
      return state.stagedScreenshots;
    }
    const entry = {
      id: nextPairId++,
      filename: String(shot.filename || 'screenshot.jpg'),
      filePath: String(shot.filePath || ''),
      dataUri: shot.base64
    };
    state.stagedScreenshots.push(entry);
    if (state.stagedScreenshots.length > MAX_STAGED_SHOTS) {
      state.stagedScreenshots.splice(0, state.stagedScreenshots.length - MAX_STAGED_SHOTS);
    }
    broadcast({ type: 'staged-screenshots', shots: state.stagedScreenshots });
    return state.stagedScreenshots;
  }

  function consumeStagedScreenshots() {
    const out = state.stagedScreenshots.map(s => ({
      base64: s.dataUri,
      filePath: s.filePath,
      filename: s.filename
    }));
    state.stagedScreenshots = [];
    broadcast({ type: 'staged-screenshots', shots: [] });
    return out;
  }

  function onClearStagedScreenshots() {
    state.stagedScreenshots = [];
    broadcast({ type: 'staged-screenshots', shots: [] });
  }

  function getStagedCount() {
    return state.stagedScreenshots.length;
  }

  function onReasoningStatus(data) {
    state.isReasoning = !!(data && data.isReasoning);
    broadcast({ type: 'reasoning-status', isReasoning: state.isReasoning });
  }

  function onPendingQuestion(data) {
    state.pendingQuestion = (data && data.text) ? String(data.text) : '';
    broadcast({ type: 'pending-question', text: state.pendingQuestion });
  }

  function onPendingRejected(data) {
    const text = (data && data.text) ? String(data.text) : '';
    state.pendingQuestion = null;
    state.interviewerInterim = '';
    if (text) {
      const pair = {
        id: nextPairId++,
        question: text,
        intent: '',
        startTime: Date.now(),
        answer: '',
        done: true,
        rejected: true,
        ttftSec: null,
        durationSec: null
      };
      state.pairs.push(pair);
      trimHistory();
      broadcast({ type: 'pending-question-rejected', pair });
    } else {
      broadcast({ type: 'pending-question-cleared' });
    }
  }

  function onPendingCleared() {
    state.pendingQuestion = null;
    broadcast({ type: 'pending-question-cleared' });
  }

  function updateState(patch) {
    if (!patch || typeof patch !== 'object') return;
    const safePatch = {};
    for (const key of ALLOWED_STATE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        safePatch[key] = patch[key];
        state[key] = patch[key];
      }
    }
    if (Object.keys(safePatch).length > 0) {
      broadcast({ type: 'state', patch: safePatch });
    }
  }

  return {
    start,
    stop,
    getInfo,
    regenerateToken,
    getConnectedCount,
    onQuestionAsked,
    onInterviewerInterim,
    onAnswerChunk,
    onAnswerDone,
    onAnswerClear,
    onStagedScreenshot,
    consumeStagedScreenshots,
    onClearStagedScreenshots,
    getStagedCount,
    onReasoningStatus,
    onPendingQuestion,
    onPendingRejected,
    onPendingCleared,
    updateState
  };
}

module.exports = { createMobileMirror, getLanAddresses };
