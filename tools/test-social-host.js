#!/usr/bin/env node
'use strict';

/** Проверка встроенного сервера друзей: локальный API + публичный туннель Pinggy (как в ArenaDuo). */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { EmbeddedSocialHost } = require('../src/main/social-host');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Одно постоянное соединение (как TCP-сокет в ArenaDuo): бесплатный туннель Pinggy плохо переносит
// множество коротких соединений, поэтому все запросы идут через keep-alive сокет.
const tunnelAgent = new http.Agent({ keepAlive: true, maxSockets: 1, keepAliveMsecs: 15000 });
const localAgent = new http.Agent({ keepAlive: true, maxSockets: 2, keepAliveMsecs: 15000 });

function post(base, action, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${String(base).replace(/\/+$/, '')}/${action}`);
    const lib = url.protocol === 'https:' ? https : http;
    const isLocal = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
    const agent = url.protocol === 'https:' ? undefined : isLocal ? localAgent : tunnelAgent;
    const data = Buffer.from(JSON.stringify(body || {}), 'utf8');
    const req = lib.request(
      url,
      {
        method: 'POST',
        agent,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, Connection: 'keep-alive' },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            json = null;
          }
          if (res.statusCode >= 200 && res.statusCode < 300 && json) resolve(json);
          else reject(new Error(`${action}: HTTP ${res.statusCode} ${json && json.error ? json.error : Buffer.concat(chunks).toString('utf8').slice(0, 200)}`));
        });
      }
    );
    req.setTimeout(15000, () => {
      req.destroy(new Error(`${action}: таймаут`));
      if (agent) agent.destroy();
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function postRetry(base, action, body, attempts = 4) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      return await post(base, action, body);
    } catch (err) {
      lastErr = err;
      console.log(`  повтор ${i + 1}/${attempts} после ошибки: ${err.message}`);
      await sleep(1000);
    }
  }
  throw lastErr;
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ul-social-host-'));
  const host = new EmbeddedSocialHost({ store: { dir }, onUpdate: () => {} });
  const A = { id: `a-${crypto.randomUUID()}`, token: crypto.randomBytes(24).toString('hex'), nick: 'Хост' };
  const B = { id: `b-${crypto.randomUUID()}`, token: crypto.randomBytes(24).toString('hex'), nick: 'Друг' };
  try {
    const started = await host.start();
    const localBase = host.getLocalApiUrl();
    console.log('Сервер друзей запущен:', localBase, '| прямые адреса:', started.directAddresses.map((d) => d.address).join(', ') || 'нет');

    const a = await post(localBase, 'sync', A);
    console.log('Локальный API: профиль хоста создан, код', a.me.code);

    const waitStart = Date.now();
    let status = host.getStatus();
    while (Date.now() - waitStart < 50000) {
      status = host.getStatus();
      if (status.tunnel.status === 'ready' || status.tunnel.status === 'failed') break;
      await sleep(300);
    }
    console.log('Туннель:', JSON.stringify(status.tunnel));

    if (status.tunnel.status !== 'ready') {
      throw new Error(`Туннель Pinggy не поднялся: ${status.tunnel.error || status.tunnel.status}`);
    }

    const tunnelBase = `http://${status.tunnel.address}/api/social/`;
    await sleep(1000);
    const b = await postRetry(tunnelBase, 'sync', B);
    console.log('Через туннель: профиль друга создан, код', b.me.code);

    const request = await postRetry(tunnelBase, 'friend-request', { ...B, code: a.me.code });
    console.log('Через туннель: заявка в друзья —', request.notice);

    const hostSync = await post(localBase, 'sync', A);
    console.log('Хост видит входящие заявки:', hostSync.incoming.map((u) => `${u.nick} (${u.code})`).join(', ') || 'нет');

    const accepted = await post(localBase, 'friend-respond', { ...A, fromId: B.id, accept: true });
    console.log('Заявка принята, друзья у хоста:', accepted.friends.map((f) => f.nick).join(', ') || 'нет');

    const sent = await postRetry(tunnelBase, 'send', { ...B, friendId: A.id, text: 'Привет с туннеля!' });
    console.log('Через туннель: сообщение отправлено —', JSON.stringify(sent.message.text));

    const hostAfter = await post(localBase, 'sync', A);
    console.log('У хоста непрочитанных от друга:', hostAfter.unread[B.id] || 0);

    const messages = await post(localBase, 'messages', { ...A, friendId: B.id });
    console.log('Хост прочитал сообщения:', messages.messages.map((m) => m.text).join(' | '));

    const reply = await post(localBase, 'send', { ...A, friendId: B.id, text: 'Привет! Туннель работает.' });
    console.log('Ответ хоста отправлен, id', reply.message.id);
    const friendMessages = await postRetry(tunnelBase, 'messages', { ...B, friendId: A.id });
    console.log('Друг получил через туннель:', friendMessages.messages.map((m) => m.text).join(' | '));

    console.log('\nИТОГ: встроенный сервер друзей и туннель работают.');
  } finally {
    host.stop();
    await sleep(400);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\nОШИБКА ТЕСТА СЕРВЕРА ДРУЗЕЙ:', err.message || err);
  process.exitCode = 1;
});
