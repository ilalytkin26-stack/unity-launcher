'use strict';

const fs = require('fs');
const path = require('path');
const { getDirSize } = require('./util');

const SKIP_DIRS = new Set([
  'library',
  'temp',
  'obj',
  'logs',
  'node_modules',
  '.git',
  '.vs',
  '.idea',
  'backup',
  'recovery',
]);

function inspectUnityBuild(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const files = new Set();
  const dirs = [];
  for (const e of entries) {
    if (e.isFile()) files.add(e.name);
    else if (e.isDirectory()) dirs.push(e.name);
  }
  if (![...files].some((f) => f.toLowerCase() === 'unityplayer.dll')) return null;
  const dataDir = dirs.find((d) => /_Data$/i.test(d));
  if (!dataDir) return null;
  const dataPath = path.join(dir, dataDir);
  const hasDataMarker = ['globalgamemanagers', 'globalgamemanagers.assets', 'resources.assets', 'level0'].some((m) =>
    fs.existsSync(path.join(dataPath, m))
  );
  if (!hasDataMarker) return null;
  const candidates = [...files].filter(
    (f) => /\.exe$/i.test(f) && !/^UnityCrashHandler/i.test(f) && !/^UnityPlayer\.exe$/i.test(f)
  );
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const am = /player/i.test(a) ? 1 : 0;
    const bm = /player/i.test(b) ? 1 : 0;
    return am - bm || a.length - b.length;
  });
  return { dir, executable: candidates[0], dataDir, exePath: path.join(dir, candidates[0]) };
}

function isSkippedDirName(name) {
  const lower = name.toLowerCase();
  return SKIP_DIRS.has(lower) || name.startsWith('.') || lower.startsWith('_backup') || lower.endsWith('_burstdebuginformation_donotship');
}

/**
 * Ищет папки Unity-сборок в заданных корнях. В найденную сборку не заходит глубже.
 */
function scanForUnityBuilds(roots, { ignorePaths = [], maxDepth = 6, maxVisited = 30000 } = {}) {
  const ignored = new Set(ignorePaths.map((p) => path.resolve(p).toLowerCase()));
  const seenDirs = new Set();
  const results = [];
  let visited = 0;

  for (const rawRoot of roots) {
    const root = path.resolve(rawRoot || '');
    if (!rawRoot || seenDirs.has(root.toLowerCase())) continue;
    seenDirs.add(root.toLowerCase());
    const stack = [{ dir: root, depth: 0 }];
    while (stack.length > 0 && visited < maxVisited) {
      const { dir, depth } = stack.pop();
      const lowerDir = dir.toLowerCase();
      if (ignored.has(lowerDir)) continue;
      if (depth > 0 && isSkippedDirName(path.basename(dir))) continue;
      visited += 1;
      const build = inspectUnityBuild(dir);
      if (build) {
        if (!ignored.has(path.resolve(build.exePath).toLowerCase())) results.push(build);
        continue;
      }
      if (depth >= maxDepth) continue;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      const subdirs = entries
        .filter((e) => e.isDirectory() && !isSkippedDirName(e.name) && !e.isSymbolicLink())
        .map((e) => e.name)
        .sort((a, b) => b.localeCompare(a, 'en'));
      for (const name of subdirs) {
        const full = path.join(dir, name);
        if (!seenDirs.has(full.toLowerCase())) {
          seenDirs.add(full.toLowerCase());
          stack.push({ dir: full, depth: depth + 1 });
        }
      }
    }
  }
  return results;
}

function matchBuildToCatalog(build, games) {
  const exeName = path.basename(build.exePath || build.executable).toLowerCase();
  return (games || []).find((g) => path.basename(g.executable).toLowerCase() === exeName) || null;
}

function installedExePath(installed) {
  return path.join(installed.dir, installed.executable);
}

async function getDiskSpace(dir) {
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    const stat = await fs.promises.statfs(dir);
    return {
      freeBytes: Number(stat.bavail) * Number(stat.bsize),
      totalBytes: Number(stat.blocks) * Number(stat.bsize),
    };
  } catch {
    return { freeBytes: 0, totalBytes: 0 };
  }
}

module.exports = {
  inspectUnityBuild,
  scanForUnityBuilds,
  matchBuildToCatalog,
  installedExePath,
  getDiskSpace,
  getDirSize,
};
