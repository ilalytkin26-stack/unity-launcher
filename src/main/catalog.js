'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const { normalizeError, isHttpUrl, stripBom } = require('./util');

const MAX_CATALOG_BYTES = 5 * 1024 * 1024;

function httpGet(url, { timeoutMs = 5000, maxRedirects = 5, maxBytes = MAX_CATALOG_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    let redirects = 0;
    const visit = (target) => {
      let parsed;
      try {
        parsed = new URL(target);
      } catch {
        return reject(new Error('Некорректный адрес каталога'));
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return reject(new Error('Поддерживаются только адреса http:// и https://'));
      }
      const lib = parsed.protocol === 'https:' ? https : http;
      const req = lib.get(
        parsed,
        { headers: { 'User-Agent': 'UnityLauncher/1.0', Accept: 'application/json' } },
        (res) => {
          const status = res.statusCode || 0;
          if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
            res.resume();
            redirects += 1;
            if (redirects > maxRedirects) return reject(new Error('Слишком много перенаправлений'));
            return visit(new URL(res.headers.location, parsed).href);
          }
          if (status < 200 || status >= 300) {
            res.resume();
            const err = new Error(`Сервер каталога ответил кодом ${status}`);
            err.statusCode = status;
            return reject(err);
          }
          const chunks = [];
          let total = 0;
          res.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
              req.destroy();
              reject(new Error('Каталог слишком большой'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers, url: parsed.href }));
          res.on('error', reject);
        }
      );
      req.setTimeout(timeoutMs, () => {
        const err = new Error('Сервер каталога не отвечает');
        err.code = 'ETIMEDOUT';
        req.destroy(err);
      });
      req.on('error', reject);
    };
    visit(url);
  });
}

function safeRelPath(value) {
  const s = String(value || '').replace(/\\/g, '/').trim();
  if (!s || s.startsWith('/') || /^[a-zA-Z]:/.test(s)) return null;
  if (s.split('/').some((part) => part === '..')) return null;
  return s;
}

function cleanString(value, fallback = '', maxLen = 4000) {
  const s = typeof value === 'string' ? value.trim() : '';
  return (s || fallback).slice(0, maxLen);
}

