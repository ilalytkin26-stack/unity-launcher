'use strict';

/**
 * Автоматическая проверка интерфейса: electron . --smoke-test
 * Открывает разделы, проверяет ключевые элементы и сохраняет скриншоты в .smoke/.
 */

const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function run({ app, window }) {
  const outDir = process.env.SMOKE_OUT || path.join(app.getAppPath(), '.smoke');
  fs.mkdirSync(outDir, { recursive: true });
  const wc = window.webContents;
  const errors = [];
  const steps = [];
  const summary = { ok: false, errors, steps };

  wc.on('console-message', (event) => {
    const lvl = event && event.level !== undefined ? event.level : 'info';
    const msg = event && event.message !== undefined ? event.message : '';
    const isError = lvl === 'error' || lvl === 3;
    if (isError) errors.push(String(msg));
    console.log(`[renderer:${lvl}] ${msg}`);
  });
  wc.on('render-process-gone', (_e, details) => errors.push(`render-process-gone: ${details.reason}`));
  wc.on('did-fail-load', (_e, code, desc) => errors.push(`did-fail-load: ${code} ${desc}`));

  const js = (code) => wc.executeJavaScript(code, true);
  const shot = async (name) => {
    const img = await wc.capturePage();
    fs.writeFileSync(path.join(outDir, `${name}.png`), img.toPNG());
  };
  const step = async (name, fn) => {
    try {
      await fn();
      steps.push({ name, ok: true });
      console.log(`[smoke] ok: ${name}`);
    } catch (err) {
      steps.push({ name, ok: false, error: String((err && err.message) || err) });
      errors.push(`${name}: ${(err && err.message) || err}`);
      console.error(`[smoke] FAIL: ${name}:`, err);
      throw err;
    }
  };

  const waitReady = async () => {
    for (let i = 0; i < 150; i++) {
      const state = await js('document.documentElement.dataset.ready || ""');
      if (state === '1') return;
      if (state === 'error') throw new Error('Приложение сообщило об ошибке запуска');
      await sleep(100);
    }
    throw new Error('Таймаут ожидания готовности интерфейса');
  };

  const scenario = process.env.SMOKE_SCENARIO || 'visual';
  const script = require('./smoke-scenarios');
  try {
    await waitReady();
    await sleep(1200);
    await script[scenario]({ app, window, js, shot, step, waitReady, sleep, outDir, summary });
    summary.ok = errors.length === 0;
  } catch (err) {
    summary.ok = false;
    summary.fatal = String((err && err.message) || err);
    try {
      await shot('99-error');
    } catch {
      /* ignore */
    }
    console.error('[smoke] fatal:', err);
  }
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log('[smoke] summary:', JSON.stringify({ ok: summary.ok, steps: steps.length, errors: errors.length }));
  app.exit(summary.ok ? 0 : 1);
}

module.exports = { run };
