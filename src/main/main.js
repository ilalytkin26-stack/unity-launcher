'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, Menu } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { Store } = require('./store');
const { CatalogService } = require('./catalog');
const {
  scanForUnityBuilds,
  matchBuildToCatalog,
  installedExePath,
  getDiskSpace,
  getDirSize,
  inspectUnityBuild,
} = require('./library');
const { DownloadManager } = require('./downloads');
const { ModManager } = require('./mods');
const { SocialService } = require('./social');
const { EmbeddedSocialHost } = require('./social-host');
const { findBuildRoot } = require('./archive');
const { isHttpUrl, normalizeError, sanitizeFolderName } = require('./util');

const DEFAULT_CATALOG_URL = 'http://127.0.0.1:8765/catalog.json';
const SMOKE_TEST = process.argv.includes('--smoke-test');

function getArgValue(prefix) {
  for (const arg of process.argv) {
    if (typeof arg === 'string' && arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return null;
}

// Загрузчик передаёт актуальный адрес каталога аргументом --catalog-url=...
const CLI_CATALOG_URL = getArgValue('--catalog-url=');

// Изолированный профиль для автотестов: не смешивается с основными настройками пользователя.
if (process.env.LAUNCHER_PROFILE_DIR) {
  const profileDir = path.resolve(process.env.LAUNCHER_PROFILE_DIR);
  fs.mkdirSync(profileDir, { recursive: true });
  app.setPath('userData', profileDir);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

let mainWindow = null;
let store = null;
let catalogService = null;
let downloads = null;
let mods = null;
let social = null;
let socialHost = null;
const running = new Map();
let quitting = false;
let lastCatalogRefreshAt = 0;
let refreshTimer = null;

function getDevWorkspaceRoot() {
  if (app.isPackaged) return null;
  return path.resolve(app.getAppPath(), '..');
}

function makeDefaults() {
  const docs = app.getPath('documents');
  const workspace = getDevWorkspaceRoot();
  const isolated = process.env.LAUNCHER_ISOLATED === '1';
  const roots = [];
  if (!isolated) {
    if (workspace && fs.existsSync(workspace)) roots.push(path.resolve(workspace));
    try {
      const bundled = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'resources', 'default-folders.json'), 'utf8'));
      if (Array.isArray(bundled.scanRoots)) {
        for (const r of bundled.scanRoots) {
          if (typeof r === 'string' && r && fs.existsSync(r)) {
            const abs = path.resolve(r);
            if (!roots.some((x) => x.toLowerCase() === abs.toLowerCase())) roots.push(abs);
          }
        }
      }
    } catch {
      /* файл с папками по умолчанию необязателен */
    }
  }
  return {
    schemaVersion: 1,
    settings: {
      catalogUrl: process.env.LAUNCHER_CATALOG_URL || DEFAULT_CATALOG_URL,
      libraryDir: isolated ? path.join(app.getPath('userData'), 'library') : path.join(docs, 'UnityLauncher', 'Games'),
      scanRoots: roots,
      keepArchives: false,
    },
    installed: {},
    stats: {},
    downloads: {},
    ignoredPaths: [],
  };
}

function sendEvent(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:event', payload);
  }
}

function saveStore() {
  try {
    store.save();
  } catch (err) {
    console.error('[store] Не удалось сохранить состояние:', err);
  }
}

function reconcileInstalled() {
  let changed = false;
  for (const [id, inst] of Object.entries(store.data.installed)) {
    if (!inst || !inst.dir || !inst.executable || !fs.existsSync(installedExePath(inst))) {
      delete store.data.installed[id];
      changed = true;
      continue;
    }
    // Моды, папки которых исчезли с диска, убираем из учёта.
    if (inst.mods && typeof inst.mods === 'object') {
      for (const [modId, rec] of Object.entries(inst.mods)) {
        if (!rec || !rec.dir || !fs.existsSync(rec.dir)) {
          inst.sizeBytes = Math.max(0, (Number(inst.sizeBytes) || 0) - (Number(rec && rec.sizeBytes) || 0));
          delete inst.mods[modId];
          changed = true;
        }
      }
    }
  }
  if (changed) saveStore();
}

function isRunning(gameId) {
  return running.has(gameId);
}

