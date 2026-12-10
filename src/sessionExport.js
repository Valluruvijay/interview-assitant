const fs = require('fs');
const path = require('path');
const { escapeHtml, renderMarkdown } = require('./markdownRenderer');

const MAX_INLINE_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_EMBEDDED_IMAGES = 30;
const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

function toImageDataUri(filePath, buffer) {
  const ext = path.extname(filePath).toLowerCase();
  if (!ALLOWED_IMAGE_EXTS.has(ext) || !buffer || buffer.length > MAX_INLINE_IMAGE_BYTES) return '';
  const mime = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

function loadScreenshotDataUri(filePath) {
  try {
    if (!filePath || !ALLOWED_IMAGE_EXTS.has(path.extname(filePath).toLowerCase())) return '';
    if (!fs.existsSync(filePath)) return '';
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_INLINE_IMAGE_BYTES) return '';
    return toImageDataUri(filePath, fs.readFileSync(filePath));
  } catch (_) {
    return '';
  }
}

async function loadScreenshotDataUriAsync(filePath) {
  try {
    if (!filePath || !ALLOWED_IMAGE_EXTS.has(path.extname(filePath).toLowerCase())) return '';
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size > MAX_INLINE_IMAGE_BYTES) return '';
    return toImageDataUri(filePath, await fs.promises.readFile(filePath));
  } catch (_) {
    return '';
  }
}

function computeItemDuration(item, lastTimeMs) {
  let duration = item.durationSec;
  let nextLastTimeMs = lastTimeMs;
  if (!duration && item.time && lastTimeMs) {
    const delta = ((new Date(item.time).getTime() - lastTimeMs) / 1000).toFixed(1);
    if (delta > 0 && delta < 180) duration = delta;
  }
  if (item.time) nextLastTimeMs = new Date(item.time).getTime();
  return { duration, nextLastTimeMs };
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Extract normalized date/time parts for consistent session naming and filenames.
 * @param {string|number|Date} dateVal
 * @returns {{dayName: string, dayNum: string, monthName: string, year: number, hour12: number, mins: string, ampm: string}}
 */
function getSessionDateParts(dateVal) {
  const parsed = dateVal ? new Date(dateVal) : new Date();
  const d = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const rawHours = d.getHours();
  return {
    dayName: WEEKDAYS[d.getDay()],
    dayNum: String(d.getDate()).padStart(2, '0'),
    monthName: MONTHS[d.getMonth()],
    year: d.getFullYear(),
    hour12: rawHours % 12 || 12,
    mins: String(d.getMinutes()).padStart(2, '0'),
    ampm: rawHours >= 12 ? 'PM' : 'AM'
  };
}

/**
 * Format a timestamp cleanly with weekday, date, and 12-hour time.
 * @param {string|number|Date} dateVal
 * @returns {string}
 */
function formatSessionDayTime(dateVal) {
  const { dayName, dayNum, monthName, year, hour12, mins, ampm } = getSessionDateParts(dateVal);
  return `${dayName}, ${dayNum} ${monthName} ${year} · ${hour12}:${mins} ${ampm}`;
}

/**
 * Build a session display name using optional company + day + timing.
 * @param {Object|string} sessionOrCompany
 * @param {string|number|Date} [dateVal]
 * @returns {string}
 */
function buildSessionName(sessionOrCompany, dateVal) {
  let company = '';
  let date = dateVal;
  if (sessionOrCompany && typeof sessionOrCompany === 'object' && !(sessionOrCompany instanceof Date)) {
    company = String(sessionOrCompany.company || '').trim();
    date = sessionOrCompany.date;
  } else {
    company = String(sessionOrCompany || '').trim();
  }
  const dayTime = formatSessionDayTime(date);
  return company ? `${company} · ${dayTime}` : dayTime;
}

/**
 * Build a filesystem-safe default export base filename for a session.
 * @param {Object} session
 * @returns {string}
 */
function buildSessionExportFilename(session) {
  const s = session || {};
  const company = String(s.company || '').trim();
  const { dayName, dayNum, monthName, year, hour12, mins, ampm } = getSessionDateParts(s.date);
  const safePrefix = (company || 'Interview-Session')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50) || 'Interview-Session';
  return `${safePrefix}-${dayName}-${dayNum}-${monthName}-${year}-${hour12}-${mins}${ampm}`;
}

