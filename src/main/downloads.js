'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { once } = require('events');
const { extractZip } = require('./archive');
const { sha256File, sleep, normalizeError } = require('./util');

class AbortError extends Error {
  constructor(reason) {
    super('Операция отменена');
    this.name = 'AbortError';
    this.reason = reason || 'cancelled';
  }
}

class RetryableError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'RetryableError';
    this.retryable = true;
    Object.assign(this, extra);
  }
}

function fileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function parseContentRange(value) {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value || '').trim());
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? null : Number(m[3]) };
}

function friendlyDownloadError(err) {
  const code = err && err.code;
  if (code === 'ECONNREFUSED') return 'Сервер загрузок недоступен. Запустите сервер каталога или проверьте адрес каталога в настройках.';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'Не удалось найти сервер загрузок. Проверьте интернет и адрес каталога.';
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return 'Сервер загрузки не отвечает. Проверьте соединение и попробуйте продолжить.';
  if (code === 'ECONNRESET' || code === 'EPIPE' || err && err.name === 'RetryableError') return 'Соединение прервалось. Нажмите «Повторить», чтобы продолжить загрузку.';
  return normalizeError(err);
}

function httpStatusError(status) {
  const map = {
    400: 'Сервер отклонил запрос загрузки (400).',
    401: 'Сервер требует авторизацию для скачивания (401).',
    403: 'Сервер запретил доступ к архиву (403).',
    404: 'Архив игры не найден на сервере (404). Опубликуйте игру или проверьте каталог.',
    416: 'Сервер отклонил запрос диапазона (416).',
  };
  const err = new Error(map[status] || `Сервер загрузки ответил ошибкой ${status}.`);
  err.statusCode = status;
  err.retryable = status >= 500 || status === 429 || status === 408;
  return err;
}

/**
 * Одна HTTP-загрузка с поддержкой Range и докачки. Бросает AbortError при отмене/паузе.
 */
async function downloadRequest(url, partPath, job, onProgress, redirects) {
  if (job.abortReason) throw new AbortError(job.abortReason);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    const err = new Error('Некорректный адрес архива в каталоге.');
    err.retryable = false;
    throw err;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error('Поддерживаются только загрузки по http:// и https://.');
    err.retryable = false;
    throw err;
  }
  const lib = parsed.protocol === 'https:' ? https : http;
  const offset = job.received;
  const headers = { 'User-Agent': 'UnityLauncher/1.0', Accept: '*/*' };
  if (offset > 0) headers.Range = `bytes=${offset}-`;

  const { req, res } = await new Promise((resolve, reject) => {
    const request = lib.get(parsed, { headers }, (response) => resolve({ req: request, res: response }));
    request.setTimeout(30000, () => {
      const err = new Error('Сервер загрузки не отвечает.');
      err.code = 'ETIMEDOUT';
      err.retryable = true;
      request.destroy(err);
    });
    request.on('error', reject);
  });
  job.req = req;
  job.res = res;

  try {
    const status = res.statusCode || 0;

    if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
      res.resume();
      if ((redirects || 0) >= 5) {
        const err = new Error('Слишком много перенаправлений при загрузке.');
        err.retryable = false;
        throw err;
      }
      return await downloadRequest(new URL(res.headers.location, parsed).href, partPath, job, onProgress, (redirects || 0) + 1);
    }

    if (status === 416) {
      res.resume();
      if (offset > 0) return; // уже скачано — проверит контрольная сумма
      const err = httpStatusError(416);
      err.retryable = false;
      throw err;
    }

    let append = false;
    let total = 0;
    if (status === 206) {
      const range = parseContentRange(res.headers['content-range']);
      if (!range || range.start !== offset) {
        res.resume();
        throw new RetryableError('Сервер вернул неожиданный диапазон. Загрузка начнётся заново.', { resetPart: true });
      }
      append = offset > 0;
      total = range.total != null ? range.total : Number(res.headers['content-length'] || 0) + offset;
    } else if (status === 200) {
      append = false;
      total = Number(res.headers['content-length'] || 0);
      if (offset > 0) job.received = 0;
    } else {
      res.resume();
      throw httpStatusError(status);
    }

    const expected = Number(job.total || 0);
    if (!total && expected) total = expected;
    job.total = total || job.total || 0;
    if (!append) job.received = 0;

    const ws = fs.createWriteStream(partPath, { flags: append ? 'a' : 'w' });
    const finished = new Promise((resolve, reject) => {
      ws.once('finish', resolve);
      ws.once('error', reject);
    });
    finished.catch(() => {});

    const speed = job._speed || (job._speed = { time: Date.now(), bytes: job.received, value: 0 });
    if (!append) {
      speed.time = Date.now();
      speed.bytes = 0;
      speed.value = 0;
    }

    try {
      for await (const chunk of res) {
        if (job.abortReason) throw new AbortError(job.abortReason);
        job.received += chunk.length;
        if (!ws.write(chunk)) await once(ws, 'drain');
        const now = Date.now();
        const dt = (now - speed.time) / 1000;
        if (dt >= 0.35) {
          const instant = (job.received - speed.bytes) / dt;
          speed.value = speed.value > 0 ? speed.value * 0.65 + instant * 0.35 : instant;
          speed.time = now;
          speed.bytes = job.received;
          if (onProgress) onProgress(job);
        }
      }
      ws.end();
      await finished;
    } catch (err) {
      ws.destroy();
      if (job.abortReason) throw new AbortError(job.abortReason);
      if (err && err.code === 'ERR_STREAM_PREMATURE_CLOSE') throw new RetryableError('Соединение прервалось.');
      if (err && typeof err.retryable === 'undefined' && !(err instanceof AbortError)) err.retryable = true;
      throw err;
    }

    if (job.abortReason) throw new AbortError(job.abortReason);
    if (job.total && job.received < job.total) {
      throw new RetryableError(`Загрузка прервалась на ${job.received} из ${job.total} байт.`);
    }
    if (onProgress) onProgress(job);
  } finally {
    if (job.req === req) job.req = null;
    if (job.res === res) job.res = null;
  }
}