async function buildSnapshot() {
  const settings = store.data.settings;
  const installed = {};
  let usedBytes = 0;
  for (const [id, inst] of Object.entries(store.data.installed)) {
    installed[id] = { ...inst, running: running.has(id) };
    usedBytes += Number(inst.sizeBytes) || 0;
  }
  const disk = await getDiskSpace(settings.libraryDir);
  return {
    installed,
    running: [...running.keys()],
    downloads: downloads ? downloads.getJobs() : {},
    modJobs: mods ? mods.getJobs() : {},
    stats: store.data.stats,
    settings: { ...settings },
    storage: { usedBytes, freeBytes: disk.freeBytes, totalBytes: disk.totalBytes },
    dataDir: store.dir,
    downloadsDir: downloads ? downloads.downloadsDir : path.join(store.dir, 'downloads'),
  };
}

async function broadcastState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    sendEvent({ type: 'state', state: await buildSnapshot() });
  } catch (err) {
    console.error('[state] Ошибка снимка состояния:', err);
  }
}

/**
 * Устанавливает игру из распакованной staging-папки. Старая версия заменяется только после успешной распаковки.
 */
async function installGame(game, stagingDir) {
  const settings = store.data.settings;
  const libraryDir = path.resolve(settings.libraryDir);
  await fs.promises.mkdir(libraryDir, { recursive: true });

  const root = await findBuildRoot(stagingDir, { maxDepth: 2 });
  if (!root) {
    throw new Error('В архиве не найдена Unity-сборка (UnityPlayer.dll, .exe и папка *_Data).');
  }
  const expectedExe = path.join(root.dir, game.executable);
  if (!fs.existsSync(expectedExe)) {
    throw new Error(`В архиве нет исполняемого файла «${game.executable}».`);
  }
  const exeRel = path.relative(root.dir, expectedExe);

  const existing = store.data.installed[game.id];
  let targetDir;
  if (existing && existing.source === 'download' && existing.dir) {
    targetDir = existing.dir;
    await fs.promises.mkdir(path.dirname(targetDir), { recursive: true });
  } else {
    const base = sanitizeFolderName(game.title);
    const primary = path.join(libraryDir, base);
    if (!fs.existsSync(primary)) {
      targetDir = primary;
    } else {
      const withId = path.join(libraryDir, `${base} (${game.id})`);
      targetDir = fs.existsSync(withId) ? path.join(libraryDir, `${base} (${game.id}-${Date.now()})`) : withId;
    }
  }

  let backup = null;
  if (fs.existsSync(targetDir)) {
    backup = `${targetDir}.old-${Date.now()}`;
    await fs.promises.rename(targetDir, backup);
  }
  try {
    await fs.promises.rename(root.dir, targetDir);
  } catch (err) {
    if (backup) {
      await fs.promises.rename(backup, targetDir).catch(() => {});
    }
    throw err;
  }
  if (backup) {
    await fs.promises.rm(backup, { recursive: true, force: true }).catch(() => {});
  }

  const info = inspectUnityBuild(targetDir);
  const executable = fs.existsSync(path.join(targetDir, exeRel)) ? exeRel : info ? info.executable : exeRel;
  const record = {
    id: game.id,
    dir: targetDir,
    executable,
    version: game.version,
    installedAt: new Date().toISOString(),
    source: 'download',
    sizeBytes: await getDirSize(targetDir),
  };
  store.data.installed[game.id] = record;
  saveStore();
  return record;
}

async function scanLibraryInternal() {
  reconcileInstalled();
  const settings = store.data.settings;
  const stagingDir = path.join(settings.libraryDir, '.staging');
  const roots = [settings.libraryDir, ...settings.scanRoots];
  const builds = scanForUnityBuilds(roots, {
    ignorePaths: [...store.data.ignoredPaths, stagingDir],
  });
  const games = catalogService.getState().catalog.games;
  let added = 0;
  let matched = 0;

  for (const build of builds) {
    const game = matchBuildToCatalog(build, games);
    if (!game) continue;
    matched += 1;
    const dir = path.resolve(build.dir);
    if (dir.toLowerCase().startsWith(stagingDir.toLowerCase())) continue;
    const existing = store.data.installed[game.id];
    if (existing && fs.existsSync(installedExePath(existing))) continue;
    const executable = path.relative(dir, build.exePath);
    store.data.installed[game.id] = {
      id: game.id,
      dir,
      executable,
      version: game.version,
      installedAt: new Date().toISOString(),
      source: 'local',
      sizeBytes: await getDirSize(dir),
    };
    added += 1;
  }
  if (added > 0) saveStore();
  return { found: builds.length, matched, added, installedCount: Object.keys(store.data.installed).length };
}