function buildSessionReportText(session) {
  const s = session || {};
  const items = Array.isArray(s.qa) ? s.qa : [];
  const sessionTitle = s.name ? String(s.name) : buildSessionName(s);
  let content = `InterviewAI Pro — ${sessionTitle}\n`;
  content += `Date: ${formatSessionDayTime(s.date)}\n`;
  content += `Role: ${s.role || 'General'}\n`;
  content += `Company: ${s.company ? String(s.company).trim() : 'N/A'}\n\n${'='.repeat(60)}\n\n`;

  let lastTime = null;
  items.forEach((item, i) => {
    if (item.role === 'candidate') {
      content += `Candidate note ${i + 1}: ${item.text || ''}\n\n${'─'.repeat(40)}\n\n`;
      return;
    }
    const res = computeItemDuration(item, lastTime);
    lastTime = res.nextLastTimeMs;
    const timeStr = res.duration ? ` [⏱️ ${res.duration}s response time]` : '';
    content += `Q${i + 1}${timeStr}: ${item.question || ''}\n\nA: ${item.answer || ''}\n\n${'─'.repeat(40)}\n\n`;
  });
  return content;
}

function buildSessionItemCard(item, index, qCounter, duration, shotBlocksHtml) {
  if (item.role === 'candidate') {
    return `
      <div class="card candidate">
        <div class="label">👤 Candidate Note ${index + 1}</div>
        <div class="q-text">${escapeHtml(item.text || '')}</div>
      </div>`;
  }
  const durBadge = duration ? `<span class="badge">⏱️ ${escapeHtml(String(duration))}s</span>` : '';
  const answerHtml = renderMarkdown(item.answer || '');
  const shotNote = shotBlocksHtml ? `<div class="shot-gallery">${shotBlocksHtml}</div>` : '';
  return `
    <div class="card">
      <div class="q-box">
        <div class="q-head">
          <span class="label">🎤 Question ${qCounter}</span>
          ${durBadge}
        </div>
        <div class="q-text">${escapeHtml(item.question || '')}</div>
        ${shotNote}
      </div>
      <div class="a-box">
        <div class="a-label">🤖 AI Answer</div>
        <div class="a-body">${answerHtml}</div>
      </div>
    </div>`;
}

