'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSubPath(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function sanitizeFolderName(name) {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  return cleaned || 'game';
}

function compareVersions(a, b) {
  const pa = String(a || '0').split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

function isHttpUrl(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeError(err) {
  if (!err) return 'Неизвестная ошибка';
  const code = err.code || '';
  const msg = String(err.message || err);
  if (code === 'ENOSPC') return 'Недостаточно места на диске.';
  if (code === 'ECONNREFUSED') return 'сервер не принял соединение (ECONNREFUSED)';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'не удалось найти сервер в DNS';
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return 'сервер не ответил вовремя';
  if (code === 'ECONNRESET') return 'соединение сброшено сервером';
  if (code === 'EACCES' || code === 'EPERM') return 'Нет доступа к файлам или папке. Проверьте права и антивирус.';
  if (code === 'EBUSY') return 'Папка занята другой программой (возможно, игра ещё запущена).';
  if (code === 'ENOENT') return `Файл или папка не найдены: ${err.path || msg}`;
  return msg.replace(/^Error:\s*/i, '');
}

function sha256File(filePath, onProgress) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let processed = 0;
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => {
      hash.update(chunk);
      processed += chunk.length;
      if (onProgress) onProgress(processed);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function getDirSize(dir) {
  let total = 0;
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await getDirSize(full);
    else if (entry.isFile()) {
      try {
        total += (await fs.promises.stat(full)).size;
      } catch {
        /* файл могли удалить во время подсчёта */
      }
    }
  }
  return total;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} Б`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} КБ`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(n < 102400 ? 1 : 0)} МБ`;
  return `${(n / 1024 ** 3).toFixed(2)} ГБ`;
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

module.exports = {
  sleep,
  isSubPath,
  sanitizeFolderName,
  compareVersions,
  isHttpUrl,
  normalizeError,
  sha256File,
  getDirSize,
  formatBytes,
  stripBom,
};