async function refreshCatalog() {
  await catalogService.refresh();
  if (quitting || !store) return catalogService.getState();
  sendEvent({ type: 'catalog', catalog: catalogService.getState() });
  await broadcastState();
  return catalogService.getState();
}

async function refreshCatalogAndScan() {
  lastCatalogRefreshAt = Date.now();
  await refreshCatalog();
  try {
    const result = await scanLibraryInternal();
    if (result.added > 0) await broadcastState();
  } catch (err) {
    console.error('[scan] Ошибка фонового поиска игр:', err);
  }
}

async function launchGame(gameId) {
  const inst = store.data.installed[gameId];
  if (!inst) throw new Error('Игра не установлена.');
  if (running.has(gameId)) throw new Error('Игра уже запущена.');
  const exePath = installedExePath(inst);
  if (!fs.existsSync(exePath)) {
    delete store.data.installed[gameId];
    saveStore();
    await broadcastState();
    throw new Error('Исполняемый файл игры не найден. Возможно, папку переместили или удалили — установите игру заново.');
  }
  const game = catalogService.getGame(gameId);
  const args = game && Array.isArray(game.launchArgs) ? game.launchArgs : [];
  const child = spawn(exePath, args, {
    cwd: path.dirname(exePath),
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  const session = { child, startedAt: Date.now(), gameId };
  running.set(gameId, session);

  const prev = store.data.stats[gameId] || { playTimeSec: 0, launches: 0, lastPlayed: null };
  store.data.stats[gameId] = {
    playTimeSec: prev.playTimeSec || 0,
    launches: (prev.launches || 0) + 1,
    lastPlayed: new Date().toISOString(),
  };
  saveStore();
  child.unref();

  child.once('exit', () => {
    if (running.get(gameId) === session) {
      running.delete(gameId);
      addPlaytime(gameId, session);
      saveStore();
      if (!quitting) broadcastState();
    }
  });

  await broadcastState();
  return { pid: child.pid };
}

function addPlaytime(gameId, session) {
  if (!session || session.counted) return;
  session.counted = true;
  const seconds = Math.max(1, Math.round((Date.now() - session.startedAt) / 1000));
  const prev = store.data.stats[gameId] || { playTimeSec: 0, launches: 1, lastPlayed: new Date().toISOString() };
  store.data.stats[gameId] = { ...prev, playTimeSec: (prev.playTimeSec || 0) + seconds };
}

async function uninstallGame(gameId) {
  const inst = store.data.installed[gameId];
  if (!inst) throw new Error('Игра не установлена.');
  if (running.has(gameId)) throw new Error('Игра запущена. Закройте её перед удалением.');
  if (downloads && downloads.getJobs()[gameId]) throw new Error('Дождитесь завершения загрузки или установки игры.');
  if (mods && Object.keys(mods.getJobs()).some((k) => k.startsWith(`${gameId}:`))) throw new Error('Дождитесь завершения установки мода.');
  if (inst.source === 'download') {
    if (fs.existsSync(inst.dir)) {
      try {
        await shell.trashItem(inst.dir);
      } catch (err) {
        throw new Error(`Не удалось переместить папку игры в корзину: ${normalizeError(err)}`);
      }
    }
    delete store.data.installed[gameId];
  } else {
    const exe = path.resolve(installedExePath(inst)).toLowerCase();
    if (!store.data.ignoredPaths.some((p) => path.resolve(p).toLowerCase() === exe)) {
      store.data.ignoredPaths.push(path.resolve(installedExePath(inst)));
    }
    delete store.data.installed[gameId];
  }
  saveStore();
  await broadcastState();
  return { removed: inst.source };
}

function openGameFolder(gameId) {
  const inst = store.data.installed[gameId];
  if (!inst) throw new Error('Игра не установлена.');
  if (fs.existsSync(inst.dir)) {
    const exe = installedExePath(inst);
    if (fs.existsSync(exe)) shell.showItemInFolder(exe);
    else shell.openPath(inst.dir);
  } else {
    throw new Error('Папка игры не найдена.');
  }
  return true;
}

function socialHostInfo() {
  const host = socialHost
    ? socialHost.getStatus()
    : { running: false, port: 0, localUrl: null, directAddresses: [], tunnel: { status: 'off', host: '', port: 0, address: '', error: '' } };
  return {
    host,
    joinUrl: (store && store.data.socialServerUrl) || null,
    serverUrl: socialHost && socialHost.isRunning() ? socialHost.getLocalApiUrl() : (store && store.data.socialServerUrl) || null,
  };
}

function broadcastSocialHost() {
  if (!store) return;
  sendEvent({ type: 'social-host', ...socialHostInfo() });
}

function normalizeFriendServerAddress(input) {
  let raw = String(input || '').trim();
  if (!raw) throw new Error('Введите адрес сервера друга, например xxxx.pinggy-free.link:12345 или 26.106.69.17:47800.');
  if (raw.includes(' ') || raw.length > 300) throw new Error('Некорректный адрес сервера.');
  if (/^tcp:\/\//i.test(raw)) raw = `http://${raw.slice(6)}`;
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Некорректный адрес сервера. Пример: xxxx.pinggy-free.link:12345');
  }
  if (!u.hostname) throw new Error('Некорректный адрес сервера.');
  // Принимаем и полный адрес API, и просто host:port.
  if (/\/api\/social\/?$/i.test(u.pathname)) {
    u.pathname = '/api/social/';
    u.search = '';
    u.hash = '';
    const href = u.href;
    return href.endsWith('/') ? href : `${href}/`;
  }
  const proto = u.protocol === 'https:' ? 'https:' : 'http:';
  const port = u.port || (proto === 'https:' ? '443' : '80');
  return `${proto}//${u.hostname}:${port}/api/social/`;
}

function registerIpc() {
  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (_event, ...args) => {
      try {
        return { ok: true, data: await fn(...args) };
      } catch (err) {
        console.error(`[ipc:${channel}]`, err);
        return { ok: false, error: normalizeError(err) };
      }
    });
  };

  handle('app:initial', async () => ({
    state: await buildSnapshot(),
    catalog: catalogService.getState(),
    socialHost: socialHostInfo(),
    appInfo: {
      version: app.getVersion(),
      isPackaged: app.isPackaged,
      managedByBootstrap: Boolean(CLI_CATALOG_URL && isHttpUrl(CLI_CATALOG_URL)),
      dataDir: store.dir,
      downloadsDir: downloads.downloadsDir,
      defaultCatalogUrl: DEFAULT_CATALOG_URL,
    },
  }));

  handle('catalog:refresh', async () => {
    const state = await refreshCatalog();
    await scanLibraryInternal();
    await broadcastState();
    return state;
  });

  handle('library:scan', async () => {
    const result = await scanLibraryInternal();
    await broadcastState();
    return result;
  });

  handle('download:start', async (gameId) => {
    const id = String(gameId);
    if (mods && Object.keys(mods.getJobs()).some((k) => k.startsWith(`${id}:`))) {
      throw new Error('Дождитесь завершения установки мода, затем повторите.');
    }
    return downloads.start(id);
  });

  handle('download:pause', async (gameId) => downloads.pause(String(gameId)));

  handle('download:resume', async (gameId) => downloads.resume(String(gameId)));

  handle('download:cancel', async (gameId) => {
    await downloads.cancel(String(gameId));
    return true;
  });

  handle('mod:install', async (gameId, modId) => {
    const id = String(gameId);
    if (downloads && downloads.getJobs()[id]) throw new Error('Сначала дождитесь установки или обновления игры.');
    return mods.install(id, String(modId));
  });

  handle('mod:uninstall', async (gameId, modId) => mods.uninstall(String(gameId), String(modId)));

  handle('social:sync', async () => social.sync());
  handle('social:setNick', async (nick) => social.setNick(String(nick ?? '')));
  handle('social:addFriend', async (code) => social.addFriend(String(code ?? '')));
  handle('social:respond', async (fromId, accept) => social.respondFriend(String(fromId ?? ''), Boolean(accept)));
  handle('social:removeFriend', async (friendId) => social.removeFriend(String(friendId ?? '')));
  handle('social:messages', async (friendId) => social.getMessages(String(friendId ?? '')));
  handle('social:send', async (friendId, text) => social.sendMessage(String(friendId ?? ''), String(text ?? '')));

  handle('social:hostStatus', async () => socialHostInfo());

  handle('social:hostStart', async () => {
    if (!socialHost.isRunning()) await socialHost.start();
    broadcastSocialHost();
    return socialHostInfo();
  });

  handle('social:hostRetry', async () => {
    if (!socialHost.isRunning()) await socialHost.start();
    else socialHost.retryTunnel();
    broadcastSocialHost();
    return socialHostInfo();
  });

  handle('social:hostStop', async () => {
    socialHost.stop();
    broadcastSocialHost();
    return socialHostInfo();
  });

  handle('social:connectServer', async (address) => {
    if (socialHost.isRunning()) throw new Error('Сначала остановите свой сервер друзей, затем подключайтесь к другу.');
    const base = normalizeFriendServerAddress(address);
    const previous = store.data.socialServerUrl || null;
    store.data.socialServerUrl = base;
    saveStore();
    const snapshot = await social.sync();
    if (!snapshot || !snapshot.online) {
      if (previous) store.data.socialServerUrl = previous;
      else delete store.data.socialServerUrl;
      saveStore();
      broadcastSocialHost();
      const shown = base.replace(/^https?:\/\//, '').replace(/\/api\/social\/?$/, '');
      throw new Error(`Не удалось подключиться к серверу друга ${shown}: ${(snapshot && snapshot.error) || 'сервер не отвечает'}`);
    }
    broadcastSocialHost();
    return { ...socialHostInfo(), social: snapshot };
  });

  handle('social:disconnectServer', async () => {
    if (socialHost.isRunning()) socialHost.stop();
    delete store.data.socialServerUrl;
    saveStore();
    broadcastSocialHost();
    return socialHostInfo();
  });

  handle('game:launch', async (gameId) => launchGame(String(gameId)));

  handle('game:uninstall', async (gameId) => uninstallGame(String(gameId)));

  handle('game:openFolder', async (gameId) => openGameFolder(String(gameId)));

  handle('app:openPath', async (kind) => {
    const map = {
      library: store.data.settings.libraryDir,
      downloads: downloads.downloadsDir,
      data: store.dir,
    };
    const target = map[kind];
    if (!target) throw new Error('Неизвестный раздел.');
    await fs.promises.mkdir(target, { recursive: true });
    const err = await shell.openPath(target);
    if (err) throw new Error(err);
    return true;
  });

  handle('dialog:chooseDirectory', async (options = {}) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: options.title || 'Выберите папку',
      defaultPath: options.defaultPath && fs.existsSync(options.defaultPath) ? options.defaultPath : undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
  });

  handle('settings:update', async (patch = {}) => {
    const settings = store.data.settings;
    let catalogChanged = false;
    let libraryChanged = false;
    let changed = false;

    if (Object.prototype.hasOwnProperty.call(patch, 'catalogUrl')) {
      const url = String(patch.catalogUrl || '').trim();
      if (!isHttpUrl(url)) throw new Error('Адрес каталога должен начинаться с http:// или https://');
      if (url !== settings.catalogUrl) {
        settings.catalogUrl = url;
        catalogService.setUrl(url);
        catalogChanged = true;
        changed = true;
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'libraryDir')) {
      const raw = String(patch.libraryDir || '').trim();
      if (!raw || !path.isAbsolute(raw)) throw new Error('Укажите абсолютный путь к папке библиотеки.');
      const dir = path.resolve(raw);
      try {
        await fs.promises.mkdir(dir, { recursive: true });
      } catch (err) {
        throw new Error(`Не удалось создать папку библиотеки: ${normalizeError(err)}`);
      }
      if (dir.toLowerCase() !== path.resolve(settings.libraryDir).toLowerCase()) {
        settings.libraryDir = dir;
        libraryChanged = true;
        changed = true;
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'keepArchives')) {
      const value = Boolean(patch.keepArchives);
      if (value !== Boolean(settings.keepArchives)) {
        settings.keepArchives = value;
        changed = true;
      }
    }
    if (changed) saveStore();
    if (catalogChanged) {
      await refreshCatalog();
    }
    if (libraryChanged) {
      await scanLibraryInternal();
      await broadcastState();
    }
    if (changed && !catalogChanged && !libraryChanged) await broadcastState();
    return { state: await buildSnapshot(), catalog: catalogService.getState() };
  });

  handle('settings:addScanRoot', async () => {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите папку с Unity-играми',
      properties: ['openDirectory'],
    });
    if (picked.canceled || picked.filePaths.length === 0) return { canceled: true };
    const root = path.resolve(picked.filePaths[0]);
    const exists = store.data.settings.scanRoots.some((r) => path.resolve(r).toLowerCase() === root.toLowerCase());
    if (!exists) {
      store.data.settings.scanRoots.push(root);
      saveStore();
    }
    const scan = await scanLibraryInternal();
    await broadcastState();
    return { canceled: false, root, alreadyAdded: exists, scan };
  });

  handle('settings:removeScanRoot', async (root) => {
    const target = path.resolve(String(root || '')).toLowerCase();
    store.data.settings.scanRoots = store.data.settings.scanRoots.filter((r) => path.resolve(r).toLowerCase() !== target);
    saveStore();
    await broadcastState();
    return true;
  });

  ipcMain.handle('window:minimize', () => {
    if (mainWindow) mainWindow.minimize();
  });
  ipcMain.handle('window:toggleMaximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return mainWindow.isMaximized();
  });
  ipcMain.handle('window:close', () => {
    if (mainWindow) mainWindow.close();
  });
}

