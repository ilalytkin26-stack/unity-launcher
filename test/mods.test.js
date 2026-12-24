'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { Store } = require('../src/main/store');
const { createZip } = require('../src/main/archive');
const { ModManager } = require('../src/main/mods');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Таймаут ожидания');
}

function startFileServer(files) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    const data = files[req.url];
    if (!data) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': data.length, 'Accept-Ranges': 'bytes' });
    res.end(data);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({ server, base, requests, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

async function makeMod(root, name, files) {
  const src = path.join(root, `src-${name}`);
  fs.rmSync(src, { recursive: true, force: true });
  fs.mkdirSync(src, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    fs.writeFileSync(path.join(src, rel), content);
  }
  const zipPath = path.join(root, `${name}.zip`);
  await createZip(src, zipPath);
  const buf = fs.readFileSync(zipPath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { buf, sha256, size: buf.length };
}

test('ModManager: установка, обновление и удаление мода', async () => {
  const root = tmpDir('ul-mod-');
  const gameDir = path.join(root, 'library', 'FakeGame');
  fs.mkdirSync(path.join(gameDir, 'Fake_Data'), { recursive: true });
  fs.writeFileSync(path.join(gameDir, 'Fake.exe'), 'MZ');
  fs.writeFileSync(path.join(gameDir, 'Fake_Data', 'globalgamemanagers'), 'x');

  const modV1 = await makeMod(root, 'mod-v1', { 'theme.json': '{"v":1}', 'README.txt': 'old' });
  const modV2 = await makeMod(root, 'mod-v2', { 'theme.json': '{"v":2}', 'extra.txt': 'new' });
  const files = { '/mod-v1.zip': modV1.buf, '/mod-v2.zip': modV2.buf };
  const srv = await startFileServer(files);
  const trashDir = path.join(root, 'trash');

  try {
    const store = new Store(path.join(root, 'data', 'state.json'), () => ({
      schemaVersion: 1,
      settings: { catalogUrl: 'http://127.0.0.1:1/catalog.json', libraryDir: path.join(root, 'library'), scanRoots: [], keepArchives: false },
      installed: { 'fake-game': { id: 'fake-game', dir: gameDir, executable: 'Fake.exe', version: '1.0.0', source: 'download', sizeBytes: 1000 } },
      stats: {},
      downloads: {},
      ignoredPaths: [],
    }));
    store.load();

    const makeGame = (download) => ({
      id: 'fake-game',
      title: 'Fake Game',
      version: '1.0.0',
      executable: 'Fake.exe',
      mods: [
        {
          id: 'cool-mod',
          title: 'Cool Mod',
          description: 'Test mod',
          version: download.version,
          author: 'tester',
          target: 'Mods/cool-mod',
          download: { url: `${srv.base}${download.path}`, sha256: download.sha256, size: download.size, installSize: 0 },
        },
      ],
    });

    let game = makeGame({ version: '1.0.0', path: '/mod-v1.zip', sha256: modV1.sha256, size: modV1.size });
    const phases = [];
    const toasts = [];
    const manager = new ModManager({
      store,
      getGame: (id) => (id === 'fake-game' ? game : null),
      emitProgress: (job) => {
        if (job.phase && job.phase !== 'done') phases.push(job.phase);
      },
      notifyToast: (t) => toasts.push(t),
      onChanged: () => {},
      isRunning: () => false,
      trashItem: async (p) => {
        fs.mkdirSync(trashDir, { recursive: true });
        await fs.promises.rename(p, path.join(trashDir, `${path.basename(p)}-${Date.now()}`));
      },
    });

    const rec = await manager.install('fake-game', 'cool-mod');
    const target = path.join(gameDir, 'Mods', 'cool-mod');
    assert.equal(rec.version, '1.0.0');
    assert.equal(rec.dir, target);
    assert.equal(fs.readFileSync(path.join(target, 'theme.json'), 'utf8'), '{"v":1}');
    assert.equal(store.data.installed['fake-game'].mods['cool-mod'].version, '1.0.0');
    assert.ok(store.data.installed['fake-game'].sizeBytes > 1000);
    assert.ok(phases.includes('downloading'));
    assert.ok(phases.includes('verifying'));
    assert.ok(phases.includes('extracting'));
    assert.ok(phases.includes('installing'));
    assert.equal(toasts.at(-1).level, 'success');
    assert.equal(manager.getJobs()['fake-game:cool-mod'], undefined);

    // Обновление мода v2 заменяет папку мода целиком
    game = makeGame({ version: '1.1.0', path: '/mod-v2.zip', sha256: modV2.sha256, size: modV2.size });
    const rec2 = await manager.install('fake-game', 'cool-mod');
    assert.equal(rec2.version, '1.1.0');
    assert.equal(fs.readFileSync(path.join(target, 'theme.json'), 'utf8'), '{"v":2}');
    assert.equal(fs.existsSync(path.join(target, 'extra.txt')), true);
    assert.equal(fs.existsSync(path.join(target, 'README.txt')), false);
    const leftovers = fs.readdirSync(path.join(gameDir, 'Mods')).filter((n) => n.includes('.old-'));
    assert.equal(leftovers.length, 0, 'резервная копия старого мода должна удаляться');

    // Удаление мода
    await manager.uninstall('fake-game', 'cool-mod');
    assert.equal(fs.existsSync(target), false);
    assert.equal(store.data.installed['fake-game'].mods['cool-mod'], undefined);
    assert.ok(fs.readdirSync(trashDir).length >= 1);
    assert.equal(store.data.installed['fake-game'].sizeBytes, 1000);
    assert.equal(fs.existsSync(path.join(gameDir, '.mod-staging')), false);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ModManager: запрещает установку при запущенной игре и опасный target', async () => {
  const root = tmpDir('ul-mod-sec-');
  const gameDir = path.join(root, 'game');
  fs.mkdirSync(gameDir, { recursive: true });
  const mod = await makeMod(root, 'm', { 'a.txt': 'a' });
  const srv = await startFileServer({ '/m.zip': mod.buf });
  try {
    const store = new Store(path.join(root, 'state.json'), () => ({
      schemaVersion: 1,
      settings: { catalogUrl: 'http://127.0.0.1:1/catalog.json', libraryDir: root, scanRoots: [], keepArchives: false },
      installed: { g: { id: 'g', dir: gameDir, executable: 'G.exe', version: '1', source: 'download', sizeBytes: 0 } },
      stats: {},
      downloads: {},
      ignoredPaths: [],
    }));
    store.load();
    let running = true;
    let game = {
      id: 'g',
      mods: [{ id: 'm', title: 'M', version: '1.0.0', target: '../evil', download: { url: `${srv.base}/m.zip`, sha256: mod.sha256, size: mod.size, installSize: 0 } }],
    };
    const manager = new ModManager({
      store,
      getGame: () => game,
      emitProgress: () => {},
      notifyToast: () => {},
      onChanged: () => {},
      isRunning: () => running,
      trashItem: async () => {},
    });
    await assert.rejects(() => manager.install('g', 'm'), /Игра запущена/);
    running = false;
    await assert.rejects(() => manager.install('g', 'm'), /недопустимую папку/);
    assert.equal(fs.existsSync(path.join(root, 'evil')), false);
    assert.equal(manager.getJobs()['g:m'], undefined);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
