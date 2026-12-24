#!/usr/bin/env node
'use strict';

/**
 * Сборка лёгкого загрузчика UnityLauncherBootstrap.exe (C# WinForms, .NET Framework 4.8).
 *
 *   node tools/build-bootstrapper.js
 *   node tools/build-bootstrapper.js --base-url=https://example.com/unity-launcher/
 *
 * URL сервера обновлений (откуда загрузчик берёт release.json, лаунчер и игры):
 *   1) --base-url=...
 *   2) переменная окружения LAUNCHER_PUBLIC_URL
 *   3) resources/release-config.json → publicBaseUrl
 *   4) http://127.0.0.1:8765/
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const BOOTSTRAPPER_DIR = path.join(PROJECT_ROOT, 'bootstrapper');
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');
const OUTPUT = path.join(DIST_DIR, 'UnityLauncherBootstrap.exe');

function normalizeBaseUrl(value) {
  let url = String(value || '').trim();
  if (!url) return null;
  if (!/^https?:\/\//i.test(url)) throw new Error(`URL сервера обновлений должен начинаться с http:// или https://: ${url}`);
  if (!url.endsWith('/')) url += '/';
  const parsed = new URL(url);
  return parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`;
}

function resolveBaseUrl(argUrl) {
  if (argUrl) return normalizeBaseUrl(argUrl);
  if (process.env.LAUNCHER_PUBLIC_URL) return normalizeBaseUrl(process.env.LAUNCHER_PUBLIC_URL);
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'resources', 'release-config.json'), 'utf8'));
    if (cfg.publicBaseUrl) return normalizeBaseUrl(cfg.publicBaseUrl);
  } catch {
    /* используем локальный адрес */
  }
  return 'http://127.0.0.1:8765/';
}

function csharpString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function findCsc() {
  const winDir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  const candidates = [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Не найден компилятор C# (csc.exe) из состава .NET Framework 4.x.');
}

function buildBootstrapper({ baseUrl: argUrl, silent = false } = {}) {
  const baseUrl = resolveBaseUrl(argUrl);
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  const version = pkg.version || '1.0.0';
  fs.mkdirSync(DIST_DIR, { recursive: true });

  const configPath = path.join(BOOTSTRAPPER_DIR, 'Config.g.cs');
  const configSource = `// Файл генерируется командой: npm run bootstrapper -- --base-url=${baseUrl}
namespace UnityLauncherBootstrap
{
    internal static class Config
    {
        public const string BaseUrl = ${csharpString(baseUrl)};
        public const string Version = ${csharpString(version)};
    }
}
`;
  fs.writeFileSync(configPath, configSource, 'utf8');

  const csc = findCsc();
  const sources = ['Program.cs', 'ProgressPanel.cs', 'BootstrapForm.cs', 'BootstrapForm.Flow.cs', 'Config.g.cs'].map((f) =>
    path.join(BOOTSTRAPPER_DIR, f)
  );
  const references = [
    'System.dll',
    'System.Core.dll',
    'System.Windows.Forms.dll',
    'System.Drawing.dll',
    'System.Net.Http.dll',
    'System.IO.Compression.dll',
    'System.IO.Compression.FileSystem.dll',
    'System.Web.Extensions.dll',
    'Microsoft.CSharp.dll',
  ];
  const args = [
    '/nologo',
    '/target:winexe',
    '/optimize+',
    '/platform:x64',
    `/out:${OUTPUT}`,
    `/win32icon:${path.join(PROJECT_ROOT, 'build', 'icon.ico')}`,
    `/win32manifest:${path.join(BOOTSTRAPPER_DIR, 'app.manifest')}`,
    ...references.map((r) => `/r:${r}`),
    ...sources,
  ];

  if (!silent) console.log(`Компилирую загрузчик v${version} под сервер ${baseUrl} …`);
  const result = spawnSync(csc, args, { cwd: PROJECT_ROOT, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) {
    const details = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`Не удалось скомпилировать загрузчик:\n${details}`);
  }
  if (!fs.existsSync(OUTPUT)) throw new Error('csc.exe завершился без ошибок, но файл загрузчика не создан.');
  const size = fs.statSync(OUTPUT).size;
  if (!silent) {
    console.log(`Готово: ${OUTPUT}`);
    console.log(`  Версия: ${version}`);
    console.log(`  Сервер обновлений: ${baseUrl}`);
    console.log(`  Размер: ${(size / 1024).toFixed(0)} КБ`);
    if (/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/)/i.test(baseUrl)) {
      console.log('  ВНИМАНИЕ: указан локальный адрес. Для друга укажите публичный URL: --base-url=https://ваш-сервер/');
    }
  }
  return { output: OUTPUT, baseUrl, version, size };
}

if (require.main === module) {
  try {
    const arg = process.argv.slice(2).find((a) => a.startsWith('--base-url='));
    buildBootstrapper({ baseUrl: arg ? arg.slice('--base-url='.length) : undefined });
  } catch (err) {
    console.error(err.message || err);
    process.exitCode = 1;
  }
}

module.exports = { buildBootstrapper, resolveBaseUrl, normalizeBaseUrl };
