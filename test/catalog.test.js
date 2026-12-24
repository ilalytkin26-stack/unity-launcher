'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { normalizeCatalog } = require('../src/main/catalog');
const { compareVersions, sanitizeFolderName, isSubPath } = require('../src/main/util');

test('normalizeCatalog разрешает относительные URL и отбрасывает опасные пути', () => {
  const raw = {
    featured: 'missing',
    games: [
      {
        id: 'game-one',
        title: 'Game One',
        executable: 'GameOne.exe',
        cover: 'covers/game-one.svg',
        accent: 'not-a-color',
        download: { url: 'games/game-one-1.0.0.zip', sha256: 'A'.repeat(64), size: 1234, installSize: 4321 },
      },
      { id: 'bad id!', title: 'Bad', executable: 'Bad.exe' },
      { id: 'game-two', title: 'Game Two', executable: '../../evil.exe' },
      { id: 'game-one', title: 'Duplicate' },
      { id: 'game-three', title: 'Game Three', download: { url: 'javascript:alert(1)' } },
    ],
  };
  const cat = normalizeCatalog(raw, { catalogUrl: 'https://cdn.example.com/launcher/catalog.json', isRemote: true });
  assert.equal(cat.games.length, 3);
  assert.equal(cat.featured, 'game-one');
  const [one, two, three] = cat.games;
  assert.equal(one.download.url, 'https://cdn.example.com/launcher/games/game-one-1.0.0.zip');
  assert.equal(one.download.sha256, 'a'.repeat(64));
  assert.equal(one.coverRemote, 'https://cdn.example.com/launcher/covers/game-one.svg');
  assert.equal(one.accent, '#8b6cff');
  assert.equal(one.sourceDir, undefined);
  assert.equal(two.executable, 'game-two.exe');
  assert.equal(three.download, null);
});

test('normalizeCatalog отклоняет пустой и некорректный каталог', () => {
  assert.throws(() => normalizeCatalog(null, { catalogUrl: 'http://x/catalog.json', isRemote: true }), /games/);
  assert.throws(() => normalizeCatalog({ games: [{ id: 'x' }] }, { catalogUrl: 'http://x/catalog.json', isRemote: true }), /корректных игр/);
});

test('fallback-каталог содержит все 8 игр и валиден', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'resources', 'fallback-catalog.json'), 'utf8'));
  const cat = normalizeCatalog(raw, { catalogUrl: 'http://127.0.0.1:8765/catalog.json', isRemote: false });
  assert.equal(cat.games.length, 8);
  for (const game of cat.games) {
    assert.ok(game.download, `${game.id} должен иметь download`);
    assert.equal(game.download.sha256.length, 64);
    assert.ok(game.download.size > 1_000_000);
    const rawGame = raw.games.find((g) => g.id === game.id);
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'src', 'renderer', 'assets', 'covers', `${game.id}.svg`)), `обложка ${game.id}`);
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'catalog-server', rawGame.download.url.replace(/\//g, path.sep))), `архив ${game.id}`);
    for (const mod of rawGame.mods || []) {
      assert.ok(fs.existsSync(path.join(__dirname, '..', 'catalog-server', mod.download.url.replace(/\//g, path.sep))), `архив мода ${game.id}/${mod.id}`);
      assert.match(mod.download.sha256, /^[a-f0-9]{64}$/);
    }
  }
  const chaos = cat.games.find((g) => g.id === 'chaos-cards');
  assert.equal(chaos.mods.length, 1);
  assert.equal(chaos.mods[0].id, 'neon-table');
  assert.equal(chaos.mods[0].target, 'Mods/neon-table');
  assert.match(chaos.mods[0].download.url, /\/mods\/chaos-cards\/neon-table-1\.0\.0\.zip$/);
});

test('утилиты: версии, имена папок, подпути', () => {
  assert.equal(compareVersions('1.2.0', '1.10.0'), -1);
  assert.equal(compareVersions('2.0', '2.0.0'), 0);
  assert.equal(sanitizeFolderName('  Game: "Name"?  '), 'Game Name');
  assert.equal(isSubPath('C:\\Games', 'C:\\Games\\ArenaDuo'), true);
  assert.equal(isSubPath('C:\\Games', 'C:\\Games2\\ArenaDuo'), false);
  assert.equal(isSubPath('C:\\Games', 'C:\\Games'), false);
});

test('временная папка создаётся и очищается', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ul-test-'));
  assert.ok(fs.existsSync(dir));
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(fs.existsSync(dir), false);
});
