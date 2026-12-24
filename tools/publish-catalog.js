#!/usr/bin/env node
'use strict';

/**
 * Публикация Unity-игр в каталог для скачивания.
 *
 *   node tools/publish-catalog.js                — упаковать всё, что ещё не упаковано
 *   node tools/publish-catalog.js --force        — пересобрать все архивы
 *   node tools/publish-catalog.js --only=arena-duo,chaos-cards --force
 *
 * Результат: catalog-server/catalog.json, catalog-server/games/*.zip, catalog-server/covers/*
 * и resources/fallback-catalog.json для офлайн-режима лаунчера.
 */

const fs = require('fs');
const path = require('path');
const { createZip } = require('../src/main/archive');
const { inspectUnityBuild } = require('../src/main/library');
const { sha256File, getDirSize, formatBytes } = require('../src/main/util');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const WORKSPACE_ROOT = path.resolve(PROJECT_ROOT, '..');
const SOURCE_PATH = path.join(PROJECT_ROOT, 'resources', 'catalog-source.json');
const FALLBACK_PATH = path.join(PROJECT_ROOT, 'resources', 'fallback-catalog.json');
const COVERS_SRC = path.join(PROJECT_ROOT, 'src', 'renderer', 'assets', 'covers');
const SERVER_DIR = path.join(PROJECT_ROOT, 'catalog-server');
const GAMES_DIR = path.join(SERVER_DIR, 'games');
const MODS_DIR = path.join(SERVER_DIR, 'mods');
const COVERS_DIR = path.join(SERVER_DIR, 'covers');

async function publishMods(game, previousGame, opts) {
  const modsOut = [];
  const prevMods = new Map(((previousGame && previousGame.mods) || []).map((m) => [m.id, m]));
  const gameModsDir = path.join(MODS_DIR, game.id);
  fs.mkdirSync(gameModsDir, { recursive: true });
  const wanted = new Set();

  for (const mod of game.mods || []) {
    const id = String(mod.id || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,48}$/.test(id)) throw new Error(`Некорректный id мода: ${mod.id}`);
    const version = String(mod.version || '1.0.0').trim();
    const filename = `${id}-${version}.zip`;
    const zipPath = path.join(gameModsDir, filename);
    let sourceDir = null;
    if (mod.sourceDir) {
      const candidates = [path.resolve(PROJECT_ROOT, mod.sourceDir), path.resolve(WORKSPACE_ROOT, mod.sourceDir)];
      sourceDir = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isDirectory()) || null;
      if (!sourceDir) throw new Error(`Не найдена папка мода ${mod.sourceDir} для ${game.id}/${id}`);
    }

    if (sourceDir && (opts.force || !fs.existsSync(zipPath))) {
      await createZip(sourceDir, zipPath);
      console.log(`    → мод ${game.id}/${id}: архив ${filename} создан`);
    }

    if (!fs.existsSync(zipPath)) {
      const prev = prevMods.get(id);
      if (prev && prev.download) {
        modsOut.push(prev);
        wanted.add(path.basename(prev.download.url));
        console.log(`    • мод ${game.id}/${id}: оставлен прежний архив`);
        continue;
      }
      throw new Error(`Не найден архив мода ${game.id}/${id}. Укажите sourceDir или пересоберите с --force.`);
    }

    const size = fs.statSync(zipPath).size;
    const sha256 = await sha256File(zipPath);
    const prev = prevMods.get(id);
    let installSize = size;
    if (sourceDir) installSize = await getDirSize(sourceDir);
    else if (prev && prev.download && prev.download.installSize) installSize = prev.download.installSize;
    wanted.add(filename);
    modsOut.push({
      id,
      title: mod.title || id,
      description: mod.description || '',
      version,
      author: mod.author || '',
      target: mod.target || `Mods/${id}`,
      download: {
        url: `mods/${game.id}/${filename}`,
        sha256,
        size,
        installSize,
        format: 'zip',
      },
    });
    console.log(`    + мод ${id} v${version}: ${formatBytes(size)}, sha256 ${sha256.slice(0, 10)}…`);
  }

  for (const name of fs.readdirSync(gameModsDir)) {
    if (name.endsWith('.zip') && !wanted.has(name)) {
      try { fs.rmSync(path.join(gameModsDir, name), { force: true }); } catch { /* ignore */ }
    }
  }
  return modsOut;
}