/**
 * Скачивает файл с докачкой и несколькими попытками.
 */
async function downloadToFile(url, partPath, { job, onProgress, maxRetries = 2 } = {}) {
  fs.mkdirSync(path.dirname(partPath), { recursive: true });
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (job.abortReason) throw new AbortError(job.abortReason);
    job.received = fileSize(partPath);
    try {
      await downloadRequest(url, partPath, job, onProgress, 0);
      return;
    } catch (err) {
      if (job.abortReason) throw new AbortError(job.abortReason);
      if (err && err.name === 'AbortError') throw err;
      if (err && err.resetPart) {
        await fs.promises.rm(partPath, { force: true });
        job.received = 0;
      }
      if (!err || err.retryable === false || attempt >= maxRetries) throw err;
      job.attempt = attempt + 1;
      job.message = `Соединение прервалось. Повторная попытка ${attempt + 1}/${maxRetries}…`;
      if (onProgress) onProgress(job);
      await sleep(700 * (attempt + 1));
    }
  }
}

class DownloadManager {
  constructor({ store, getGame, getLibraryDir, installGame, emitProgress, notifyToast, onChanged, isRunning }) {
    this.store = store;
    this.getGame = getGame;
    this.getLibraryDir = getLibraryDir;
    this.installGame = installGame;
    this.emitProgress = emitProgress;
    this.notifyToast = notifyToast;
    this.onChanged = onChanged;
    this.isRunning = isRunning;
    this.downloadsDir = path.join(store.dir, 'downloads');
    fs.mkdirSync(this.downloadsDir, { recursive: true });
    this.jobs = new Map();
    this.maxConcurrent = 2;
    this._shuttingDown = false;
    this._restore();
    this._cleanupOrphanParts();
  }

  _cleanupOrphanParts() {
    const active = new Set([...this.jobs.values()].map((j) => path.basename(this._partPath(j.gameId, j.version)).toLowerCase()));
    let files = [];
    try {
      files = fs.readdirSync(this.downloadsDir);
    } catch {
      return;
    }
    for (const name of files) {
      if (name.toLowerCase().endsWith('.part') && !active.has(name.toLowerCase())) {
        this._safeUnlink(path.join(this.downloadsDir, name));
      }
    }
  }

