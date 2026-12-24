'use strict';

const fs = require('fs');
const path = require('path');
const { downloadToFile, friendlyDownloadError } = require('./downloads');
const { extractZip } = require('./archive');
const { sha256File, getDirSize, isSubPath, normalizeError } = require('./util');

function fileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

/**
 * Установка и удаление модов. Мод — ZIP-архив, который распаковывается в папку игры
 * (по умолчанию Mods/<id>). Целостность проверяется по SHA-256.
 */
class ModManager {
  constructor({ store, getGame, emitProgress, notifyToast, onChanged, isRunning, trashItem }) {
    this.store = store;
    this.getGame = getGame;
    this.emitProgress = emitProgress;
    this.notifyToast = notifyToast;
    this.onChanged = onChanged;
    this.isRunning = isRunning;
    this.trashItem = trashItem;
    this.jobs = new Map();
  }

  _partPath(gameId, modId, version) {
    return path.join(this.store.dir, 'downloads', 'mods', `${gameId}-${modId}-${version}.zip.part`);
  }

  _serialize(job) {
    const received = job.received || 0;
    const total = job.total || 0;
    return {
      key: job.key,
      gameId: job.gameId,
      modId: job.modId,
      version: job.version,
      phase: job.phase,
      received,
      total,
      percent: total > 0 ? Math.max(0, Math.min(100, (received / total) * 100)) : 0,
    };
  }

  _emit(job) {
    this.emitProgress(this._serialize(job));
  }

  _emitRemoved(key, gameId, modId) {
    this.emitProgress({ key, gameId, modId, removed: true, phase: 'done' });
  }

  getJobs() {
    const out = {};
    for (const [key, job] of this.jobs) out[key] = this._serialize(job);
    return out;
  }

