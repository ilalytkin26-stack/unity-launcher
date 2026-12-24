#!/usr/bin/env node
'use strict';

/**
 * Генерирует build/icon.png (512x512) и build/icon.ico из src/renderer/assets/logo.svg.
 * Запуск: node tools/make-icon.js
 */

const fs = require('fs');
const path = require('path');

async function main() {
  const root = path.resolve(__dirname, '..');
  const svgPath = path.join(root, 'src', 'renderer', 'assets', 'logo.svg');
  const outDir = path.join(root, 'build');
  fs.mkdirSync(outDir, { recursive: true });
  const sharp = require('sharp');
  const mod = require('png-to-ico');
  const pngToIco = mod.default || mod;
  const svg = fs.readFileSync(svgPath);
  const png512 = await sharp(svg).resize(512, 512).png().toBuffer();
  const png256 = await sharp(svg).resize(256, 256).png().toBuffer();
  const png64 = await sharp(svg).resize(64, 64).png().toBuffer();
  const png32 = await sharp(svg).resize(32, 32).png().toBuffer();
  const png16 = await sharp(svg).resize(16, 16).png().toBuffer();
  fs.writeFileSync(path.join(outDir, 'icon.png'), png512);
  const ico = await pngToIco([png256, png64, png32, png16]);
  fs.writeFileSync(path.join(outDir, 'icon.ico'), ico);
  console.log('Созданы build/icon.png и build/icon.ico');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
