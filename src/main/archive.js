'use strict';

const fs = require('fs');
const path = require('path');
const yauzl = require('yauzl');
const yazl = require('yazl');

function openZip(filePath) {
  return new Promise((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: true, autoClose: true, decodeStrings: true }, (err, zipfile) => {
      if (err) reject(err);
      else resolve(zipfile);
    });
  });
}

/**
 * Безопасная распаковка ZIP: защита от path traversal и symlink-записей.
 */
async function extractZip(zipPath, destDir, { onProgress } = {}) {
  await fs.promises.mkdir(destDir, { recursive: true });
  const root = path.resolve(destDir);
  const zipfile = await openZip(zipPath);
  let count = 0;

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try {
        zipfile.close();
      } catch {
        /* ignore */
      }
      reject(err);
    };

    zipfile.on('error', fail);
    zipfile.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(count);
    });

    zipfile.on('entry', (entry) => {
      (async () => {
        count += 1;
        const rawName = entry.fileName;
        // Отклоняем абсолютные пути, диски и обратные слэши-выходы за пределы папки.
        const normalized = rawName.replace(/\\/g, '/');
        if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
          throw new Error(`ZIP содержит недопустимый путь: ${rawName}`);
        }
        const target = path.resolve(root, normalized);
        if (target !== root && !target.startsWith(root + path.sep)) {
          throw new Error(`ZIP содержит недопустимый путь: ${rawName}`);
        }
        const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (mode === 0o120000) {
          throw new Error(`ZIP содержит символическую ссылку: ${rawName}`);
        }

        if (normalized.endsWith('/')) {
          await fs.promises.mkdir(target, { recursive: true });
          if (onProgress) onProgress({ count, entry: rawName });
          zipfile.readEntry();
          return;
        }

        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await new Promise((res, rej) => {
          zipfile.openReadStream(entry, (err, readStream) => {
            if (err) return rej(err);
            const writeStream = fs.createWriteStream(target);
            const onErr = (e) => {
              readStream.destroy();
              writeStream.destroy();
              rej(e);
            };
            readStream.on('error', onErr);
            writeStream.on('error', onErr);
            writeStream.on('finish', res);
            readStream.pipe(writeStream);
          });
        });
        if (onProgress) onProgress({ count, entry: rawName });
        zipfile.readEntry();
      })().catch(fail);
    });

    zipfile.readEntry();
  });
}

/**
 * Рекурсивно упаковывает папку в ZIP (файлы лежат в корне архива).
 */
async function createZip(sourceDir, zipPath, { excludeNames = [], onProgress } = {}) {
  const exclude = new Set(excludeNames.map((x) => x.toLowerCase()));
  const root = path.resolve(sourceDir);
  await fs.promises.mkdir(path.dirname(zipPath), { recursive: true });
  const zipfile = new yazl.ZipFile();
  const output = fs.createWriteStream(zipPath);
  const done = new Promise((resolve, reject) => {
    output.on('error', reject);
    output.on('close', resolve);
    zipfile.outputStream.on('error', reject);
    zipfile.outputStream.pipe(output);
  });

  async function walk(dir) {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    if (entries.length === 0 && dir !== root) {
      zipfile.addEmptyDirectory(path.relative(root, dir).replace(/\\/g, '/') + '/');
    }
    for (const entry of entries) {
      if (exclude.has(entry.name.toLowerCase())) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        zipfile.addFile(full, rel, { compress: true });
        if (onProgress) onProgress(rel);
      }
    }
  }

  try {
    await walk(root);
    zipfile.end();
    await done;
  } catch (err) {
    output.destroy();
    throw err;
  }
}

/**
 * Ищет корень Unity-сборки: папку с UnityPlayer.dll, .exe и *_Data.
 */
async function findBuildRoot(dir, { maxDepth = 2 } = {}) {
  async function search(current, depth) {
    let entries;
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      return null;
    }
    const files = entries.filter((e) => e.isFile()).map((e) => e.name);
    const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    const exe = files.find(
      (name) => /\.exe$/i.test(name) && !/^UnityCrashHandler/i.test(name) && !/^UnityPlayer\.exe$/i.test(name)
    );
    const hasPlayer = files.some((name) => name.toLowerCase() === 'unityplayer.dll');
    const dataDir = dirs.find((name) => /_Data$/i.test(name));
    if (exe && hasPlayer && dataDir) {
      return { dir: current, executable: exe, dataDir };
    }
    if (depth <= 0) return null;
    for (const sub of dirs) {
      if (/^(Library|Temp|obj|Logs|node_modules|\.git)$/i.test(sub)) continue;
      const found = await search(path.join(current, sub), depth - 1);
      if (found) return found;
    }
    return null;
  }
  return search(dir, maxDepth);
}

module.exports = { extractZip, createZip, findBuildRoot };
