'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createZip, extractZip, findBuildRoot } = require('../src/main/archive');
const { scanForUnityBuilds, matchBuildToCatalog, inspectUnityBuild } = require('../src/main/library');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeBuild(dir) {
  fs.mkdirSync(path.join(dir, 'Fake_Data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Fake.exe'), 'MZ fake exe');
  fs.writeFileSync(path.join(dir, 'UnityPlayer.dll'), 'fake unity player');
  fs.writeFileSync(path.join(dir, 'UnityCrashHandler64.exe'), 'crash handler');
  fs.writeFileSync(path.join(dir, 'Fake_Data', 'globalgamemanagers'), 'data');
  fs.writeFileSync(path.join(dir, 'Fake_Data', 'level0'), Buffer.alloc(4096, 7));
}

test('createZip → extractZip сохраняет структуру и находит корень Unity-сборки', async () => {
  const root = tmpDir('ul-zip-');
  try {
    const source = path.join(root, 'source');
    makeFakeBuild(source);
    fs.mkdirSync(path.join(source, 'MonoBleedingEdge'), { recursive: true });
    fs.writeFileSync(path.join(source, 'MonoBleedingEdge', 'mono.txt'), 'mono');
    const zip = path.join(root, 'fake.zip');
    await createZip(source, zip, { excludeNames: ['Fake_Data'] });

    const dest = path.join(root, 'dest');
    const count = await extractZip(zip, dest);
    assert.ok(count >= 4);
    assert.equal(fs.existsSync(path.join(dest, 'Fake.exe')), true);
    assert.equal(fs.existsSync(path.join(dest, 'Fake_Data')), false);
    assert.equal(fs.readFileSync(path.join(dest, 'MonoBleedingEdge', 'mono.txt'), 'utf8'), 'mono');

    // Вторая упаковка без исключений
    const zipFull = path.join(root, 'full.zip');
    await createZip(source, zipFull);
    const dest2 = path.join(root, 'dest2');
    await extractZip(zipFull, dest2);
    const build = await findBuildRoot(dest2, { maxDepth: 2 });
    assert.ok(build);
    assert.equal(build.exeName, undefined);
    assert.equal(build.executable, 'Fake.exe');
    assert.equal(build.dir, dest2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('extractZip отклоняет path traversal в ZIP', async () => {
  const root = tmpDir('ul-zip-evil-');
  try {
    // Минимальный ZIP (stored) с записью ../evil.txt
    const name = Buffer.from('../evil.txt');
    const data = Buffer.from('evil');
    let crcTable = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
    let crc = 0xffffffff;
    for (const b of data) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
    crc = (crc ^ 0xffffffff) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(0, 42);
    const centralSize = central.length + name.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(local.length + name.length + data.length, 16);
    const zipPath = path.join(root, 'evil.zip');
    fs.writeFileSync(zipPath, Buffer.concat([local, name, data, central, name, eocd]));

    await assert.rejects(() => extractZip(zipPath, path.join(root, 'out')), /недопустимый путь|invalid relative path/);
    assert.equal(fs.existsSync(path.join(root, 'evil.txt')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('сканирование находит вложенные Unity-сборки, пропускает Library и игнорирует скрытые', () => {
  const root = tmpDir('ul-scan-');
  try {
    const good = path.join(root, 'Project', 'Builds', 'Windows');
    makeFakeBuild(good);
    makeFakeBuild(path.join(root, 'Project', 'Library', 'PackageCache', 'Fake'));
    makeFakeBuild(path.join(root, 'Hidden', 'Build'));
    fs.writeFileSync(path.join(root, 'notes.txt'), 'x');

    const found = scanForUnityBuilds([root, root], { ignorePaths: [path.join(root, 'Hidden', 'Build', 'Fake.exe').toLowerCase()] });
    assert.equal(found.length, 1);
    assert.equal(path.resolve(found[0].dir), path.resolve(good));
    assert.equal(found[0].executable, 'Fake.exe');

    const matched = matchBuildToCatalog(found[0], [{ id: 'fake', executable: 'fake.exe' }]);
    assert.equal(matched.id, 'fake');
    assert.equal(inspectUnityBuild(good).dataDir, 'Fake_Data');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
