#!/usr/bin/env node
'use strict';

/**
 * Интеграционный тест загрузчика и автообновления лаунчера.
 * Требует собранные dist/UnityLauncherBootstrap.exe и catalog-server/launcher/UnityLauncher-*-win-x64.zip
 * (создаются командой: npm run release).
 *
 *   node tools/test-bootstrap.js
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TEST_DIR = path.join(ROOT, '.bootstrap-test');
const INSTALL_DIR = path.join(TEST_DIR, 'install');
const PROFILE_DIR = path.join(TEST_DIR, 'profile');
const SMOKE_DIR = path.join(TEST_DIR, 'smoke');
const BOOTSTRAPPER = path.join(ROOT, 'dist', 'UnityLauncherBootstrap.exe');
const LAUNCHER_DIR = path.join(ROOT, 'catalog-server', 'launcher');
const SERVER_DIR = path.join(ROOT, 'catalog-server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findLauncherZip() {
  const files = fs.readdirSync(LAUNCHER_DIR).filter((f) => /^UnityLauncher-.*-win-x64\.zip$/.test(f));
  if (files.length === 0) throw new Error('Не найден ZIP лаунчера. Выполните: npm run release');
  return path.join(LAUNCHER_DIR, files[0]);
}

function startTestServer(zipPath, releaseInfo) {
  const mime = { '.json': 'application/json; charset=utf-8', '.zip': 'application/zip', '.svg': 'image/svg+xml' };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === '/release.json') {
      const base = `http://127.0.0.1:${server.address().port}/`;
      const manifest = {
        schemaVersion: 1,
        publishedAt: new Date().toISOString(),
        baseUrl: base,
        catalog: 'catalog.json',
        launcher: {
          version: releaseInfo.version,
          url: 'launcher.zip',
          sha256: releaseInfo.sha256,
          size: releaseInfo.size,
          entry: 'Unity Launcher.exe',
        },
      };
      const body = Buffer.from(JSON.stringify(manifest), 'utf8');
      res.writeHead(200, { 'Content-Type': mime['.json'], 'Content-Length': body.length, 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }
    let filePath = null;
    if (pathname === '/launcher.zip') filePath = zipPath;
    else if (pathname === '/catalog.json') filePath = path.join(SERVER_DIR, 'catalog.json');
    else if (pathname.startsWith('/covers/')) filePath = path.join(SERVER_DIR, 'covers', path.basename(pathname));
    else if (pathname.startsWith('/games/')) filePath = path.join(SERVER_DIR, 'games', path.basename(pathname));
    else if (pathname.startsWith('/mods/')) {
      const modPath = pathname.slice('/mods/'.length).split('/').filter(Boolean);
      if (modPath.length === 2) filePath = path.join(SERVER_DIR, 'mods', modPath[0], path.basename(modPath[1]));
    }
    if (!filePath || !fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': mime['.json'] });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    const stat = fs.statSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': mime[ext] || 'application/octet-stream', 'Content-Length': stat.size });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}/` }));
  });
}

async function waitFor(predicate, timeoutMs, label) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await sleep(120);
  }
  throw new Error(`Таймаут ожидания: ${label}`);
}

function readSmokeSummary(dir = SMOKE_DIR) {
  const file = path.join(dir, 'summary.json');
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(INSTALL_DIR, 'config.json'), 'utf8'));
  } catch {
    return null;
  }
}

function dumpLogs() {
  try {
    const log = path.join(INSTALL_DIR, 'logs', 'bootstrap.log');
    if (fs.existsSync(log)) {
      console.error('--- bootstrap.log ---');
      console.error(fs.readFileSync(log, 'utf8').split('\n').slice(-30).join('\n'));
    }
    const smokeLog = readSmokeSummary();
    if (smokeLog) console.error('--- smoke summary ---\n' + JSON.stringify(smokeLog, null, 2).slice(0, 3000));
  } catch {
    /* ignore */
  }
}

