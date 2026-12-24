'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { Store } = require('../src/main/store');
const { createZip, findBuildRoot } = require('../src/main/archive');
const { downloadToFile, DownloadManager, parseContentRange } = require('../src/main/downloads');
const { sha256File } = require('../src/main/util');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 8000, label = 'условие') {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Таймаут ожидания: ${label}`);
}

function startRangeServer(data, { chunkSize = 0, chunkDelay = 0 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const rangeHeader = req.headers.range || null;
    requests.push({ url: req.url, range: rangeHeader });
    let start = 0;
    let end = data.length - 1;
    let status = 200;
    const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader || '');
    if (m) {
      start = Number(m[1]);
      end = m[2] === '' ? data.length - 1 : Math.min(Number(m[2]), data.length - 1);
      if (start > end || start >= data.length) {
        res.writeHead(416, { 'Content-Range': `bytes */${data.length}` });
        return res.end();
      }
      status = 206;
    }
    const chunk = data.subarray(start, end + 1);
    const headers = {
      'Content-Type': 'application/zip',
      'Content-Length': chunk.length,
      'Accept-Ranges': 'bytes',
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${data.length}`;
    res.writeHead(status, headers);
    if (!chunkSize) {
      res.end(chunk);
      return;
    }
    let pos = 0;
    const timer = setInterval(() => {
      if (pos >= chunk.length) {
        clearInterval(timer);
        res.end();
        return;
      }
      const part = chunk.subarray(pos, pos + chunkSize);
      pos += part.length;
      res.write(part);
    }, chunkDelay);
    res.on('close', () => clearInterval(timer));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        requests,
        url: `http://127.0.0.1:${server.address().port}/file.zip`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function makeFakeBuild(dir) {
  fs.mkdirSync(path.join(dir, 'Fake_Data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Fake.exe'), 'MZ fake exe');
  fs.writeFileSync(path.join(dir, 'UnityPlayer.dll'), 'fake unity player');
  fs.writeFileSync(path.join(dir, 'Fake_Data', 'globalgamemanagers'), 'data');
  fs.writeFileSync(path.join(dir, 'Fake_Data', 'level0'), crypto.randomBytes(60000));
}

test('parseContentRange разбирает корректный диапазон', () => {
  assert.deepEqual(parseContentRange('bytes 100-199/500'), { start: 100, end: 199, total: 500 });
  assert.equal(parseContentRange('nonsense'), null);
});

test('downloadToFile докачивает существующий .part с помощью Range', async () => {
  const root = tmpDir('ul-resume-');
  const data = crypto.randomBytes(180_000);
  const srv = await startRangeServer(data);
  try {
    const part = path.join(root, 'file.zip.part');
    const prefix = data.subarray(0, 70_000);
    fs.writeFileSync(part, prefix);
    const job = { received: 0, total: data.length, abortReason: null };
    const progress = [];
    await downloadToFile(srv.url, part, { job, onProgress: (j) => progress.push(j.received) });
    assert.equal(fs.readFileSync(part).equals(data), true);
    assert.equal(job.received, data.length);
    assert.equal(srv.requests.length, 1);
    assert.equal(srv.requests[0].range, 'bytes=70000-');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DownloadManager: полный цикл скачать → SHA-256 → распаковать → установить', async () => {
  const root = tmpDir('ul-flow-');
  const src = path.join(root, 'src');
  makeFakeBuild(src);
  const zipPath = path.join(root, 'fake-game-1.0.0.zip');
  await createZip(src, zipPath);
  const data = fs.readFileSync(zipPath);
  const sha256 = await sha256File(zipPath);
  const srv = await startRangeServer(data, { chunkSize: 32 * 1024, chunkDelay: 2 });
  try {
    const store = new Store(path.join(root, 'data', 'state.json'), () => ({
      schemaVersion: 1,
      settings: { catalogUrl: 'http://127.0.0.1:1/catalog.json', libraryDir: path.join(root, 'library'), scanRoots: [], keepArchives: false },
      installed: {},
      stats: {},
      downloads: {},
      ignoredPaths: [],
    }));
    store.load();
    const game = {
      id: 'fake-game',
      title: 'Fake Game',
      version: '1.0.0',
      executable: 'Fake.exe',
      download: { url: srv.url, sha256, size: data.length, installSize: 0 },
    };
    const phases = [];
    const toasts = [];
    const manager = new DownloadManager({
      store,
      getGame: (id) => (id === 'fake-game' ? game : null),
      getLibraryDir: () => store.data.settings.libraryDir,
      installGame: async (g, stagingDir) => {
        const build = await findBuildRoot(stagingDir);
        assert.ok(build);
        const target = path.join(store.data.settings.libraryDir, 'Fake Game');
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.rename(build.dir, target);
        const rec = { id: g.id, dir: target, executable: build.executable, version: g.version, source: 'download', sizeBytes: 0 };
        store.data.installed[g.id] = rec;
        return rec;
      },
      emitProgress: (job) => {
        if (job.phase && job.phase !== 'cancelled') phases.push(job.phase);
      },
      notifyToast: (t) => toasts.push(t),
      onChanged: () => {},
      isRunning: () => false,
    });

    manager.start('fake-game');
    await waitFor(() => store.data.installed['fake-game'] && !manager.jobs.has('fake-game'), 10000, 'установка fake-game');

    const inst = store.data.installed['fake-game'];
    assert.equal(inst.dir, path.join(store.data.settings.libraryDir, 'Fake Game'));
    assert.equal(fs.existsSync(path.join(inst.dir, 'Fake.exe')), true);
    assert.equal(fs.readFileSync(path.join(inst.dir, 'Fake_Data', 'level0')).equals(fs.readFileSync(path.join(src, 'Fake_Data', 'level0'))), true);
    assert.equal(fs.existsSync(path.join(root, 'data', 'downloads', 'fake-game-1.0.0.zip.part')), false);
    assert.ok(phases.includes('downloading'));
    assert.ok(phases.includes('verifying'));
    assert.ok(phases.includes('extracting'));
    assert.ok(phases.includes('installing'));
    assert.equal(toasts.at(-1).level, 'success');
    assert.equal(store.data.downloads['fake-game'], undefined);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DownloadManager: пауза сохраняет .part, продолжение докачивает и завершает установку', async () => {
  const root = tmpDir('ul-pause-');
  const src = path.join(root, 'src');
  fs.mkdirSync(path.join(src, 'Fake_Data'), { recursive: true });
  fs.writeFileSync(path.join(src, 'Fake.exe'), 'MZ fake exe');
  fs.writeFileSync(path.join(src, 'UnityPlayer.dll'), 'fake unity player');
  fs.writeFileSync(path.join(src, 'Fake_Data', 'globalgamemanagers'), 'data');
  fs.writeFileSync(path.join(src, 'Fake_Data', 'level0'), crypto.randomBytes(900_000));
  const zipPath = path.join(root, 'big-file.zip');
  await createZip(src, zipPath);
  const data = fs.readFileSync(zipPath);
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  const srv = await startRangeServer(data, { chunkSize: 16 * 1024, chunkDelay: 8 });
  try {
    const store = new Store(path.join(root, 'data', 'state.json'), () => ({
      schemaVersion: 1,
      settings: { catalogUrl: 'http://127.0.0.1:1/catalog.json', libraryDir: path.join(root, 'library'), scanRoots: [], keepArchives: false },
      installed: {},
      stats: {},
      downloads: {},
      ignoredPaths: [],
    }));
    store.load();
    const game = {
      id: 'big-file',
      title: 'Big File',
      version: '2.0.0',
      executable: 'Fake.exe',
      download: { url: srv.url, sha256, size: data.length, installSize: 0 },
    };
    let installed = false;
    const manager = new DownloadManager({
      store,
      getGame: (id) => (id === 'big-file' ? game : null),
      getLibraryDir: () => store.data.settings.libraryDir,
      installGame: async () => {
        installed = true;
        return { id: 'big-file' };
      },
      emitProgress: () => {},
      notifyToast: () => {},
      onChanged: () => {},
      isRunning: () => false,
    });

    manager.start('big-file');
    await waitFor(() => {
      const job = manager.jobs.get('big-file');
      return job && job.phase === 'downloading' && job.received > 80_000;
    }, 6000, 'начало загрузки');

    const paused = await manager.pause('big-file');
    assert.equal(paused.phase, 'paused');
    const jobAfterPause = manager.jobs.get('big-file');
    assert.equal(jobAfterPause.phase, 'paused');
    const partPath = path.join(root, 'data', 'downloads', 'big-file-2.0.0.zip.part');
    const partSize = fs.statSync(partPath).size;
    assert.ok(partSize > 0 && partSize < data.length, `размер .part после паузы: ${partSize}`);
    assert.equal(store.data.downloads['big-file'].phase, 'paused');
    assert.equal(installed, false);

    manager.resume('big-file');
    await waitFor(() => installed && !manager.jobs.has('big-file'), 8000, 'докачка после паузы');
    const ranges = srv.requests.map((r) => r.range).filter(Boolean);
    assert.ok(ranges.length >= 1, 'должен быть Range-запрос при докачке');
    assert.equal(fs.existsSync(partPath), false);
    assert.equal(installed, true);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DownloadManager: несовпадение SHA-256 переводит загрузку в ошибку и удаляет битый архив', async () => {
  const root = tmpDir('ul-sha-');
  const data = crypto.randomBytes(120_000);
  const srv = await startRangeServer(data);
  try {
    const store = new Store(path.join(root, 'data', 'state.json'), () => ({
      schemaVersion: 1,
      settings: { catalogUrl: 'http://127.0.0.1:1/catalog.json', libraryDir: path.join(root, 'library'), scanRoots: [], keepArchives: false },
      installed: {},
      stats: {},
      downloads: {},
      ignoredPaths: [],
    }));
    store.load();
    const game = {
      id: 'broken',
      title: 'Broken',
      version: '1.0.0',
      executable: 'Broken.exe',
      download: { url: srv.url, sha256: 'f'.repeat(64), size: data.length, installSize: 0 },
    };
    let installCalled = false;
    const toasts = [];
    const manager = new DownloadManager({
      store,
      getGame: (id) => (id === 'broken' ? game : null),
      getLibraryDir: () => store.data.settings.libraryDir,
      installGame: async () => {
        installCalled = true;
      },
      emitProgress: () => {},
      notifyToast: (t) => toasts.push(t),
      onChanged: () => {},
      isRunning: () => false,
    });
    manager.start('broken');
    await waitFor(() => {
      const job = manager.jobs.get('broken');
      return job && job.phase === 'error';
    }, 6000, 'ошибка SHA-256');
    const job = manager.jobs.get('broken');
    assert.match(job.error, /Контрольная сумма/);
    assert.equal(installCalled, false);
    assert.equal(fs.existsSync(path.join(root, 'data', 'downloads', 'broken-1.0.0.zip.part')), false);
    assert.equal(store.data.downloads.broken.phase, 'error');
    assert.equal(toasts.at(-1).level, 'error');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