  async install(gameId, modId) {
    const game = this.getGame(gameId);
    if (!game) throw new Error('Игра не найдена в каталоге.');
    const mod = (game.mods || []).find((m) => m.id === modId);
    if (!mod) throw new Error('Мод не найден в каталоге.');
    const inst = this.store.data.installed[gameId];
    if (!inst) throw new Error('Сначала установите игру, затем устанавливайте моды.');
    if (this.isRunning(gameId)) throw new Error('Игра запущена. Закройте её перед установкой мода.');
    if (!mod.download || !mod.download.url) throw new Error('Для мода не опубликован архив.');

    const key = `${gameId}:${modId}`;
    if (this.jobs.has(key)) throw new Error('Установка этого мода уже выполняется.');

    const gameDir = path.resolve(inst.dir);
    if (!fs.existsSync(gameDir)) throw new Error('Папка игры не найдена. Переустановите игру.');
    const targetRel = mod.target || `Mods/${mod.id}`;
    const targetAbs = path.resolve(gameDir, targetRel);
    if (!isSubPath(gameDir, targetAbs)) throw new Error('Каталог указал недопустимую папку установки мода.');

    const tmpRoot = path.join(gameDir, '.mod-staging');
    const stagingDir = path.join(tmpRoot, `${modId}-${Date.now()}`);
    const partPath = this._partPath(gameId, modId, mod.version);
    const job = {
      key,
      gameId,
      modId,
      version: mod.version,
      phase: 'queued',
      received: 0,
      total: mod.download.size || 0,
      abortReason: null,
      _speed: { time: Date.now(), bytes: 0, value: 0 },
    };
    this.jobs.set(key, job);
    this._emit(job);
    this.onChanged();

    let backup = null;
    let moved = false;
    try {
      fs.mkdirSync(path.dirname(partPath), { recursive: true });
      fs.rmSync(partPath, { force: true });
      fs.rmSync(stagingDir, { recursive: true, force: true });

      job.phase = 'downloading';
      job._speed = { time: Date.now(), bytes: 0, value: 0 };
      this._emit(job);
      this.onChanged();
      await downloadToFile(mod.download.url, partPath, { job, onProgress: (j) => this._emit(j) });

      job.phase = 'verifying';
      this._emit(job);
      this.onChanged();
      const actualSize = fileSize(partPath);
      if (mod.download.size && actualSize !== mod.download.size) {
        fs.rmSync(partPath, { force: true });
        throw new Error(`Размер архива мода не совпадает с каталогом (${actualSize} вместо ${mod.download.size}).`);
      }
      if (mod.download.sha256) {
        const hash = await sha256File(partPath);
        if (hash !== mod.download.sha256) {
          fs.rmSync(partPath, { force: true });
          throw new Error('Контрольная сумма мода не совпала. Архив удалён — попробуйте установить мод ещё раз.');
        }
      }

      job.phase = 'extracting';
      this._emit(job);
      this.onChanged();
      fs.mkdirSync(stagingDir, { recursive: true });
      await extractZip(partPath, stagingDir);

      job.phase = 'installing';
      this._emit(job);
      this.onChanged();
      fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
      if (fs.existsSync(targetAbs)) {
        backup = `${targetAbs}.old-${Date.now()}`;
        await fs.promises.rename(targetAbs, backup);
      }
      await fs.promises.rename(stagingDir, targetAbs);
      moved = true;
      if (backup) {
        await fs.promises.rm(backup, { recursive: true, force: true }).catch(() => {});
        backup = null;
      }

      const newSize = await getDirSize(targetAbs);
      inst.mods = inst.mods || {};
      const old = inst.mods[modId];
      const oldSize = old ? Number(old.sizeBytes) || 0 : 0;
      inst.mods[modId] = {
        id: modId,
        version: mod.version,
        title: mod.title || modId,
        target: targetRel,
        dir: targetAbs,
        installedAt: new Date().toISOString(),
        sizeBytes: newSize,
      };
      inst.sizeBytes = Math.max(0, (Number(inst.sizeBytes) || 0) - oldSize + newSize);
      this.store.save();

      fs.rmSync(partPath, { force: true });
      fs.rmSync(stagingDir, { recursive: true, force: true });
      try { fs.rmdirSync(tmpRoot); } catch { /* не пусто или уже удалена */ }

      this.jobs.delete(key);
      this._emitRemoved(key, gameId, modId);
      this.onChanged();
      if (this.notifyToast) this.notifyToast({ level: 'success', message: `Мод «${mod.title || modId}» установлен` });
      return inst.mods[modId];
    } catch (err) {
      if (moved) {
        await fs.promises.rm(targetAbs, { recursive: true, force: true }).catch(() => {});
      }
      if (backup) {
        try {
          if (!fs.existsSync(targetAbs)) await fs.promises.rename(backup, targetAbs);
          else await fs.promises.rm(backup, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
      fs.rmSync(stagingDir, { recursive: true, force: true });
      fs.rmSync(partPath, { force: true });
      try { fs.rmdirSync(tmpRoot); } catch { /* ignore */ }
      this.jobs.delete(key);
      this._emitRemoved(key, gameId, modId);
      this.onChanged();
      throw new Error(friendlyDownloadError(err));
    }
  }

  async uninstall(gameId, modId) {
    const inst = this.store.data.installed[gameId];
    if (!inst) throw new Error('Игра не установлена.');
    if (this.isRunning(gameId)) throw new Error('Игра запущена. Закройте её перед удалением мода.');
    const rec = inst.mods && inst.mods[modId];
    if (!rec) throw new Error('Мод не установлен.');
    const gameDir = path.resolve(inst.dir);
    const targetAbs = path.resolve(rec.dir || path.join(gameDir, rec.target || ''));
    if (targetAbs === gameDir || !isSubPath(gameDir, targetAbs)) {
      throw new Error('Некорректная папка мода — удаление отменено.');
    }
    if (fs.existsSync(targetAbs)) {
      try {
        await this.trashItem(targetAbs);
      } catch (err) {
        throw new Error(`Не удалось удалить файлы мода: ${normalizeError(err)}`);
      }
    }
    inst.mods = inst.mods || {};
    delete inst.mods[modId];
    inst.sizeBytes = Math.max(0, (Number(inst.sizeBytes) || 0) - (Number(rec.sizeBytes) || 0));
    this.store.save();
    this.onChanged();
    if (this.notifyToast) this.notifyToast({ level: 'success', message: `Мод «${rec.title || modId}» удалён` });
    return { removed: true };
  }
}

module.exports = { ModManager };
