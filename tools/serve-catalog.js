#!/usr/bin/env node
'use strict';

/**
 * Локальный статический сервер каталога с поддержкой Range-запросов (докачка ZIP).
 *   npm run server            → http://127.0.0.1:8765/catalog.json
 *   PORT=9000 npm run server  → другой порт
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { Transform, pipeline } = require('stream');
const { createSocialApi } = require('./social-api');

const ROOT = path.resolve(__dirname, '..', 'catalog-server');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 8765;
// Ограничение скорости отдачи (КБ/с) — удобно для проверки прогресса, паузы и докачки.
const THROTTLE_KBPS = Math.max(0, Number(process.env.THROTTLE_KBPS) || 0);
const SOCIAL_DATA_FILE = process.env.SOCIAL_DATA_FILE || path.join(ROOT, 'social-data.json');
const social = createSocialApi({ dataFile: SOCIAL_DATA_FILE, log: (...args) => console.error(...args) });

function createThrottle(kbps) {
  const bytesPerSecond = kbps * 1024;
  let allowance = 0;
  let last = Date.now();
  return new Transform({
    transform(chunk, _enc, callback) {
      const now = Date.now();
      allowance = Math.min(bytesPerSecond, allowance + ((now - last) / 1000) * bytesPerSecond);
      last = now;
      allowance -= chunk.length;
      const delay = allowance >= 0 ? 0 : Math.ceil((-allowance / bytesPerSecond) * 1000);
      setTimeout(() => callback(null, chunk), delay);
    },
  });
}

function sendFileStream(res, filePath, options) {
  const source = fs.createReadStream(filePath, options);
  if (THROTTLE_KBPS > 0) pipeline(source, createThrottle(THROTTLE_KBPS), res, () => {});
  else pipeline(source, res, () => {});
}

const MIME = {
  '.json': 'application/json; charset=utf-8',
  '.zip': 'application/zip',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
};

function log(...args) {
  const t = new Date().toLocaleTimeString('ru-RU');
  console.log(`[${t}]`, ...args);
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data, null, 2), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m) return null;
  let start;
  let end;
  if (m[1] === '' && m[2] === '') return null;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null;
  return { start, end };
}

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname);
  } catch {
    sendJson(res, 400, { error: 'Некорректный путь' });
    return;
  }

  if (social.isSocialPath(pathname)) {
    social.handle(req, res, pathname);
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end('Method Not Allowed');
    return;
  }
  if (pathname === '/') pathname = '/catalog.json';

  const target = path.resolve(ROOT, `.${pathname}`);
  if (target !== ROOT && !target.startsWith(ROOT + path.sep)) {
    log(req.method, pathname, '403');
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(target, (err, stat) => {
    if (err || !stat.isFile()) {
      log(req.method, pathname, '404');
      if (pathname === '/catalog.json') {
        sendJson(res, 404, {
          error: 'Каталог ещё не опубликован. Выполните: npm run publish',
        });
      } else {
        sendJson(res, 404, { error: 'Файл не найден', path: pathname });
      }
      return;
    }

    const ext = path.extname(target).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const baseHeaders = {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': ext === '.json' ? 'no-store' : 'public, max-age=300',
      'Access-Control-Allow-Origin': '*',
    };

    if (req.headers.range) {
      const range = parseRange(req.headers.range, stat.size);
      if (!range) {
        log(req.method, pathname, '416');
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}`, ...baseHeaders });
        res.end();
        return;
      }
      log(req.method, pathname, `206 bytes ${range.start}-${range.end}/${stat.size}`);
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`,
        'Content-Length': range.end - range.start + 1,
      });
      if (req.method === 'HEAD') return res.end();
      sendFileStream(res, target, { start: range.start, end: range.end });
      return;
    }

    log(req.method, pathname, '200', stat.size);
    res.writeHead(200, { ...baseHeaders, 'Content-Length': stat.size });
    if (req.method === 'HEAD') return res.end();
    sendFileStream(res, target);
  });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Порт ${PORT} уже занят. Возможно, сервер каталога уже запущен, или укажите другой порт: PORT=9000 npm run server`);
  } else {
    console.error('Ошибка сервера каталога:', err.message);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  let info = '';
  try {
    const cat = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog.json'), 'utf8'));
    info = ` · игр в каталоге: ${cat.games.length}`;
  } catch {
    info = ' · ВНИМАНИЕ: catalog.json ещё не создан, выполните npm run publish';
  }
  console.log(`Сервер каталога Unity Launcher запущен${info}`);
  console.log(`  Каталог:   http://${HOST}:${PORT}/catalog.json`);
  console.log(`  Друзья:    http://${HOST}:${PORT}/api/social/  (данные: ${SOCIAL_DATA_FILE})`);
  console.log(`  Папка:     ${ROOT}`);
  if (THROTTLE_KBPS > 0) console.log(`  Ограничение скорости отдачи: ${THROTTLE_KBPS} КБ/с (THROTTLE_KBPS)`);
  console.log('  Остановка: Ctrl+C');
});