function setupApplicationMenu() {
  // Скрытое меню всё равно обрабатывает стандартные сочетания Ctrl+C / Ctrl+V / Ctrl+A в полях ввода.
  const template = [
    {
      label: 'Правка',
      submenu: [
        { role: 'undo', label: 'Отменить' },
        { role: 'redo', label: 'Повторить' },
        { type: 'separator' },
        { role: 'cut', label: 'Вырезать' },
        { role: 'copy', label: 'Копировать' },
        { role: 'paste', label: 'Вставить' },
        { role: 'selectAll', label: 'Выделить всё' },
      ],
    },
    {
      label: 'Окно',
      submenu: [
        { role: 'minimize', label: 'Свернуть' },
        { role: 'close', label: 'Закрыть' },
      ],
    },
  ];
  if (!app.isPackaged) {
    template.splice(1, 0, {
      label: 'Вид',
      submenu: [
        { role: 'reload', label: 'Перезагрузить' },
        { role: 'toggleDevTools', label: 'Инструменты разработчика' },
      ],
    });
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  const iconPath = path.join(app.getAppPath(), 'build', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1060,
    minHeight: 700,
    frame: false,
    show: false,
    backgroundColor: '#0a0c13',
    title: 'Unity Launcher',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    // В smoke-режиме окно тоже показываем: скрытое окно Chromium не перерисовывает скриншоты.
    mainWindow.show();
  });

  mainWindow.on('maximize', () => sendEvent({ type: 'window', maximized: true }));
  mainWindow.on('unmaximize', () => sendEvent({ type: 'window', maximized: false }));
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });

  // Правое меню «Вырезать / Копировать / Вставить / Выделить всё» для всех полей ввода.
  mainWindow.webContents.on('context-menu', (_event, params) => {
    const items = [];
    if (params.isEditable) {
      items.push(
        { role: 'cut', label: 'Вырезать', enabled: params.editFlags.canCut },
        { role: 'copy', label: 'Копировать', enabled: params.editFlags.canCopy },
        { role: 'paste', label: 'Вставить', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', label: 'Выделить всё' }
      );
    } else if (params.selectionText) {
      items.push({ role: 'copy', label: 'Копировать' });
    }
    if (items.length > 0) Menu.buildFromTemplate(items).popup({ window: mainWindow });
  });

  if (!app.isPackaged) {
    mainWindow.webContents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') mainWindow.webContents.toggleDevTools();
    });
  }

  if (SMOKE_TEST) {
    require('./smoke').run({ app, window: mainWindow, getSnapshot: buildSnapshot });
  }
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  nativeTheme.themeSource = 'dark';
  app.setAppUserModelId('com.unitylauncher.app');

  const defaults = makeDefaults();
  store = new Store(path.join(app.getPath('userData'), 'state.json'), () => defaults);
  store.load();

  // Адрес каталога из загрузчика имеет приоритет: так все пользователи получают один и тот же каталог и обновления.
  if (CLI_CATALOG_URL && isHttpUrl(CLI_CATALOG_URL) && store.data.settings.catalogUrl !== CLI_CATALOG_URL) {
    store.data.settings.catalogUrl = CLI_CATALOG_URL;
  }

  const settings = store.data.settings;
  if (!isHttpUrl(settings.catalogUrl)) settings.catalogUrl = DEFAULT_CATALOG_URL;
  if (!settings.libraryDir || !path.isAbsolute(settings.libraryDir)) settings.libraryDir = defaults.settings.libraryDir;
  settings.scanRoots = Array.isArray(settings.scanRoots) ? settings.scanRoots.filter((r) => typeof r === 'string' && r.trim()) : [];

  try {
    fs.mkdirSync(settings.libraryDir, { recursive: true });
  } catch (err) {
    console.error('[init] Папка библиотеки недоступна, использую стандартную:', err);
    settings.libraryDir = defaults.settings.libraryDir;
    fs.mkdirSync(settings.libraryDir, { recursive: true });
  }
  saveStore();

  // Убираем staging-папки, оставшиеся после аварийного завершения во время распаковки.
  try {
    fs.rmSync(path.join(settings.libraryDir, '.staging'), { recursive: true, force: true });
  } catch (err) {
    console.error('[init] Не удалось очистить .staging:', err);
  }

  const fallbackPath = path.join(app.getAppPath(), 'resources', 'fallback-catalog.json');
  catalogService = new CatalogService({ catalogUrl: settings.catalogUrl, fallbackPath });
  socialHost = new EmbeddedSocialHost({
    store,
    onUpdate: () => broadcastSocialHost(),
  });
  social = new SocialService({
    store,
    getCatalogUrl: () => store.data.settings.catalogUrl,
    getSocialApiUrl: () => {
      const catalog = catalogService.getState().catalog;
      return catalog && catalog.socialApiUrl ? catalog.socialApiUrl : null;
    },
    getServerUrl: () => {
      if (socialHost && socialHost.isRunning()) return socialHost.getLocalApiUrl();
      return store.data.socialServerUrl || null;
    },
  });
  reconcileInstalled();

  downloads = new DownloadManager({
    store,
    getGame: (id) => catalogService.getGame(id),
    getLibraryDir: () => store.data.settings.libraryDir,
    installGame,
    emitProgress: (job) => sendEvent({ type: 'progress', job }),
    notifyToast: (toast) => sendEvent({ type: 'toast', ...toast }),
    onChanged: () => {
      saveStore();
      broadcastState();
    },
    isRunning,
  });

  mods = new ModManager({
    store,
    getGame: (id) => catalogService.getGame(id),
    emitProgress: (job) => sendEvent({ type: 'mod-progress', job }),
    notifyToast: (toast) => sendEvent({ type: 'toast', ...toast }),
    onChanged: () => {
      saveStore();
      broadcastState();
    },
    isRunning,
    trashItem: (target) => shell.trashItem(target),
  });

  await scanLibraryInternal();
  registerIpc();
  setupApplicationMenu();
  createWindow();

  mainWindow.webContents.once('did-finish-load', () => {
    setTimeout(() => {
      refreshCatalogAndScan().catch((err) => console.error('[catalog] Ошибка обновления:', err));
    }, 150);
  });

  // Обновления каталога (версии игр) подтягиваются и без перезапуска: при возврате в окно и раз в 10 минут.
  refreshTimer = setInterval(() => {
    if (!quitting && catalogService) {
      refreshCatalogAndScan().catch((err) => console.error('[catalog] Ошибка обновления по таймеру:', err));
    }
  }, 10 * 60 * 1000);
});

app.on('browser-window-focus', () => {
  if (quitting || !catalogService || !store || !mainWindow) return;
  if (lastCatalogRefreshAt > 0 && Date.now() - lastCatalogRefreshAt > 60_000) {
    refreshCatalogAndScan().catch((err) => console.error('[catalog] Ошибка обновления при фокусе:', err));
  }
});

app.on('before-quit', () => {
  if (quitting) return;
  quitting = true;
  if (refreshTimer) clearInterval(refreshTimer);
  try {
    if (socialHost) socialHost.shutdownSync();
  } catch (err) {
    console.error('[quit] Ошибка остановки сервера друзей:', err);
  }
  try {
    if (downloads) downloads.shutdownSync();
  } catch (err) {
    console.error('[quit] Ошибка сохранения загрузок:', err);
  }
  try {
    for (const [gameId, session] of running) addPlaytime(gameId, session);
    if (store) store.save();
  } catch (err) {
    console.error('[quit] Ошибка сохранения состояния:', err);
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
