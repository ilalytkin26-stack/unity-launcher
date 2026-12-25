'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EmbeddedSocialHost } = require('../src/main/social-host');
const { SocialService } = require('../src/main/social');
const { normalizeFriendServerAddress } = require('../src/main/social-address');

function makeStore(dir, extra = {}) {
  return {
    dir,
    data: { settings: {}, installed: {}, ...extra },
    save() {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(this.data), 'utf8');
    },
  };
}

function makeClient(dir, getServerUrl) {
  const store = makeStore(dir);
  return { store, service: new SocialService({ store, getCatalogUrl: () => 'https://example.invalid/catalog.json', getServerUrl }) };
}

test('normalizeFriendServerAddress: адрес друга из туннеля, прямой IP или полный API', () => {
  assert.equal(normalizeFriendServerAddress('abcd.run.pinggy-free.link:12345'), 'http://abcd.run.pinggy-free.link:12345/api/social/');
  assert.equal(normalizeFriendServerAddress('tcp://abcd.run.pinggy-free.link:12345'), 'http://abcd.run.pinggy-free.link:12345/api/social/');
  assert.equal(normalizeFriendServerAddress(' 26.106.69.17:47800 '), 'http://26.106.69.17:47800/api/social/');
  assert.equal(normalizeFriendServerAddress('http://127.0.0.1:47800'), 'http://127.0.0.1:47800/api/social/');
  assert.equal(normalizeFriendServerAddress('http://127.0.0.1:47800/api/social'), 'http://127.0.0.1:47800/api/social/');
  assert.equal(normalizeFriendServerAddress('https://friends.example.com/api/social/'), 'https://friends.example.com/api/social/');
  assert.equal(normalizeFriendServerAddress('https://friends.example.com'), 'https://friends.example.com:443/api/social/');
  assert.throws(() => normalizeFriendServerAddress(''), /Введите адрес/);
  assert.throws(() => normalizeFriendServerAddress('плохой адрес'), /Некорректный адрес/);
});

test('Встроенный сервер друзей: хост и друг через SocialService, заявка и чат', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ul-social-host-'));
  const hostDir = path.join(root, 'host');
  const hostStore = makeStore(hostDir);
  const host = new EmbeddedSocialHost({ store: hostStore, tunnel: false, onUpdate: () => {} });
  try {
    const started = await host.start();
    assert.equal(started.running, true);
    assert.ok(started.port >= 47800 && started.port <= 47819);
    assert.equal(started.tunnel.status, 'off');
    assert.equal(typeof started.localUrl, 'string');

    // /health отвечает, локальный API доступен
    const health = await new Promise((resolve, reject) => {
      require('http')
        .get(`${started.localUrl}/health`, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        })
        .on('error', reject);
    });
    assert.equal(health, 200);

    // Хост: его SocialService сам находит локальный API запущенного сервера
    const hostClient = makeClient(path.join(root, 'host-profile'), () => host.getLocalApiUrl()).service;
    // Друг: подключается по адресу сервера хоста (как после ввода адреса в лаунчере)
    const joinUrl = normalizeFriendServerAddress(`127.0.0.1:${started.port}`);
    const friendClient = makeClient(path.join(root, 'friend-profile'), () => joinUrl).service;

    const hostMe = await hostClient.sync();
    assert.equal(hostMe.online, true);
    assert.match(hostMe.me.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    const friendMe = await friendClient.sync();
    assert.equal(friendMe.online, true);

    const requested = await friendClient.addFriend(hostMe.me.code);
    assert.equal(requested.notice, 'sent');

    const hostSync = await hostClient.sync();
    assert.equal(hostSync.incoming.length, 1);
    assert.equal(hostSync.incoming[0].code, friendMe.me.code);

    const accepted = await hostClient.respondFriend(friendMe.me.id, true);
    assert.equal(accepted.notice, 'accepted');
    assert.equal(accepted.friends.length, 1);
    assert.equal(accepted.friends[0].nick, friendMe.me.nick);

    const sent = await friendClient.sendMessage(hostMe.me.id, 'Привет с сервера друга!');
    assert.equal(sent.message.text, 'Привет с сервера друга!');

    const hostAfter = await hostClient.sync();
    assert.equal(hostAfter.unread[friendMe.me.id], 1);

    const thread = await hostClient.getMessages(friendMe.me.id);
    assert.equal(thread.messages.length, 1);
    assert.equal(thread.messages[0].text, 'Привет с сервера друга!');

    const reply = await hostClient.sendMessage(friendMe.me.id, 'Привет! Всё работает.');
    assert.equal(reply.message.text, 'Привет! Всё работает.');
    const friendThread = await friendClient.getMessages(hostMe.me.id);
    assert.deepEqual(
      friendThread.messages.map((m) => m.text),
      ['Привет с сервера друга!', 'Привет! Всё работает.']
    );

    // Данные лежат в профиле хоста
    assert.equal(fs.existsSync(path.join(hostDir, 'social-host-data.json')), true);

    // После остановки хоста друг получает понятную ошибку офлайн
    host.stop();
    assert.equal(host.isRunning(), false);
    const offline = await friendClient.sync();
    assert.equal(offline.online, false);
    assert.ok(offline.error);
  } finally {
    host.shutdownSync();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Встроенный сервер друзей: занятый порт сдвигается на следующий', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ul-social-host-port-'));
  const first = new EmbeddedSocialHost({ store: makeStore(path.join(root, 'a')), tunnel: false, onUpdate: () => {} });
  const second = new EmbeddedSocialHost({ store: makeStore(path.join(root, 'b')), tunnel: false, onUpdate: () => {} });
  try {
    const a = await first.start();
    const b = await second.start();
    assert.notEqual(a.port, b.port);
    assert.equal(b.running, true);
  } finally {
    first.shutdownSync();
    second.shutdownSync();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