async function main() {
  if (!fs.existsSync(BOOTSTRAPPER)) throw new Error('Не найден dist/UnityLauncherBootstrap.exe. Выполните: npm run release');
  const zipPath = findLauncherZip();
  const crypto = require('crypto');
  const zipBuf = fs.readFileSync(zipPath);
  const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');
  const releaseInfo = { version: '9.9.8', sha256, size: zipBuf.length };

  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const srv = await startTestServer(zipPath, releaseInfo);

  const env = {
    ...process.env,
    UNITY_LAUNCHER_BASE_URL: srv.baseUrl,
    UNITY_LAUNCHER_INSTALL_DIR: INSTALL_DIR,
    UNITY_LAUNCHER_NO_SHORTCUTS: '1',
    UNITY_LAUNCHER_EXTRA_ARGS: '--smoke-test',
    LAUNCHER_ISOLATED: '1',
    LAUNCHER_PROFILE_DIR: PROFILE_DIR,
    LAUNCHER_CATALOG_URL: `${srv.baseUrl}catalog.json`,
    SMOKE_SCENARIO: 'visual',
    SMOKE_OUT: SMOKE_DIR,
  };

  const launchBootstrapper = (runEnv = env) =>
    new Promise((resolve, reject) => {
      // Важно: spawn (не spawnSync), иначе event loop Node заблокируется и тестовый HTTP-сервер не ответит.
      const child = spawn(BOOTSTRAPPER, [], { env: runEnv, windowsHide: false, stdio: 'ignore' });
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        reject(new Error('Загрузчик не завершился за 90 секунд'));
      }, 90000);
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`Загрузчик завершился с кодом ${code}`));
      });
    });

  const waitSmoke = async (label, dir = SMOKE_DIR) => {
    const summary = await waitFor(() => {
      const s = readSmokeSummary(dir);
      return s && typeof s.ok === 'boolean' ? s : null;
    }, 60000, label);
    if (!summary.ok) throw new Error(`Smoke-тест лаунчера не прошёл (${label}): ${JSON.stringify(summary.errors || summary.fatal)}`);
    await sleep(1000);
    return summary;
  };

  const freePort = () =>
    new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.on('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const port = probe.address().port;
        probe.close(() => resolve(port));
      });
    });

  const httpStatus = (url) =>
    new Promise((resolve) => {
      const req = http.get(url, { timeout: 1500 }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(0));
    });

  const killPort = (port) => {
    try {
      execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }`,
        ],
        { stdio: 'ignore' }
      );
    } catch {
      /* ignore */
    }
  };

  try {
    console.log('1. Первая установка через загрузчик (v9.9.8)…');
    let started = Date.now();
    await launchBootstrapper();
    await waitSmoke('первая установка');
    const config1 = readConfig();
    if (!config1 || config1.launcherVersion !== '9.9.8') throw new Error(`Неверный config.json после установки: ${JSON.stringify(config1)}`);
    if (!fs.existsSync(path.join(INSTALL_DIR, 'versions', '9.9.8', 'Unity Launcher.exe'))) throw new Error('Лаунчер не распакован в versions/9.9.8');
    if (!fs.existsSync(path.join(INSTALL_DIR, 'UnityLauncherBootstrap.exe'))) throw new Error('Загрузчик не скопирован в папку установки');
    console.log(`   OK: установлен лаунчер 9.9.8 и запущен (${((Date.now() - started) / 1000).toFixed(1)} с)`);

    console.log('2. Автообновление лаунчера до v9.9.9…');
    fs.rmSync(SMOKE_DIR, { recursive: true, force: true });
    releaseInfo.version = '9.9.9';
    started = Date.now();
    await launchBootstrapper();
    await waitSmoke('автообновление');
    const config2 = readConfig();
    if (!config2 || config2.launcherVersion !== '9.9.9') throw new Error(`Лаунчер не обновился: ${JSON.stringify(config2)}`);
    if (!fs.existsSync(path.join(INSTALL_DIR, 'versions', '9.9.9', 'Unity Launcher.exe'))) throw new Error('Нет versions/9.9.9 после обновления');
    if (fs.existsSync(path.join(INSTALL_DIR, 'versions', '9.9.8'))) throw new Error('Старая версия 9.9.8 не удалена после обновления');
    console.log(`   OK: лаунчер обновлён до 9.9.9, старая версия удалена (${((Date.now() - started) / 1000).toFixed(1)} с)`);

    console.log('3. Повторный запуск без обновления (сервер недоступен → офлайн-запуск установленной версии)…');
    await new Promise((resolve) => srv.server.close(resolve));
    fs.rmSync(SMOKE_DIR, { recursive: true, force: true });
    started = Date.now();
    await launchBootstrapper();
    await waitSmoke('офлайн-запуск');
    const config3 = readConfig();
    if (!config3 || config3.launcherVersion !== '9.9.9') throw new Error('Офлайн-запуск повредил config.json');
    console.log(`   OK: при недоступном сервере запущена установленная версия 9.9.9 (${((Date.now() - started) / 1000).toFixed(1)} с)`);

    const log = fs.readFileSync(path.join(INSTALL_DIR, 'logs', 'bootstrap.log'), 'utf8');
    if (!/Launching installed version 9\.9\.9/.test(log)) throw new Error('В логе загрузчика нет записи об офлайн-запуске');
    console.log(`   OK: при недоступном сервере запущена установленная версия 9.9.9 (${((Date.now() - started) / 1000).toFixed(1)} с)`);

    // --- Локальный режим: сервер выключен, рядом с загрузчиком лежит dist/win-unpacked ---
    const pkgVersion = require('../package.json').version;
    const localPort = await freePort();
    const localBase = `http://127.0.0.1:${localPort}/`;
    const localInstallDir = path.join(TEST_DIR, 'install-local');
    const localSmokeDir = path.join(TEST_DIR, 'smoke-local');
    const envLocal = {
      ...process.env,
      UNITY_LAUNCHER_BASE_URL: localBase,
      UNITY_LAUNCHER_INSTALL_DIR: localInstallDir,
      UNITY_LAUNCHER_NO_SHORTCUTS: '1',
      UNITY_LAUNCHER_EXTRA_ARGS: '--smoke-test',
      LAUNCHER_ISOLATED: '1',
      LAUNCHER_PROFILE_DIR: path.join(TEST_DIR, 'profile-local'),
      LAUNCHER_CATALOG_URL: `${localBase}catalog.json`,
      SMOKE_SCENARIO: 'visual',
      SMOKE_OUT: localSmokeDir,
      PORT: String(localPort),
      SOCIAL_DATA_FILE: path.join(TEST_DIR, 'social-local.json'),
    };
    delete envLocal.UNITY_LAUNCHER_NO_LAUNCH;

    try {
      console.log('4. Локальный режим без сервера: установка из локальной сборки рядом с загрузчиком…');
      fs.rmSync(localInstallDir, { recursive: true, force: true });
      fs.rmSync(localSmokeDir, { recursive: true, force: true });
      started = Date.now();
      await launchBootstrapper(envLocal);
      await waitSmoke('локальная установка без сервера', localSmokeDir);
      const localConfig = JSON.parse(fs.readFileSync(path.join(localInstallDir, 'config.json'), 'utf8'));
      if (localConfig.launcherVersion !== pkgVersion) throw new Error(`Локальная версия не совпала: ${JSON.stringify(localConfig)}`);
      if (!localConfig.localServerScript || !fs.existsSync(localConfig.localServerScript)) throw new Error('В config.json не сохранён путь к локальному серверу');
      if (!fs.existsSync(path.join(localInstallDir, 'versions', pkgVersion, 'Unity Launcher.exe'))) throw new Error('Локальная сборка не установлена в versions');
      console.log(`   OK: без сервера установлена локальная сборка ${pkgVersion} и запущена (${((Date.now() - started) / 1000).toFixed(1)} с)`);

      console.log('5. Повторный запуск: автозапуск локального сервера и сохранение настроек…');
      if ((await httpStatus(`${localBase}release.json`)) === 200) throw new Error('Тестовый порт неожиданно занят сервером');
      fs.rmSync(localSmokeDir, { recursive: true, force: true });
      started = Date.now();
      await launchBootstrapper(envLocal);
      await waitSmoke('автозапуск локального сервера', localSmokeDir);
      const status = await httpStatus(`${localBase}release.json`);
      if (status !== 200) throw new Error(`Локальный сервер не поднялся автоматически (HTTP ${status})`);
      const localConfig2 = JSON.parse(fs.readFileSync(path.join(localInstallDir, 'config.json'), 'utf8'));
      if (!localConfig2.localServerScript || localConfig2.launcherVersion !== pkgVersion) {
        throw new Error(`После онлайн-запуска потеряны локальные настройки: ${JSON.stringify(localConfig2)}`);
      }
      const localLog = fs.readFileSync(path.join(localInstallDir, 'logs', 'bootstrap.log'), 'utf8');
      if (!/Started local catalog server/.test(localLog)) throw new Error('В логе нет записи об автозапуске локального сервера');
      console.log(`   OK: сервер запущен автоматически, лаунчер открыт с онлайн-каталогом (${((Date.now() - started) / 1000).toFixed(1)} с)`);

      console.log('6. Онлайн-обновление локальной установки сохраняет localServerScript и локальный адрес каталога…');
      releaseInfo.version = '9.9.10';
      const srv2 = await startTestServer(zipPath, releaseInfo);
      try {
        fs.rmSync(localSmokeDir, { recursive: true, force: true });
        started = Date.now();
        await launchBootstrapper({ ...envLocal, UNITY_LAUNCHER_BASE_URL: srv2.baseUrl });
        await waitSmoke('онлайн-обновление локальной установки', localSmokeDir);
        const cfg6 = JSON.parse(fs.readFileSync(path.join(localInstallDir, 'config.json'), 'utf8'));
        if (cfg6.launcherVersion !== '9.9.10') throw new Error(`Локальная установка не обновилась до 9.9.10: ${JSON.stringify(cfg6)}`);
        if (!cfg6.localServerScript || !fs.existsSync(cfg6.localServerScript)) throw new Error('localServerScript потерян при онлайн-обновлении');
        if (!String(cfg6.catalogUrl).includes(`:${localPort}/`)) throw new Error(`Локальный адрес каталога потерян при онлайн-обновлении: ${cfg6.catalogUrl}`);
        if (fs.existsSync(path.join(localInstallDir, 'versions', pkgVersion))) throw new Error('Старая версия не удалена после онлайн-обновления');
        console.log(`   OK: версия 9.9.10 установлена, localServerScript и локальный каталог сохранены (${((Date.now() - started) / 1000).toFixed(1)} с)`);
      } finally {
        await new Promise((resolve) => srv2.server.close(resolve));
      }
    } finally {
      killPort(localPort);
    }

    console.log('\nИТОГ: загрузчик, установка, автообновление, офлайн-запуск и локальный режим работают.');
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  } catch (err) {
    dumpLogs();
    throw err;
  } finally {
    try { srv.server.close(); } catch { /* уже закрыт */ }
  }
}

main().catch((err) => {
  console.error('\nОШИБКА ТЕСТА ЗАГРУЗЧИКА:', err.message || err);
  process.exitCode = 1;
});
