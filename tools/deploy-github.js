#!/usr/bin/env node
'use strict';

/**
 * Выкладка Unity Launcher на GitHub: GitHub Releases (крупные файлы) + GitHub Pages (манифесты, обложки, загрузчик).
 *
 *   node tools/deploy-github.js [--repo=owner/repo]
 *
 * Что делает:
 *   1. Проверяет вход GitHub CLI (gh) и при необходимости создаёт публичный репозиторий.
 *   2. Собирает UnityLauncherBootstrap.exe под адрес GitHub Pages.
 *   3. Создаёт/дополняет GitHub Release и загружает изменившиеся ZIP-архивы (лаунчер, игры, моды).
 *   4. Генерирует docs/: release.json, catalog.json, covers/, launcher/UnityLauncherBootstrap.exe, index.html.
 *   5. Коммитит и пушит репозиторий, включает GitHub Pages (ветка main, папка /docs).
 *   6. Ждёт публикации и проверяет публичные ссылки.
 *
 * Повторный запуск безопасен: неизменившиеся ассеты не загружаются заново.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { buildBootstrapper, normalizeBaseUrl } = require('./build-bootstrapper');
const { sha256File, formatBytes } = require('../src/main/util');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const SERVER_DIR = path.join(PROJECT_ROOT, 'catalog-server');
const DOCS_DIR = path.join(PROJECT_ROOT, 'docs');
const STATE_PATH = path.join(PROJECT_ROOT, 'tools', 'github-deploy-state.json');
const RELEASE_CONFIG_PATH = path.join(PROJECT_ROOT, 'resources', 'release-config.json');
const RELEASE_PATH = path.join(SERVER_DIR, 'release.json');
const CATALOG_PATH = path.join(SERVER_DIR, 'catalog.json');
const GITHUB_DIR = path.join(PROJECT_ROOT, 'tools', 'bin');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function findTool(preferred, fallback) {
  if (fs.existsSync(preferred)) return preferred;
  return fallback;
}

const GH = findTool(path.join(GITHUB_DIR, 'gh', 'bin', 'gh.exe'), 'gh');
const GIT = findTool(path.join(GITHUB_DIR, 'git', 'cmd', 'git.exe'), 'git');

function baseEnv() {
  const env = { ...process.env };
  const ghConfig = path.join(GITHUB_DIR, 'gh-config');
  if (fs.existsSync(ghConfig)) env.GH_CONFIG_DIR = ghConfig;
  const gitCmdDir = path.dirname(GIT);
  if (fs.existsSync(GIT) && !String(env.PATH || '').toLowerCase().includes(gitCmdDir.toLowerCase())) {
    env.PATH = `${gitCmdDir};${env.PATH || ''}`;
  }
  return env;
}

function run(command, args, { cwd = PROJECT_ROOT, allowFail = false, input, inherit = false, env = baseEnv() } = {}) {
  const res = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    input,
    stdio: inherit ? 'inherit' : ['pipe', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.error) {
    if (allowFail) return { ok: false, stdout: '', stderr: String(res.error.message || res.error) };
    throw res.error;
  }
  const ok = res.status === 0;
  if (!ok && !allowFail) {
    const details = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`Команда завершилась с ошибкой: ${path.basename(command)} ${args.slice(0, 3).join(' ')}\n${details}`);
  }
  return { ok, status: res.status, stdout: String(res.stdout || '').trim(), stderr: String(res.stderr || '').trim() };
}

function gh(args, opts = {}) {
  return run(GH, args, opts);
}

function ghJson(args) {
  const res = gh([...args]);
  try {
    return JSON.parse(res.stdout || 'null');
  } catch (err) {
    throw new Error(`gh ${args.join(' ')} вернул не-JSON: ${res.stdout.slice(0, 300)}`);
  }
}

function git(args, opts = {}) {
  return run(GIT, ['-c', 'core.quotepath=false', ...args], opts);
}

function assetUrl(repo, tag, name) {
  return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

function buildLandingHtml({ repo, pagesUrl, catalog, bootstrapUrl }) {
  const games = (catalog.games || [])
    .map(
      (g) =>
        `<li><b>${escapeHtml(g.title)}</b><span>${escapeHtml(g.genre || '')} · v${escapeHtml(g.version)}${
          g.mods && g.mods.length ? ` · модов: ${g.mods.length}` : ''
        }</span></li>`
    )
    .join('\n        ');
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Unity Launcher</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: "Segoe UI", system-ui, sans-serif; color: #f2f4fa; background: radial-gradient(900px 520px at 18% 0%, rgba(139,108,255,.28), transparent 65%), radial-gradient(800px 500px at 90% 90%, rgba(75,215,255,.16), transparent 65%), #080a12; }
    main { max-width: 880px; margin: 0 auto; padding: 54px 24px 60px; }
    .eyebrow { color: #4bd7ff; font-weight: 700; letter-spacing: .14em; text-transform: uppercase; font-size: 12px; }
    h1 { font-size: clamp(34px, 6vw, 56px); line-height: 1.02; margin: 14px 0 14px; }
    p.lead { color: #b8c0d3; font-size: 17px; line-height: 1.55; max-width: 680px; }
    .actions { display: flex; flex-wrap: wrap; gap: 12px; margin: 28px 0 12px; }
    a.btn { display: inline-flex; align-items: center; gap: 8px; padding: 15px 24px; border-radius: 13px; text-decoration: none; font-weight: 700; font-size: 15px; }
    a.primary { background: linear-gradient(135deg, #9d82ff, #6a4bf2); color: #fff; box-shadow: 0 14px 34px rgba(106,75,242,.38); }
    a.secondary { background: rgba(255,255,255,.06); color: #f2f4fa; border: 1px solid rgba(255,255,255,.12); }
    .note { color: #838ca5; font-size: 13px; line-height: 1.55; }
    section { margin-top: 38px; padding: 22px 24px; border: 1px solid rgba(255,255,255,.08); border-radius: 18px; background: rgba(17,21,33,.72); }
    h2 { margin: 0 0 12px; font-size: 22px; }
    ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
    li { display: flex; justify-content: space-between; gap: 16px; padding: 9px 12px; border-radius: 11px; background: rgba(255,255,255,.035); }
    li span { color: #838ca5; font-size: 13px; text-align: right; }
    code { color: #9fe9ff; background: rgba(75,215,255,.09); padding: 2px 6px; border-radius: 6px; font-size: 12px; }
    footer { margin-top: 34px; color: #5c6580; font-size: 12px; }
  </style>
</head>
<body>
  <main>
    <div class="eyebrow">Unity Launcher · ${escapeHtml(catalog.games.length)} игр в каталоге</div>
    <h1>Лаунчер Unity-игр<br>с автообновлениями</h1>
    <p class="lead">Скачай загрузчик, запусти — он сам установит актуальный лаунчер и создаст ярлык. Игры, моды и обновления лаунчера загружаются с GitHub Releases, каталог — с GitHub Pages. Установленные игры можно запускать без интернета.</p>
    <div class="actions">
      <a class="btn primary" href="${escapeHtml(bootstrapUrl)}" download>Скачать UnityLauncherBootstrap.exe</a>
      <a class="btn secondary" href="https://github.com/${escapeHtml(repo)}/releases/latest">Релизы на GitHub</a>
      <a class="btn secondary" href="catalog.json">catalog.json</a>
    </div>
    <p class="note">Windows 10/11 x64. Файл не подписан сертификатом — SmartScreen может спросить подтверждение («Подробнее» → «Выполнить в любом случае»). После первого запуска ярлык «Unity Launcher» появится на рабочем столе.</p>

    <section>
      <h2>Игры в каталоге</h2>
      <ul>
        ${games}
      </ul>
    </section>

    <section>
      <h2>Служебные адреса</h2>
      <p class="note">
        Манифест лаунчера: <code>${escapeHtml(pagesUrl)}release.json</code><br>
        Каталог игр: <code>${escapeHtml(pagesUrl)}catalog.json</code><br>
        Исходники: <code>https://github.com/${escapeHtml(repo)}</code>
      </p>
    </section>
    <footer>Unity Launcher обновляется автоматически при каждом запуске через загрузчик. Обновления игр и модов подтягиваются из catalog.json.</footer>
  </main>
</body>
</html>
`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function fetchStatus(url, { headers = {}, timeoutMs = 20000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { redirect: 'follow', headers, signal: controller.signal });
    return { status: res.status, ok: res.ok, headers: res.headers, res };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let state = fs.existsSync(STATE_PATH) ? readJson(STATE_PATH) : {};
  state.assets = state.assets || {};

  const auth = gh(['auth', 'status'], { allowFail: true });
  if (!auth.ok) {
    const login = gh(['api', 'user', '--jq', '.login']).stdout;
    if (!login) throw new Error('GitHub CLI не авторизован. Выполните: gh auth login');
  } else if (!auth.stdout.includes('Logged in')) {
    // gh auth status пишет часть текста в stderr
    const loginCheck = gh(['api', 'user', '--jq', '.login'], { allowFail: true });
    if (!loginCheck.ok) throw new Error('GitHub CLI не авторизован. Выполните: gh auth login');
  }

  const user = ghJson(['api', 'user']);
  const owner = user.login;
  let repoFull = args.repo || state.repo || `${owner}/unity-launcher`;
  if (!repoFull.includes('/')) repoFull = `${owner}/${repoFull}`;
  const [repoOwner, repoName] = repoFull.split('/');
  const pagesUrl = normalizeBaseUrl(`https://${repoOwner.toLowerCase()}.github.io/${repoName}/`);
  console.log(`GitHub: ${repoFull}`);
  console.log(`Сайт (GitHub Pages): ${pagesUrl}`);

  // 1. Репозиторий
  let repoExists = gh(['repo', 'view', repoFull, '--json', 'name'], { allowFail: true }).ok;
  if (!repoExists) {
    console.log('Создаю публичный репозиторий…');
    gh(['repo', 'create', repoFull, '--public', '--description', 'Unity Launcher — лаунчер Unity-игр: каталог, загрузка, моды и автообновления']);
  } else {
    console.log('Репозиторий уже существует.');
  }
  state.repo = repoFull;
  state.pagesUrl = pagesUrl;

  // 2. Загрузчик под GitHub Pages
  writeJson(RELEASE_CONFIG_PATH, { publicBaseUrl: pagesUrl });
  console.log('\nСобираю загрузчик под адрес GitHub Pages…');
  const boot = buildBootstrapper({ baseUrl: pagesUrl, silent: false });
  fs.mkdirSync(path.join(DOCS_DIR, 'launcher'), { recursive: true });
  fs.copyFileSync(boot.output, path.join(DOCS_DIR, 'launcher', 'UnityLauncherBootstrap.exe'));

  // Git-репозиторий и отправка (нужны до создания GitHub Release: пустой репозиторий релизы не принимает)
  const gitDir = path.join(PROJECT_ROOT, '.git');
  if (!fs.existsSync(gitDir)) git(['init', '-b', 'main']);
  git(['config', 'user.name', user.name || owner]);
  git(['config', 'user.email', `${user.id}+${owner}@users.noreply.github.com`]);
  const remoteUrl = `https://github.com/${repoFull}.git`;
  const remotes = git(['remote'], { allowFail: true }).stdout.split(/\r?\n/).filter(Boolean);
  if (!remotes.includes('origin')) git(['remote', 'add', 'origin', remoteUrl]);
  else git(['remote', 'set-url', 'origin', remoteUrl]);

  async function commitAndPush(message) {
    git(['add', '-A']);
    const staged = git(['diff', '--cached', '--quiet'], { allowFail: true });
    if (staged.status === 0) {
      console.log('  изменений для коммита нет');
      return;
    }
    git(['commit', '-m', message]);
    console.log('  коммит создан');
    const token = gh(['auth', 'token']).stdout.trim();
    if (!token) throw new Error('Не удалось получить токен GitHub CLI для git push.');
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    const push = run(
      GIT,
      ['-c', 'credential.helper=', '-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`, 'push', '-u', 'origin', 'main'],
      { allowFail: true }
    );
    if (!push.ok) {
      console.error((push.stderr || push.stdout || '').replace(token, '***'));
      throw new Error('git push не удался.');
    }
    console.log('  push выполнен');
  }

  const repoInfo = ghJson(['repo', 'view', repoFull, '--json', 'isEmpty,defaultBranchRef']);
  if (repoInfo.isEmpty === true || !repoInfo.defaultBranchRef) {
    console.log('\nПервый коммит в пустой репозиторий…');
    fs.mkdirSync(path.join(DOCS_DIR, 'covers'), { recursive: true });
    if (!fs.existsSync(path.join(DOCS_DIR, '.nojekyll'))) fs.writeFileSync(path.join(DOCS_DIR, '.nojekyll'), '', 'utf8');
    writeJson(STATE_PATH, state);
    await commitAndPush('Initial commit: Unity Launcher');
  }

  // 3. Локальные артефакты релиза и каталога
  if (!fs.existsSync(RELEASE_PATH)) throw new Error('Нет catalog-server/release.json — сначала выполните: npm run release');
  if (!fs.existsSync(CATALOG_PATH)) throw new Error('Нет catalog-server/catalog.json — сначала выполните: npm run publish');
  const localRelease = readJson(RELEASE_PATH);
  const localCatalog = readJson(CATALOG_PATH);
  const version = localRelease.launcher.version;
  const targetTag = `v${version}`;
  console.log(`\nРелиз лаунчера: ${version} (тег ${targetTag})`);

  function ensureRelease(tag, releaseVersion) {
    const exists = gh(['release', 'view', tag, '--repo', repoFull, '--json', 'tagName'], { allowFail: true }).ok;
    if (exists) return;
    console.log(`Создаю GitHub Release ${tag}…`);
    gh([
      'release', 'create', tag,
      '--repo', repoFull,
      '--title', `Unity Launcher ${releaseVersion}`,
      '--notes', `Unity Launcher ${releaseVersion}: лаунчер, игры и моды. Загрузчик и манифесты — на GitHub Pages: ${pagesUrl}`,
      '--latest',
    ]);
  }

  async function ensureAsset(key, filePath, tag, label) {
    if (!fs.existsSync(filePath)) throw new Error(`Не найден файл ассета ${label}: ${filePath}`);
    const name = path.basename(filePath);
    const sha256 = await sha256File(filePath);
    const size = fs.statSync(filePath).size;
    let entry = state.assets[key];
    if (entry && entry.sha256 === sha256 && entry.url) {
      console.log(`  = ${label}: без изменений (${formatBytes(size)}) → ${entry.tag}`);
      return entry;
    }
    ensureRelease(tag, version);
    console.log(`  ↑ ${label}: загружаю ${name} (${formatBytes(size)}) в ${tag}…`);
    const res = gh(['release', 'upload', tag, filePath, '--repo', repoFull, '--clobber'], { allowFail: true });
    if (!res.ok) {
      // повторная попытка через 5 секунд
      await sleep(5000);
      gh(['release', 'upload', tag, filePath, '--repo', repoFull, '--clobber']);
    }
    entry = { tag, name, url: assetUrl(repoFull, tag, name), sha256, size };
    state.assets[key] = entry;
    writeJson(STATE_PATH, state);
    console.log(`    готово: ${entry.url}`);
    return entry;
  }

  // 4. Ассеты: лаунчер, игры, моды
  console.log('\nЗагрузка ассетов в GitHub Releases:');
  const launcherFileName = path.basename(new URL(localRelease.launcher.url, 'https://local/').pathname);
  const launcherFile = path.join(SERVER_DIR, 'launcher', launcherFileName);
  const launcherAsset = await ensureAsset(`launcher:${version}`, launcherFile, targetTag, `лаунчер ${version}`);

  const publicCatalog = JSON.parse(JSON.stringify(localCatalog));
  const socialApiUrl = args['social-url'] || process.env.SOCIAL_API_URL || state.socialApiUrl || '';
  if (socialApiUrl && /^https?:\/\//i.test(socialApiUrl)) {
    publicCatalog.socialApiUrl = socialApiUrl.endsWith('/') ? socialApiUrl : `${socialApiUrl}/`;
    state.socialApiUrl = publicCatalog.socialApiUrl;
  } else {
    delete publicCatalog.socialApiUrl;
  }
  for (const game of publicCatalog.games) {
    if (game.download && game.download.url) {
      const relPath = game.download.url.replace(/^\/+/, '');
      const file = path.join(SERVER_DIR, relPath);
      const asset = await ensureAsset(`game:${game.id}:${game.version}`, file, targetTag, `игра ${game.id} ${game.version}`);
      game.download.url = asset.url;
    }
    for (const mod of game.mods || []) {
      if (mod.download && mod.download.url) {
        const relPath = mod.download.url.replace(/^\/+/, '');
        const file = path.join(SERVER_DIR, relPath);
        const asset = await ensureAsset(`mod:${game.id}:${mod.id}:${mod.version}`, file, targetTag, `мод ${game.id}/${mod.id} ${mod.version}`);
        mod.download.url = asset.url;
      }
    }
    game.cover = `covers/${game.id}.svg`;
  }

  // 5. Генерация docs/
  console.log('\nГенерирую docs/ для GitHub Pages…');
  const coversDir = path.join(SERVER_DIR, 'covers');
  fs.mkdirSync(path.join(DOCS_DIR, 'covers'), { recursive: true });
  if (fs.existsSync(coversDir)) {
    for (const f of fs.readdirSync(coversDir)) {
      if (f.toLowerCase().endsWith('.svg')) fs.copyFileSync(path.join(coversDir, f), path.join(DOCS_DIR, 'covers', f));
    }
  }
  writeJson(path.join(DOCS_DIR, 'catalog.json'), publicCatalog);
  const publicRelease = {
    schemaVersion: 1,
    publishedAt: localRelease.publishedAt || new Date().toISOString(),
    baseUrl: pagesUrl,
    catalog: 'catalog.json',
    bootstrapUrl: 'launcher/UnityLauncherBootstrap.exe',
    launcher: {
      version,
      url: launcherAsset.url,
      sha256: launcherAsset.sha256,
      size: launcherAsset.size,
      entry: localRelease.launcher.entry || 'Unity Launcher.exe',
    },
  };
  writeJson(path.join(DOCS_DIR, 'release.json'), publicRelease);
  fs.writeFileSync(path.join(DOCS_DIR, '.nojekyll'), '', 'utf8');
  fs.writeFileSync(
    path.join(DOCS_DIR, 'index.html'),
    buildLandingHtml({ repo: repoFull, pagesUrl, catalog: publicCatalog, bootstrapUrl: 'launcher/UnityLauncherBootstrap.exe' }),
    'utf8'
  );

  // 6. Git commit + push документации
  console.log('\nКоммит и отправка документации в GitHub…');
  await commitAndPush(`Deploy Unity Launcher ${version} to GitHub Pages/Releases`);

  // 7. GitHub Pages
  const pagesPayload = JSON.stringify({ source: { branch: 'main', path: '/docs' } });
  const pagesCheck = gh(['api', `repos/${repoFull}/pages`], { allowFail: true });
  if (!pagesCheck.ok) {
    console.log('\nВключаю GitHub Pages (main /docs)…');
    const created = gh(['api', '--method', 'POST', `repos/${repoFull}/pages`, '--input', '-'], { input: pagesPayload, allowFail: true });
    if (!created.ok) {
      const details = `${created.stdout}\n${created.stderr}`;
      if (/already enabled/i.test(details)) {
        // Страница уже включена (API проверки иногда отвечает 404 при лимитах) — просто убеждаемся в источнике.
        const updated = gh(['api', '--method', 'PUT', `repos/${repoFull}/pages`, '--input', '-'], { input: pagesPayload, allowFail: true });
        if (!updated.ok && !/already enabled/i.test(`${updated.stdout}\n${updated.stderr}`)) {
          console.warn('  предупреждение: не удалось обновить источник Pages, но страница уже включена.');
        }
      } else {
        throw new Error(`Не удалось включить GitHub Pages: ${details.trim()}`);
      }
    }
  } else {
    let current = null;
    try { current = JSON.parse(pagesCheck.stdout); } catch { current = null; }
    if (!current || !current.source || current.source.branch !== 'main' || current.source.path !== '/docs') {
      console.log('Обновляю настройки GitHub Pages (main /docs)…');
      gh(['api', '--method', 'PUT', `repos/${repoFull}/pages`, '--input', '-'], { input: pagesPayload });
    } else {
      console.log('\nGitHub Pages уже настроен на main /docs.');
    }
  }

  // 8. Ожидание публикации
  console.log('\nЖду публикации GitHub Pages (обычно 30–120 секунд)…');
  const releaseUrl = `${pagesUrl}release.json`;
  let published = false;
  const started = Date.now();
  while (Date.now() - started < 300000) {
    try {
      const r = await fetchStatus(`${releaseUrl}?t=${Date.now()}`, { headers: { 'Cache-Control': 'no-cache' }, timeoutMs: 15000 });
      if (r.ok) {
        const data = await r.res.json();
        if (data && data.launcher && data.launcher.version === version) {
          published = true;
          break;
        }
      }
    } catch {
      /* страница ещё не собрана */
    }
    await sleep(5000);
  }
  if (!published) throw new Error('GitHub Pages не опубликовал release.json за 5 минут. Проверьте вкладку Actions в репозитории.');

  // 9. Проверка ссылок
  console.log('\nПроверяю публичные ссылки…');
  const checks = [
    ['release.json', `${pagesUrl}release.json`],
    ['catalog.json', `${pagesUrl}catalog.json`],
    ['загрузчик', `${pagesUrl}launcher/UnityLauncherBootstrap.exe`],
    ['обложка', `${pagesUrl}covers/winx-nightmare.svg`],
  ];
  for (const [label, url] of checks) {
    const r = await fetchStatus(url, { timeoutMs: 20000 });
    console.log(`  ${r.ok ? 'OK ' : 'FAIL'} ${label}: HTTP ${r.status} — ${url}`);
    if (!r.ok) throw new Error(`Публичная ссылка недоступна: ${url} (HTTP ${r.status})`);
  }
  const assetChecks = [['лаунчер', launcherAsset.url], ...publicCatalog.games.filter((g) => g.download).map((g) => [`игра ${g.id}`, g.download.url])];
  for (const [label, url] of assetChecks.slice(0, 12)) {
    const r = await fetchStatus(url, { headers: { Range: 'bytes=0-1023' }, timeoutMs: 30000 });
    const ok = r.status === 206 || r.status === 200;
    console.log(`  ${ok ? 'OK ' : 'FAIL'} ${label}: HTTP ${r.status} — ${url.split('/').slice(-3).join('/')}`);
    if (!ok) throw new Error(`Ассет недоступен: ${url} (HTTP ${r.status})`);
  }
  writeJson(STATE_PATH, state);

  console.log('\n=== GitHub-выкладка готова ===');
  console.log(`  Репозиторий:       https://github.com/${repoFull}`);
  console.log(`  Страница:          ${pagesUrl}`);
  console.log(`  Загрузчик:         ${pagesUrl}launcher/UnityLauncherBootstrap.exe`);
  console.log(`  Манифест:          ${pagesUrl}release.json`);
  console.log(`  Каталог:           ${pagesUrl}catalog.json`);
  console.log(`  Релиз:             https://github.com/${repoFull}/releases/tag/${targetTag}`);
  console.log('\nОтправь другу ссылку на загрузчик или сам файл UnityLauncherBootstrap.exe.');
}

main().catch((err) => {
  console.error('\nОШИБКА ВЫКЛАДКИ НА GITHUB:', err.message || err);
  process.exitCode = 1;
});