function wrapSessionDocument(session, blocksHtml) {
  const s = session || {};
  const items = Array.isArray(s.qa) ? s.qa : [];
  const dateStr = formatSessionDayTime(s.date);
  const roleStr = escapeHtml(s.role || 'General');
  const companyStr = escapeHtml(s.company ? String(s.company).trim() : 'N/A');
  const titleStr = escapeHtml(s.name ? String(s.name) : buildSessionName(s));

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>InterviewAI Pro — Session Report</title>
<style>
  @page { size: A4; margin: 14mm; }
  * { box-sizing: border-box; }
  body {
    font-family: 'Segoe UI', Arial, sans-serif;
    color: #0f172a;
    background: #ffffff;
    margin: 0;
    padding: 0;
    font-size: 12px;
    line-height: 1.5;
  }
  .header {
    border-bottom: 2px solid #0f766e;
    padding-bottom: 10px;
    margin-bottom: 16px;
  }
  .header h1 {
    margin: 0 0 6px;
    font-size: 19px;
    color: #0f172a;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
    font-size: 11px;
    color: #475569;
  }
  .card {
    border: 1px solid #cbd5e1;
    border-radius: 8px;
    margin-bottom: 14px;
    overflow: hidden;
    page-break-inside: avoid;
  }
  .card.candidate {
    padding: 10px 12px;
    background: #f0fdf4;
    border-left: 4px solid #10b981;
  }
  .q-box {
    background: #fffbeb;
    border-bottom: 1px solid #fde68a;
    border-left: 4px solid #f59e0b;
    padding: 9px 12px;
  }
  .q-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 4px;
  }
  .label {
    font-size: 10.5px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.4px;
    color: #b45309;
  }
  .badge {
    font-size: 10px;
    font-family: Consolas, monospace;
    font-weight: 700;
    color: #0369a1;
    background: #e0f2fe;
    border: 1px solid #bae6fd;
    padding: 1px 6px;
    border-radius: 4px;
  }
  .q-text {
    font-size: 12.5px;
    font-weight: 600;
    color: #1e293b;
    white-space: pre-wrap;
  }
  .shot-meta {
    font-size: 10px;
    color: #047857;
    margin-top: 5px;
    word-break: break-all;
  }
  .shot-gallery {
    margin-top: 8px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .shot-card {
    border: 1px solid #cbd5e1;
    border-radius: 6px;
    background: #ffffff;
    padding: 6px;
    page-break-inside: avoid;
  }
  .shot-caption {
    font-size: 10px;
    font-weight: 700;
    color: #047857;
    margin-bottom: 4px;
  }
  .shot-img {
    display: block;
    max-width: 100%;
    max-height: 440px;
    object-fit: contain;
    border-radius: 4px;
    margin: 0 auto;
  }
  .a-box {
    padding: 10px 12px;
    background: #ffffff;
  }
  .a-label {
    font-size: 10.5px;
    font-weight: 700;
    text-transform: uppercase;
    color: #0284c7;
    margin-bottom: 6px;
  }
  .teleprompter-card {
    background: #f0f9ff;
    border: 1px solid #bae6fd;
    border-left: 3px solid #0284c7;
    border-radius: 6px;
    padding: 8px 10px;
    margin: 4px 0 8px;
  }
  .teleprompter-card .tp-title {
    color: #0369a1;
    font-weight: 700;
    font-size: 10.5px;
    text-transform: uppercase;
    margin-bottom: 4px;
  }
  .teleprompter-card ul { margin: 4px 0; padding-left: 18px; }
  .teleprompter-card li { margin: 2px 0; color: #0f172a; }
  .followup-card {
    background: #faf5ff;
    border: 1px solid #e9d5ff;
    border-left: 3px solid #9333ea;
    border-radius: 6px;
    padding: 8px 10px;
    margin: 8px 0 4px;
  }
  .followup-card .fp-title {
    color: #7e22ce;
    font-weight: 700;
    font-size: 10.5px;
    text-transform: uppercase;
    margin-bottom: 4px;
  }
  .ask-pill, .code-copy-btn { display: none; }
  .code-block-wrap {
    margin: 6px 0;
    border: 1px solid #cbd5e1;
    border-radius: 6px;
    overflow: hidden;
  }
  .code-block-header {
    background: #f1f5f9;
    padding: 4px 8px;
    border-bottom: 1px solid #cbd5e1;
    font-size: 10px;
    font-weight: 700;
    color: #0f766e;
    text-transform: uppercase;
  }
  pre {
    margin: 0;
    padding: 8px 10px;
    background: #f8fafc;
    color: #0f172a;
    font-family: Consolas, monospace;
    font-size: 10.5px;
    line-height: 1.4;
    white-space: pre-wrap;
    word-break: break-word;
  }
  code {
    background: #f1f5f9;
    padding: 1px 4px;
    border-radius: 3px;
    font-family: Consolas, monospace;
    font-size: 11px;
  }
  pre code { background: transparent; padding: 0; }
  .md-table-wrap { margin: 6px 0; }
  .md-table { width: 100%; border-collapse: collapse; font-size: 10.5px; }
  .md-table th {
    background: #ecfdf5;
    color: #065f46;
    border: 1px solid #cbd5e1;
    padding: 5px 7px;
    text-align: left;
  }
  .md-table td {
    border: 1px solid #cbd5e1;
    padding: 5px 7px;
    vertical-align: top;
  }
</style>
</head>
<body>
  <div class="header">
    <h1>InterviewAI Pro — ${titleStr}</h1>
    <div class="meta">
      <span><strong>Date:</strong> ${escapeHtml(dateStr)}</span>
      <span><strong>Role:</strong> ${roleStr}</span>
      <span><strong>Company:</strong> ${companyStr}</span>
      <span><strong>Interactions:</strong> ${items.length}</span>
    </div>
  </div>
  ${blocksHtml || '<p>No interactions recorded in this session.</p>'}
</body>
</html>`;
}

function formatShotBlock(p, sIdx, totalShots, dataUri, capped) {
  if (!dataUri) {
    const label = capped ? 'omitted to keep PDF lightweight' : 'unavailable';
    return `<div class="shot-meta">📸 Screenshot Part ${sIdx + 1} ${label} (${escapeHtml(path.basename(p))})</div>`;
  }
  return `<div class="shot-card">
    <div class="shot-caption">📸 Screenshot${totalShots > 1 ? ` · Part ${sIdx + 1}` : ''}</div>
    <img class="shot-img" src="${escapeHtml(dataUri)}" alt="Captured question screenshot" />
  </div>`;
}

function buildSessionReportHtml(session) {
  const s = session || {};
  const items = Array.isArray(s.qa) ? s.qa : [];
  let lastTime = null;
  let qCounter = 0;
  let embeddedCount = 0;
  const blocks = items.map((item, i) => {
    if (item.role === 'candidate') return buildSessionItemCard(item, i, qCounter, null, '');
    qCounter++;
    const res = computeItemDuration(item, lastTime);
    lastTime = res.nextLastTimeMs;
    const shotPaths = item.screenshot ? String(item.screenshot).split(';').filter(Boolean) : [];
    const shotBlocks = shotPaths.map((p, sIdx) => {
      if (embeddedCount >= MAX_EMBEDDED_IMAGES) {
        return formatShotBlock(p, sIdx, shotPaths.length, '', true);
      }
      const dataUri = loadScreenshotDataUri(p);
      if (dataUri) embeddedCount++;
      return formatShotBlock(p, sIdx, shotPaths.length, dataUri, false);
    }).join('');
    return buildSessionItemCard(item, i, qCounter, res.duration, shotBlocks);
  }).join('\n');
  return wrapSessionDocument(s, blocks);
}

async function buildSessionReportHtmlAsync(session) {
  const s = session || {};
  const items = Array.isArray(s.qa) ? s.qa : [];
  let lastTime = null;
  let qCounter = 0;
  let embeddedCount = 0;
  const blocks = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.role === 'candidate') {
      blocks.push(buildSessionItemCard(item, i, qCounter, null, ''));
      continue;
    }
    qCounter++;
    const res = computeItemDuration(item, lastTime);
    lastTime = res.nextLastTimeMs;
    const shotPaths = item.screenshot ? String(item.screenshot).split(';').filter(Boolean) : [];
    const shotParts = [];
    for (let sIdx = 0; sIdx < shotPaths.length; sIdx++) {
      const p = shotPaths[sIdx];
      if (embeddedCount >= MAX_EMBEDDED_IMAGES) {
        shotParts.push(formatShotBlock(p, sIdx, shotPaths.length, '', true));
        continue;
      }
      const dataUri = await loadScreenshotDataUriAsync(p);
      if (dataUri) embeddedCount++;
      shotParts.push(formatShotBlock(p, sIdx, shotPaths.length, dataUri, false));
    }
    blocks.push(buildSessionItemCard(item, i, qCounter, res.duration, shotParts.join('')));
  }
  return wrapSessionDocument(s, blocks.join('\n'));
}

module.exports = {
  buildSessionReportText,
  buildSessionReportHtml,
  buildSessionReportHtmlAsync,
  formatSessionDayTime,
  buildSessionName,
  buildSessionExportFilename
};