  _partPath(gameId, version) {
    return path.join(this.downloadsDir, `${gameId}-${version}.zip.part`);
  }

  _emptyProgress(job) {
    const speed = job._speed ? job._speed.value : 0;
    let eta = 0;
    if (speed > 0 && job.total > job.received) eta = (job.total - job.received) / speed;
    return {
      gameId: job.gameId,
      version: job.version,
      phase: job.phase,
      received: job.received || 0,
      total: job.total || 0,
      percent: job.total > 0 ? Math.max(0, Math.min(100, (job.received / job.total) * 100)) : 0,
      speed: job.phase === 'downloading' ? speed : 0,
      eta: job.phase === 'downloading' ? Math.round(eta) : 0,
      attempt: job.attempt || 0,
      message: job.message || null,
      error: job.error || null,
    };
  }

  serialize(job) {
    return this._emptyProgress(job);
  }

  getJobs() {
    const result = {};
    for (const [id, job] of this.jobs) result[id] = this.serialize(job);
    return result;
  }

  _emit(job) {
    this.emitProgress(this.serialize(job));
  }

  _emitRemoved(gameId) {
    this.emitProgress({ gameId, removed: true, phase: 'cancelled' });
  }

  _restore() {
    const saved = this.store.data.downloads || {};
    let changed = false;
    const cleaned = {};
    for (const [gameId, savedJob] of Object.entries(saved)) {
      const game = this.getGame(gameId);
      if (!game || !game.download || !savedJob || typeof savedJob !== 'object') {
        changed = true;
        continue;
      }
      if (savedJob.version !== game.version) {
        this._safeUnlink(this._partPath(gameId, savedJob.version));
        changed = true;
        continue;
      }
      const part = this._partPath(gameId, game.version);
      const size = fileSize(part);
      const job = {
        gameId,
        version: game.version,
        phase: savedJob.phase === 'paused' ? 'paused' : 'error',
        received: size,
        total: game.download.size || 0,
        error: savedJob.phase === 'error' ? savedJob.error || 'Загрузка прервана' : null,
        message: null,
        attempt: 0,
        abortReason: null,
        _speed: { time: Date.now(), bytes: size, value: 0 },
      };
      this.jobs.set(gameId, job);
      cleaned[gameId] = { phase: job.phase, version: job.version, error: job.error };
    }
    this.store.data.downloads = cleaned;
    if (changed) this.store.save();
  }

  _persist() {
    const saved = {};
    for (const [gameId, job] of this.jobs) {
      if (job.phase === 'paused' || job.phase === 'error') {
        saved[gameId] = { phase: job.phase, version: job.version, error: job.error || null };
      }
    }
    this.store.data.downloads = saved;
    try {
      this.store.save();
    } catch {
      /* ошибка записи состояния не должна ронять загрузку */
    }
  }

