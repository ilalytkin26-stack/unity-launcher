#!/usr/bin/env node
'use strict';

/**
 * Полный релиз Unity Launcher:
 *   1. Собирает лаунчер (electron-builder --win dir).
 *   2. Упаковывает его в catalog-server/launcher/UnityLauncher-<version>-win-x64.zip (SHA-256).
 *   3. Пишет catalog-server/release.json — манифест для загрузчика и автообновлений.
 *   4. Пересобирает UnityLauncherBootstrap.exe с нужным адресом сервера.
 *   5. Обновляет каталог игр (npm run publish), если не указан --skip-games.
 *
 * Примеры:
 *   npm run release -- --base-url=https://games.example.com/unity/
 *   npm run release -- --version=1.1.0 --base-url=https://games.example.com/unity/ --skip-games
 *   npm run release -- --skip-build            (пересобрать только манифест и загрузчик)
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { createZip } = require('../src/main/archive');
const { sha256File, formatBytes } = require('../src/main/util');
const { buildBootstrapper, normalizeBaseUrl } = require('./build-bootstrapper');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const PACKAGE_PATH = path.join(PROJECT_ROOT, 'package.json');
const SERVER_DIR = path.join(PROJECT_ROOT, 'catalog-server');
const LAUNCHER_DIR = path.join(SERVER_DIR, 'launcher');
const RELEASE_PATH = path.join(SERVER_DIR, 'release.json');
const RELEASE_CONFIG_PATH = path.join(PROJECT_ROOT, 'resources', 'release-config.json');
const ENTRY = 'Unity Launcher.exe';

function parseArgs(argv) {
  const out = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq === -1) out[arg.slice(2)] = true;
    else out[arg.slice(2, eq)] = arg.slice(eq + 1);
  }
  return out;
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function bumpPatch(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version || '1.0.0'));
  if (!m) return '1.0.1';
  return `${Number(m[1])}.${Number(m[2])}.${Number(m[3]) + 1}`;
}

function resolveBaseUrl(args) {
  if (args['base-url']) return normalizeBaseUrl(args['base-url']);
  if (process.env.LAUNCHER_PUBLIC_URL) return normalizeBaseUrl(process.env.LAUNCHER_PUBLIC_URL);
  const cfg = readJson(RELEASE_CONFIG_PATH);
  if (cfg && cfg.publicBaseUrl) return normalizeBaseUrl(cfg.publicBaseUrl);
  return 'http://127.0.0.1:8765/';
}

function findElectronBuilderCli() {
  const pkgPath = require.resolve('electron-builder/package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin && pkg.bin['electron-builder'];
  const cli = path.resolve(path.dirname(pkgPath), bin || 'out/cli/cli.js');
  if (!fs.existsSync(cli)) throw new Error(`Не найден CLI electron-builder: ${cli}`);
  return cli;
}

function runStep(title, fn) {
  console.log(`\n=== ${title} ===`);
  return fn();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pkg = readJson(PACKAGE_PATH);
  const existingRelease = readJson(RELEASE_PATH);
  const publishedVersion = existingRelease && existingRelease.launcher ? existingRelease.launcher.version : null;

  let targetVersion = String(args.version || pkg.version).trim();
  if (!/^\d+\.\d+\.\d+([-.][0-9A-Za-z.-]+)?$/.test(targetVersion)) {
    throw new Error(`Некорректная версия «${targetVersion}». Используйте формат 1.2.3.`);
  }
  if (publishedVersion && publishedVersion === targetVersion && !args['allow-same-version']) {
    if (args.version) {
      throw new Error(`Версия ${targetVersion} уже опубликована в release.json. Укажите новую версию или запустите релиз без --version для авто-повышения.`);
    }
    targetVersion = bumpPatch(pkg.version);
    console.log(`Версия ${pkg.version} уже опубликована — автоматически повышаю до ${targetVersion}.`);
  }
  if (targetVersion !== pkg.version) {
    pkg.version = targetVersion;
    writeJson(PACKAGE_PATH, pkg);
  }

  const baseUrl = resolveBaseUrl(args);
  if (args['base-url']) writeJson(RELEASE_CONFIG_PATH, { publicBaseUrl: baseUrl });

  if (!args['skip-build']) {
    runStep('Сборка лаунчера (electron-builder --win dir)', () => {
      const cli = findElectronBuilderCli();
      const res = spawnSync(process.execPath, [cli, '--win', 'dir'], {
        cwd: PROJECT_ROOT,
        stdio: 'inherit',
        env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
      });
      if (res.status !== 0) throw new Error('electron-builder завершился с ошибкой.');
    });
  }

  const unpackedDir = path.join(PROJECT_ROOT, 'dist', 'win-unpacked');
  const entryPath = path.join(unpackedDir, ENTRY);
  if (!fs.existsSync(entryPath)) {
    throw new Error(`Не найден ${entryPath}. Сначала соберите лаунчер (без --skip-build).`);
  }

  const zipName = `UnityLauncher-${targetVersion}-win-x64.zip`;
  const zipPath = path.join(LAUNCHER_DIR, zipName);
  let zipInfo;

  await runStep('Упаковка лаунчера в ZIP', async () => {
    fs.mkdirSync(LAUNCHER_DIR, { recursive: true });
    // Удаляем старые архивы лаунчера, чтобы не копить гигабайты.
    for (const name of fs.readdirSync(LAUNCHER_DIR)) {
      if (/^UnityLauncher-.*-win-x64\.zip$/.test(name) && name !== zipName) {
        fs.rmSync(path.join(LAUNCHER_DIR, name), { force: true });
      }
    }
    if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
    const started = Date.now();
    await createZip(unpackedDir, zipPath, { onProgress: () => {} });
    const size = fs.statSync(zipPath).size;
    const sha256 = await sha256File(zipPath);
    zipInfo = { zipName, zipPath, size, sha256 };
    console.log(`  ${zipName}: ${formatBytes(size)} за ${((Date.now() - started) / 1000).toFixed(1)} с`);
    console.log(`  SHA-256: ${sha256}`);
  });

  runStep('Запись release.json', () => {
    const release = {
      schemaVersion: 1,
      publishedAt: new Date().toISOString(),
      baseUrl,
      catalog: 'catalog.json',
      launcher: {
        version: targetVersion,
        url: `launcher/${zipInfo.zipName}`,
        sha256: zipInfo.sha256,
        size: zipInfo.size,
        entry: ENTRY,
      },
    };
    writeJson(RELEASE_PATH, release);
    console.log(`  ${RELEASE_PATH}`);
  });

  if (!args['skip-bootstrapper']) {
    runStep('Сборка загрузчика под адрес сервера', () => {
      const result = buildBootstrapper({ baseUrl, silent: false });
      const hosted = path.join(LAUNCHER_DIR, 'UnityLauncherBootstrap.exe');
      fs.copyFileSync(result.output, hosted);
      console.log(`  Копия для скачивания: ${hosted}`);
    });
  }

  if (!args['skip-games']) {
    runStep('Обновление каталога игр', () => {
      const res = spawnSync(process.execPath, [path.join(__dirname, 'publish-catalog.js')], {
        cwd: PROJECT_ROOT,
        stdio: 'inherit',
      });
      if (res.status !== 0) throw new Error('Не удалось обновить каталог игр (publish-catalog.js).');
    });
  }

  console.log('\n=== Релиз готов ===');
  console.log(`  Версия лаунчера: ${targetVersion}`);
  console.log(`  Сервер обновлений: ${baseUrl}`);
  console.log(`  Манифест: ${RELEASE_PATH}`);
  console.log(`  Загрузчик: ${path.join(PROJECT_ROOT, 'dist', 'UnityLauncherBootstrap.exe')}`);
  console.log(`  Для раздачи друзьям: ${path.join(LAUNCHER_DIR, 'UnityLauncherBootstrap.exe')}`);
  console.log('\nЧто дальше:');
  console.log('  1. Выложите содержимое папки catalog-server на ваш сервер/хостинг.');
  console.log('  2. Убедитесь, что по адресу <baseUrl>release.json доступен манифест.');
  console.log('  3. Отправьте другу UnityLauncherBootstrap.exe — он сам скачает и установит лаунчер.');
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/)/i.test(baseUrl)) {
    console.log('\n  ВНИМАНИЕ: сейчас указан локальный адрес (http://127.0.0.1:8765/).');
    console.log('  Для друга в интернете пересоберите релиз с публичным URL:');
    console.log('    npm run release -- --base-url=https://ваш-домен/путь/');
  }
}

main().catch((err) => {
  console.error('\nОшибка релиза:', err.message || err);
  process.exitCode = 1;
});
