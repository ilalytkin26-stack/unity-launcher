'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function postJson(base, action, body) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body || {}), 'utf8');
    const req = http.request(
      `${base}/api/social/${action}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } },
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
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on('error', reject);
    req.end(data);
  });
}

async function startServer(port, socialDataFile) {
  const child = spawn(process.execPath, [path.join(ROOT, 'tools', 'serve-catalog.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), SOCIAL_DATA_FILE: socialDataFile },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d.toString()));
  child.stderr.on('data', (d) => (output += d.toString()));
  const started = Date.now();
  while (Date.now() - started < 8000) {
    if (output.includes('Сервер каталога Unity Launcher запущен')) return child;
    if (child.exitCode !== null) throw new Error(`Сервер завершился: ${output}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  child.kill();
  throw new Error(`Сервер не запустился: ${output}`);
}

test('Социальный API: друзья, заявки, чат, непрочитанные и права доступа', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ul-social-'));
  const dataFile = path.join(dir, 'social.json');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = await startServer(port, dataFile);
  try {
    // Статика каталога продолжает работать вместе с API
    const catalogRes = await new Promise((resolve, reject) => {
      http.get(`${base}/catalog.json`, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      }).on('error', reject);
    });
    assert.equal(catalogRes, 200);

    const A = { id: `a-${crypto.randomUUID()}`, token: crypto.randomBytes(24).toString('hex'), nick: 'Алиса' };
    const B = { id: `b-${crypto.randomUUID()}`, token: crypto.randomBytes(24).toString('hex'), nick: 'Борис' };
    const C = { id: `c-${crypto.randomUUID()}`, token: crypto.randomBytes(24).toString('hex'), nick: 'Гость' };

    const a1 = await postJson(base, 'sync', A);
    assert.equal(a1.status, 200);
    assert.equal(a1.json.online, true);
    assert.equal(a1.json.me.nick, 'Алиса');
    assert.match(a1.json.me.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.deepEqual(a1.json.friends, []);

    const b1 = await postJson(base, 'sync', B);
    assert.equal(b1.status, 200);
    const c1 = await postJson(base, 'sync', C);
    assert.equal(c1.status, 200);
    const codeA = a1.json.me.code;
    const codeB = b1.json.me.code;

    // Неверный токен
    const badToken = await postJson(base, 'sync', { ...A, token: 'f'.repeat(48) });
    assert.equal(badToken.status, 401);

    // A отправляет заявку B по коду
    const req = await postJson(base, 'friend-request', { ...A, code: codeB.toLowerCase() });
    assert.equal(req.status, 200);
    assert.equal(req.json.notice, 'sent');
    assert.equal(req.json.outgoing.length, 1);

    const b2 = await postJson(base, 'sync', B);
    assert.equal(b2.json.incoming.length, 1);
    assert.equal(b2.json.incoming[0].id, A.id);

    // B принимает заявку
    const acc = await postJson(base, 'friend-respond', { ...B, fromId: A.id, accept: true });
    assert.equal(acc.status, 200);
    assert.equal(acc.json.notice, 'accepted');
    assert.equal(acc.json.friends.length, 1);
    assert.equal(acc.json.friends[0].id, A.id);
    assert.equal(acc.json.friends[0].online, true);

    // A пишет B
    const m1 = await postJson(base, 'send', { ...A, friendId: B.id, text: 'Привет, Борис!' });
    assert.equal(m1.status, 200);
    assert.equal(m1.json.message.id, 1);
    assert.equal(m1.json.message.text, 'Привет, Борис!');

    const b3 = await postJson(base, 'sync', B);
    assert.equal(b3.json.unread[A.id], 1);

    const bMsgs = await postJson(base, 'messages', { ...B, friendId: A.id });
    assert.equal(bMsgs.status, 200);
    assert.equal(bMsgs.json.messages.length, 1);
    assert.equal(bMsgs.json.messages[0].from, A.id);
    assert.equal(bMsgs.json.unread[A.id], undefined);

    // B отвечает — у A появляется непрочитанное
    const m2 = await postJson(base, 'send', { ...B, friendId: A.id, text: 'Привет! Как дела?' });
    assert.equal(m2.json.message.id, 2);
    const aSync = await postJson(base, 'sync', A);
    assert.equal(aSync.json.unread[B.id], 1);
    const aMsgs = await postJson(base, 'messages', { ...A, friendId: B.id });
    assert.equal(aMsgs.json.messages.length, 2);
    assert.equal(aMsgs.json.messages[1].text, 'Привет! Как дела?');
    assert.equal((await postJson(base, 'sync', A)).json.unread[B.id], undefined);

    // Посторонний не может читать чужой чат и писать в него
    assert.equal((await postJson(base, 'messages', { ...C, friendId: A.id })).status, 403);
    assert.equal((await postJson(base, 'send', { ...C, friendId: B.id, text: 'взлом' })).status, 403);
    // Нельзя добавить себя или несуществующий код
    assert.equal((await postJson(base, 'friend-request', { ...A, code: codeA })).status, 400);
    assert.equal((await postJson(base, 'friend-request', { ...A, code: 'ZZZZ-ZZZZ' })).status, 404);
    // Пустое сообщение
    assert.equal((await postJson(base, 'send', { ...A, friendId: B.id, text: '   ' })).status, 400);

    // Взаимная заявка автоматически создаёт дружбу
    const cAddA = await postJson(base, 'friend-request', { ...C, code: codeA });
    assert.equal(cAddA.json.notice, 'sent');
    const aAddC = await postJson(base, 'friend-request', { ...A, code: c1.json.me.code });
    assert.equal(aAddC.status, 200);
    assert.equal(aAddC.json.notice, 'accepted');
    assert.ok(aAddC.json.friends.some((f) => f.id === C.id));

    // Удаление из друзей закрывает чат
    const removed = await postJson(base, 'friend-remove', { ...A, friendId: B.id });
    assert.equal(removed.status, 200);
    assert.ok(!removed.json.friends.some((f) => f.id === B.id));
    assert.equal((await postJson(base, 'send', { ...A, friendId: B.id, text: 'после удаления' })).status, 403);

    // Данные сохраняются на диск
    assert.equal(fs.existsSync(dataFile), true);
    const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    assert.ok(raw.users[A.id]);
    assert.ok(Array.isArray(raw.messages[[A.id, B.id].sort().join('|')]));
  } finally {
    server.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