  _safeUnlink(filePath) {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      /* ignore */
    }
  }

  _destroyCurrent(job) {
    try {
      if (job.res) job.res.destroy();
    } catch {
      /* ignore */
    }
    try {
      if (job.req) job.req.destroy();
    } catch {
      /* ignore */
    }
  }

  _checkAbort(job) {
    if (job.abortReason) throw new AbortError(job.abortReason);
  }

  _setPhase(job, phase) {
    job.phase = phase;
    job.error = null;
    job.message = null;
    if (phase !== 'downloading') {
      job._speed = { time: Date.now(), bytes: job.received || 0, value: 0 };
    }
    this._emit(job);
    this.onChanged();
  }

  _pump() {
    if (this._shuttingDown) return;
    const active = [...this.jobs.values()].filter((j) =>
      ['downloading', 'verifying', 'extracting', 'installing'].includes(j.phase)
    ).length;
    let slots = this.maxConcurrent - active;
    if (slots <= 0) return;
    for (const job of this.jobs.values()) {
      if (slots <= 0) break;
      if (job.phase !== 'queued' || job._running) continue;
      slots -= 1;
      job._running = true;
      job.promise = this._run(job).catch((err) => {
        // Страховка от необработанных исключений внутри _run.
        job.phase = 'error';
        job.error = friendlyDownloadError(err);
        this._emit(job);
        this.onChanged();
      });
    }
  }

  async _run(job) {
    const game = this.getGame(job.gameId);
    const partPath = this._partPath(job.gameId, job.version);
    let stagingDir = null;
    let installed = false;
    try {
      if (!game || !game.download) throw new Error('Игра отсутствует в каталоге или для неё не опубликован архив.');
      const expected = game.download.size || 0;
      let size = fileSize(partPath);
      if (expected && size > expected) {
        await fs.promises.rm(partPath, { force: true });
        size = 0;
      }
      job.received = size;
      job.total = expected || job.total || 0;
      (job._speed = { time: Date.now(), bytes: size, value: 0 });

      if (!(expected && size === expected)) {
        this._setPhase(job, 'downloading');
        await downloadToFile(game.download.url, partPath, {
          job,
          onProgress: (j) => {
            j.attempt = j.attempt || 0;
            this._emit(j);
          },
        });
        this._checkAbort(job);
      }

      this._setPhase(job, 'verifying');
      const actual = fileSize(partPath);
      if (expected && actual !== expected) {
        await fs.promises.rm(partPath, { force: true });
        job.received = 0;
        throw new Error(`Размер архива не совпадает с каталогом (получено ${actual} из ${expected} байт). Нажмите «Повторить».`);
      }
      if (game.download.sha256) {
        let hashed = 0;
        const hash = await sha256File(partPath, (n) => {
          hashed = n;
          if (actual > 0) {
            job.percentHint = Math.round((hashed / actual) * 100);
          }
        });
        this._checkAbort(job);
        if (hash !== game.download.sha256) {
          await fs.promises.rm(partPath, { force: true });
          job.received = 0;
          const err = new Error('Контрольная сумма архива не совпала. Файл повреждён — нажмите «Повторить», чтобы скачать заново.');
          err.retryable = false;
          throw err;
        }
      }

      this._setPhase(job, 'extracting');
      stagingDir = path.join(this.getLibraryDir(), '.staging', `${job.gameId}-${Date.now()}`);
      await fs.promises.mkdir(stagingDir, { recursive: true });
      await extractZip(partPath, stagingDir);
      this._checkAbort(job);

      this._setPhase(job, 'installing');
      await this.installGame(game, stagingDir);
      installed = true;

      if (!this.store.data.settings.keepArchives) await fs.promises.rm(partPath, { force: true });
      this.jobs.delete(job.gameId);
      job._running = false;
      this._persist();
      this._emitRemoved(job.gameId);
      if (this.notifyToast) this.notifyToast({ level: 'success', message: `«${game.title}» установлена и готова к запуску` });
      this.onChanged();
    } catch (err) {
      job._running = false;
      if (stagingDir) await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (this._shuttingDown) return;
      if (err && err.name === 'AbortError') {
        const reason = err.reason || job.abortReason || 'cancelled';
        if (reason === 'paused') {
          job.abortReason = null;
          job.phase = 'paused';
          job.error = null;
          job.message = null;
          job.received = fileSize(partPath);
          job._speed = { time: Date.now(), bytes: job.received, value: 0 };
          this._emit(job);
          this._persist();
          this.onChanged();
        } else {
          await fs.promises.rm(partPath, { force: true }).catch(() => {});
          this.jobs.delete(job.gameId);
          this._persist();
          this._emitRemoved(job.gameId);
          this.onChanged();
        }
      } else if (!installed) {
        job.abortReason = null;
        job.phase = 'error';
        job.error = friendlyDownloadError(err);
        job.message = null;
        job.received = fileSize(partPath);
        job._speed = { time: Date.now(), bytes: job.received, value: 0 };
        this._emit(job);
        this._persist();
        if (this.notifyToast) {
          this.notifyToast({
            level: 'error',
            message: `Не удалось установить «${game ? game.title : job.gameId}»: ${job.error}`,
          });
        }
        this.onChanged();
      }
    } finally {
      job._running = false;
      this._pump();
    }
  }

  start(gameId) {
    const game = this.getGame(gameId);
    if (!game) throw new Error('Игра не найдена в каталоге');
    if (!game.download || !game.download.url) {
      throw new Error('Для этой игры не опубликован архив для скачивания. Запустите публикацию каталога.');
    }
    const existing = this.jobs.get(gameId);
    if (existing) {
      if (['paused', 'error'].includes(existing.phase)) return this.resume(gameId);
      return this.serialize(existing);
    }
    if (this.isRunning(gameId)) {
      throw new Error('Игра запущена. Закройте её перед установкой или обновлением.');
    }
    const part = this._partPath(gameId, game.version);
    let size = fileSize(part);
    const expected = game.download.size || 0;
    if (expected && size > expected) {
      this._safeUnlink(part);
      size = 0;
    }
    const job = {
      gameId,
      version: game.version,
      phase: 'queued',
      received: size,
      total: expected,
      error: null,
      message: null,
      attempt: 0,
      abortReason: null,
      promise: null,
      _running: false,
      _speed: { time: Date.now(), bytes: size, value: 0 },
    };
    this.jobs.set(gameId, job);
    this._emit(job);
    this.onChanged();
    this._pump();
    return this.serialize(job);
  }

  resume(gameId) {
    let job = this.jobs.get(gameId);
    if (!job) return this.start(gameId);
    if (!['paused', 'error'].includes(job.phase)) return this.serialize(job);
    const game = this.getGame(gameId);
    if (!game || !game.download) throw new Error('Игра отсутствует в каталоге');
    if (this.isRunning(gameId)) throw new Error('Игра запущена. Закройте её перед установкой или обновлением.');
    const oldVersion = job.version;
    job.version = game.version;
    if (oldVersion !== game.version) {
      this._safeUnlink(this._partPath(gameId, oldVersion));
      job.received = 0;
    }
    job.error = null;
    job.message = null;
    job.abortReason = null;
    job.phase = 'queued';
    job.received = fileSize(this._partPath(gameId, game.version));
    job.total = game.download.size || 0;
    job._speed = { time: Date.now(), bytes: job.received, value: 0 };
    this._emit(job);
    this.onChanged();
    this._pump();
    return this.serialize(job);
  }

  async pause(gameId) {
    const job = this.jobs.get(gameId);
    if (!job) return null;
    if (job.phase === 'queued') {
      job.phase = 'paused';
      job.received = fileSize(this._partPath(gameId, job.version));
      job._speed = { time: Date.now(), bytes: job.received, value: 0 };
      this._emit(job);
      this._persist();
      this.onChanged();
      return this.serialize(job);
    }
    if (job.phase === 'downloading') {
      job.abortReason = 'paused';
      this._destroyCurrent(job);
      if (job.promise) await job.promise.catch(() => {});
    }
    return this.jobs.has(gameId) ? this.serialize(this.jobs.get(gameId)) : null;
  }

  async cancel(gameId) {
    const job = this.jobs.get(gameId);
    if (!job) return;
    const part = this._partPath(gameId, job.version);
    if (['queued', 'paused', 'error'].includes(job.phase)) {
      await fs.promises.rm(part, { force: true }).catch(() => {});
      this.jobs.delete(gameId);
      this._persist();
      this._emitRemoved(gameId);
      this.onChanged();
      return;
    }
    job.abortReason = 'cancelled';
    this._destroyCurrent(job);
    if (job.promise) await job.promise.catch(() => {});
  }

  /**
   * Синхронно сохраняет активные загрузки как приостановленные при выходе из приложения.
   */
  shutdownSync() {
    this._shuttingDown = true;
    for (const [gameId, job] of this.jobs) {
      if (['queued', 'downloading'].includes(job.phase)) {
        job.abortReason = 'paused';
        this._destroyCurrent(job);
        job.phase = 'paused';
        job._running = false;
        job.received = fileSize(this._partPath(gameId, job.version));
      }
    }
    this._persist();
  }
}

module.exports = {
  DownloadManager,
  downloadToFile,
  parseContentRange,
  friendlyDownloadError,
  fileSize,
};