function normalizeDownload(raw, catalogUrl) {
  if (!raw || !raw.url) return null;
  try {
    const resolved = new URL(String(raw.url), catalogUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    const sha = typeof raw.sha256 === 'string' ? raw.sha256.trim().toLowerCase() : '';
    return {
      url: resolved.href,
      sha256: /^[a-f0-9]{64}$/.test(sha) ? sha : '',
      size: Math.max(0, Number(raw.size) || 0),
      installSize: Math.max(0, Number(raw.installSize) || 0),
      format: 'zip',
    };
  } catch {
    return null;
  }
}

function normalizeCatalog(raw, { catalogUrl, isRemote }) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.games)) {
    throw new Error('Некорректный формат каталога: отсутствует список games');
  }
  const seen = new Set();
  const games = [];

  for (const item of raw.games) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(id) || seen.has(id)) continue;
    const title = cleanString(item.title, id, 120);
    const executable = safeRelPath(item.executable) || `${id}.exe`;

    const download = normalizeDownload(item.download, catalogUrl);

    const mods = [];
    const seenMods = new Set();
    if (Array.isArray(item.mods)) {
      for (const rawMod of item.mods) {
        if (!rawMod || typeof rawMod !== 'object') continue;
        const modId = String(rawMod.id || '').trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9-]{0,48}$/.test(modId) || seenMods.has(modId)) continue;
        const modDownload = normalizeDownload(rawMod.download, catalogUrl);
        if (!modDownload) continue;
        let target = safeRelPath(rawMod.target) || `Mods/${modId}`;
        target = target.replace(/\/+$/g, '');
        const lowerTarget = target.toLowerCase();
        if (!target || target === '.' || lowerTarget === 'mods' || lowerTarget.endsWith('_data') || lowerTarget === 'monobleedingedge') {
          target = `Mods/${modId}`;
        }
        seenMods.add(modId);
        mods.push({
          id: modId,
          title: cleanString(rawMod.title, modId, 120),
          description: cleanString(rawMod.description, '', 1500),
          version: cleanString(rawMod.version, '1.0.0', 40),
          author: cleanString(rawMod.author, '', 80),
          target,
          download: modDownload,
        });
      }
    }

    let coverRemote = null;
    const cover = cleanString(item.cover, '', 500);
    if (isRemote && cover) {
      try {
        const resolved = new URL(cover, catalogUrl);
        if (resolved.protocol === 'http:' || resolved.protocol === 'https:') coverRemote = resolved.href;
      } catch {
        coverRemote = null;
      }
    }

    seen.add(id);
    games.push({
      id,
      title,
      tagline: cleanString(item.tagline, '', 300),
      description: cleanString(item.description, '', 4000),
      version: cleanString(item.version, '1.0.0', 40),
      genre: cleanString(item.genre, 'Игра', 60),
      players: cleanString(item.players, '', 80),
      tags: Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === 'string' && t.trim()).slice(0, 8).map((t) => t.trim()) : [],
      engine: cleanString(item.engine, 'Unity', 80),
      accent: /^#[0-9a-fA-F]{6}$/.test(item.accent || '') ? item.accent : '#8b6cff',
      accent2: /^#[0-9a-fA-F]{6}$/.test(item.accent2 || '') ? item.accent2 : '#4bd7ff',
      cover,
      coverRemote,
      download,
      mods,
      executable,
      launchArgs: Array.isArray(item.launchArgs) ? item.launchArgs.filter((a) => typeof a === 'string').slice(0, 20) : [],
    });
  }

  if (games.length === 0) throw new Error('Каталог не содержит корректных игр');
  const featured = games.some((g) => g.id === raw.featured) ? raw.featured : games[0].id;
  let socialApiUrl = null;
  if (typeof raw.socialApiUrl === 'string' && raw.socialApiUrl.trim()) {
    try {
      const u = new URL(raw.socialApiUrl.trim(), catalogUrl);
      if (u.protocol === 'http:' || u.protocol === 'https:') socialApiUrl = u.href.endsWith('/') ? u.href : `${u.href}/`;
    } catch {
      socialApiUrl = null;
    }
  }
  return {
    schemaVersion: 1,
    featured,
    updatedAt: cleanString(raw.updatedAt, '', 40),
    socialApiUrl,
    games,
  };
}

class CatalogService {
  constructor({ catalogUrl, fallbackPath }) {
    this.catalogUrl = catalogUrl;
    this.fallbackPath = fallbackPath;
    this.fallbackRaw = JSON.parse(stripBom(fs.readFileSync(fallbackPath, 'utf8')));
    this.state = this._fallbackState(null);
  }

  _fallbackState(error) {
    try {
      const catalog = normalizeCatalog(this.fallbackRaw, { catalogUrl: this.catalogUrl, isRemote: false });
      return {
        catalog,
        meta: {
          source: 'fallback',
          url: this.catalogUrl,
          error: error ? normalizeError(error) : null,
          loadedAt: new Date().toISOString(),
        },
      };
    } catch (err) {
      return {
        catalog: { schemaVersion: 1, featured: null, updatedAt: '', games: [] },
        meta: { source: 'fallback', url: this.catalogUrl, error: normalizeError(err), loadedAt: new Date().toISOString() },
      };
    }
  }

  setUrl(url) {
    this.catalogUrl = url;
  }

  async refresh() {
    try {
      const { body } = await httpGet(this.catalogUrl, { timeoutMs: 4500 });
      let raw;
      try {
        raw = JSON.parse(stripBom(body));
      } catch {
        throw new Error('Сервер каталога вернул некорректный JSON');
      }
      const catalog = normalizeCatalog(raw, { catalogUrl: this.catalogUrl, isRemote: true });
      this.state = {
        catalog,
        meta: { source: 'remote', url: this.catalogUrl, error: null, loadedAt: new Date().toISOString() },
      };
    } catch (err) {
      this.state = this._fallbackState(err);
    }
    return this.state;
  }

  getState() {
    return this.state;
  }

  getGame(id) {
    return this.state.catalog.games.find((g) => g.id === id) || null;
  }
}

module.exports = { CatalogService, normalizeCatalog, httpGet, safeRelPath };