function parseArgs(argv) {
  const opts = { force: false, only: null };
  for (const arg of argv) {
    if (arg === '--force' || arg === '-f') opts.force = true;
    else if (arg.startsWith('--only=')) {
      opts.only = new Set(
        arg
          .slice('--only='.length)
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      );
    }
  }
  return opts;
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

function stripPrivate(game) {
  const { sourceDir, ...rest } = game;
  return rest;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const source = readJson(SOURCE_PATH);
  if (!source || !Array.isArray(source.games)) {
    throw new Error(`Не найден или повреждён ${SOURCE_PATH}`);
  }
  fs.mkdirSync(GAMES_DIR, { recursive: true });
  fs.mkdirSync(COVERS_DIR, { recursive: true });

  const previousRaw = readJson(FALLBACK_PATH) || readJson(path.join(SERVER_DIR, 'catalog.json')) || { games: [] };
  const previous = new Map((previousRaw.games || []).map((g) => [g.id, g]));
  const publicGames = [];
  const summary = [];
  let errors = 0;

  for (const game of source.games) {
    if (opts.only && !opts.only.has(game.id)) {
      const prev = previous.get(game.id);
      if (prev && prev.download) {
        publicGames.push(prev);
        summary.push({ id: game.id, status: 'оставлен прежний архив', size: prev.download.size || 0 });
        console.log(`• ${game.id}: не выбран для публикации, оставляю прежний архив`);
      } else {
        console.warn(`! ${game.id}: пропущен (нет прежнего архива, а --only его не включает)`);
      }
      continue;
    }

    try {
      const sourceDir = path.resolve(WORKSPACE_ROOT, game.sourceDir);
      const build = inspectUnityBuild(sourceDir);
      if (!build) {
        throw new Error(`В папке ${sourceDir} не найдена Unity-сборка (UnityPlayer.dll, .exe, *_Data).`);
      }
      if (build.executable.toLowerCase() !== String(game.executable).toLowerCase()) {
        console.warn(`  ! ${game.id}: ожидался ${game.executable}, найден ${build.executable}; использую фактический файл.`);
        game.executable = build.executable;
      }

      let coverRel = game.cover || `covers/${game.id}.svg`;
      const coverFile = path.join(COVERS_SRC, `${game.id}.svg`);
      if (fs.existsSync(coverFile)) {
        fs.copyFileSync(coverFile, path.join(COVERS_DIR, `${game.id}.svg`));
        coverRel = `covers/${game.id}.svg`;
      } else {
        console.warn(`  ! ${game.id}: обложка ${coverFile} не найдена, будет использован градиент.`);
        coverRel = game.cover || '';
      }

      const filename = `${game.id}-${game.version}.zip`;
      const zipPath = path.join(GAMES_DIR, filename);
      const needZip = opts.force || !fs.existsSync(zipPath);
      let installSize = 0;

      if (needZip) {
        console.log(`→ ${game.id}: упаковываю ${sourceDir} …`);
        const started = Date.now();
        const excludeNames = [];
        try {
          for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
            if (entry.isDirectory() && entry.name.endsWith('_BurstDebugInformation_DoNotShip')) excludeNames.push(entry.name);
          }
        } catch {
          /* ignore */
        }
        let lastLog = Date.now();
        await createZip(sourceDir, zipPath, {
          excludeNames,
          onProgress: () => {
            if (Date.now() - lastLog > 4000) {
              lastLog = Date.now();
              console.log(`  … ${game.id}: продолжаю упаковку`);
            }
          },
        });
        try {
          installSize = await getDirSize(sourceDir);
        } catch {
          installSize = 0;
        }
        summary.push({ id: game.id, status: 'архив создан', size: fs.statSync(zipPath).size, ms: Date.now() - started });
      } else {
        const prev = previous.get(game.id);
        if (prev && prev.version === game.version && prev.download && prev.download.installSize) {
          installSize = prev.download.installSize;
        } else {
          installSize = await getDirSize(sourceDir);
        }
        summary.push({ id: game.id, status: 'архив уже есть', size: fs.statSync(zipPath).size });
      }

      const size = fs.statSync(zipPath).size;
      const sha256 = await sha256File(zipPath);
      const mods = await publishMods(game, previous.get(game.id), opts);
      const publicGame = {
        ...stripPrivate(game),
        cover: coverRel,
        download: {
          url: `games/${filename}`,
          sha256,
          size,
          installSize,
          format: 'zip',
        },
        mods,
      };
      publicGames.push(publicGame);
      console.log(`  ✓ ${game.id}: ${filename} — ${formatBytes(size)} (на диске ~${formatBytes(installSize)}), sha256 ${sha256.slice(0, 12)}…`);
    } catch (err) {
      errors += 1;
      console.error(`  ✗ ${game.id}: ${err.message}`);
      const prev = previous.get(game.id);
      if (prev && prev.download) {
        publicGames.push(prev);
        console.warn(`    оставляю прежнюю опубликованную версию ${game.id}`);
      }
    }
  }

  const catalog = {
    schemaVersion: 1,
    featured: source.featured,
    updatedAt: new Date().toISOString(),
    games: publicGames,
  };
  writeJson(path.join(SERVER_DIR, 'catalog.json'), catalog);
  writeJson(FALLBACK_PATH, catalog);
  // Папка с локальными Unity-проектами этого компьютера: попадёт в стартовый поиск игр собранного лаунчера.
  writeJson(path.join(PROJECT_ROOT, 'resources', 'default-folders.json'), { scanRoots: [WORKSPACE_ROOT] });

  console.log('\nИтог публикации:');
  for (const row of summary) {
    console.log(`  ${row.id.padEnd(18)} ${String(row.status).padEnd(24)} ${formatBytes(row.size)}`);
  }
  console.log(`\nКаталог: ${path.join(SERVER_DIR, 'catalog.json')}`);
  console.log(`Fallback: ${FALLBACK_PATH}`);
  console.log('Запустите сервер: npm run server  (или start-catalog-server.bat)');
  if (errors > 0) {
    console.error(`\nНе удалось опубликовать игр: ${errors}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Ошибка публикации:', err);
  process.exitCode = 1;
});
