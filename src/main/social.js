'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { normalizeError } = require('./util');

function socialBaseFromCatalog(catalogUrl) {
  try {
    const u = new URL(catalogUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return new URL('/api/social/', u.origin).href;
  } catch {
    return null;
  }
}

function friendlyNetworkError(err) {
  const code = err && err.code;
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return 'Сервер друзей недоступен. Запустите сервер каталога (npm run server) или проверьте адрес каталога в настройках.';
  }
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED') {
    return 'Сервер друзей не отвечает. Проверьте соединение и попробуйте ещё раз.';
  }
  return normalizeError(err);
}

// Бесплатный туннель Pinggy плохо переносит много коротких TCP-соединений (как и в ArenaDuo,
// где через туннель идёт один постоянный сокет), поэтому к внешнему серверу друзей
// все запросы идут через один keep-alive сокет; к локальному — через отдельный пул.
const tunnelAgent = new http.Agent({ keepAlive: true, maxSockets: 1, keepAliveMsecs: 15000 });
const localAgent = new http.Agent({ keepAlive: true, maxSockets: 2, keepAliveMsecs: 15000 });
const secureAgent = new https.Agent({ keepAlive: true, maxSockets: 4, keepAliveMsecs: 15000 });

function isTransientNetworkError(err) {
  if (!err || err.statusCode) return false;
  if (['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'EAI_AGAIN'].includes(err.code)) return true;
  return /socket hang up|ECONNRESET|EPIPE/i.test(String(err.message || ''));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function postJson(url, payload, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      reject(new Error('Некорректный адрес сервера друзей.'));
      return;
    }
    const isLocal = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
    const lib = parsed.protocol === 'https:' ? https : http;
    const agent = parsed.protocol === 'https:' ? secureAgent : isLocal ? localAgent : tunnelAgent;
    const body = Buffer.from(JSON.stringify(payload || {}), 'utf8');
    const req = lib.request(
      parsed,
      {
        method: 'POST',
        agent,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
          Accept: 'application/json',
          'User-Agent': 'UnityLauncher/1.0',
          Connection: 'keep-alive',
        },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > 2 * 1024 * 1024) {
            req.destroy(new Error('Слишком большой ответ сервера друзей.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try {
            data = JSON.parse(text);
          } catch {
            data = null;
          }
          const status = res.statusCode || 0;
          if (status >= 200 && status < 300 && data && typeof data === 'object') {
            resolve(data);
            return;
          }
          let message = data && data.error ? data.error : null;
          if (!message) {
            if (status === 404) message = 'Сервер не поддерживает друзей и чат. Нужен Node-сервер лаунчера (npm run server) — статический хостинг не подойдёт.';
            else if (status >= 300 && status < 400) message = 'Сервер друзей перенаправляет запрос. Проверьте адрес каталога (нужен точный URL API).';
            else message = `Сервер друзей ответил ошибкой ${status}.`;
          }
          const err = new Error(message);
          err.statusCode = status;
          reject(err);
        });
        res.on('error', reject);
      }
    );
    req.setTimeout(timeoutMs, () => {
      const err = new Error('Сервер друзей не отвечает.');
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function normalizeNick(raw) {
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
}

class SocialService {
  constructor({ store, getCatalogUrl, getSocialApiUrl, getServerUrl }) {
    this.store = store;
    this.getCatalogUrl = getCatalogUrl;
    this.getSocialApiUrl = getSocialApiUrl || null;
    this.getServerUrl = getServerUrl || null;
    this._local();
  }

  _local() {
    if (!this.store.data.social || typeof this.store.data.social !== 'object') {
      this.store.data.social = { id: crypto.randomUUID(), token: crypto.randomBytes(24).toString('hex'), nick: '', code: '' };
    }
    const local = this.store.data.social;
    if (!local.id) local.id = crypto.randomUUID();
    if (!local.token) local.token = crypto.randomBytes(24).toString('hex');
    if (typeof local.code !== 'string') local.code = '';
    if (!local.nick) local.nick = `Игрок-${local.id.slice(0, 4).toUpperCase()}`;
    return local;
  }

  _save() {
    try {
      this.store.save();
    } catch {
      /* ignore */
    }
  }

  _auth() {
    const local = this._local();
    return { id: local.id, token: local.token, nick: local.nick };
  }

  _remember(me) {
    if (!me || typeof me !== 'object') return;
    const local = this._local();
    let changed = false;
    if (me.code && local.code !== me.code) {
      local.code = me.code;
      changed = true;
    }
    if (changed) this._save();
  }

  _offline(error) {
    const local = this._local();
    return {
      online: false,
      error: typeof error === 'string' ? error : friendlyNetworkError(error),
      me: { id: local.id, nick: local.nick, code: local.code || '' },
      friends: [],
      incoming: [],
      outgoing: [],
      unread: {},
    };
  }

  _apiBase() {
    let base = null;
    // 1) Свой сервер друзей (хост) или адрес друга, введённый вручную.
    try {
      if (this.getServerUrl) base = this.getServerUrl();
    } catch {
      base = null;
    }
    // 2) Адрес соц-API из каталога (например, отдельный Worker).
    if (!base) {
      try {
        if (this.getSocialApiUrl) base = this.getSocialApiUrl();
      } catch {
        base = null;
      }
    }
    // 3) По умолчанию — /api/social/ на домене каталога.
    if (!base) base = socialBaseFromCatalog(this.getCatalogUrl());
    if (base && !base.endsWith('/')) base += '/';
    return base;
  }

  async _call(action, extra = {}, { offlineFallback = false, retryAuth = true } = {}) {
    const base = this._apiBase();
    if (!base) {
      const err = new Error('Адрес каталога не позволяет подключиться к серверу друзей.');
      if (offlineFallback) return this._offline(err.message);
      throw err;
    }
    const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/i.test(base);
    const timeoutMs = isLocal ? 8000 : 12000;
    const send = () => postJson(base + action, { ...this._auth(), ...extra }, timeoutMs);
    const sendWithRetry = async () => {
      // Бесплатный туннель иногда рвёт соединение — повторяем транзитные сетевые ошибки.
      const attempts = isLocal ? 1 : 3;
      let lastErr = null;
      for (let i = 0; i < attempts; i++) {
        try {
          return await send();
        } catch (err) {
          lastErr = err;
          if (!isTransientNetworkError(err) || i === attempts - 1) throw err;
          await sleep(350 + i * 400);
        }
      }
      throw lastErr;
    };
    try {
      const res = await sendWithRetry();
      this._remember(res.me);
      return res;
    } catch (err) {
      // Сервер могли перезапустить с пустой базой: один раз пересоздаём профиль и повторяем запрос.
      if (retryAuth && action !== 'sync' && err && err.statusCode === 401) {
        try {
          await postJson(base + 'sync', this._auth(), timeoutMs);
          const retried = await send();
          this._remember(retried.me);
          return retried;
        } catch (retryErr) {
          err = retryErr;
        }
      }
      if (offlineFallback) return this._offline(err && err.statusCode ? err.message : err);
      throw new Error(err && err.statusCode ? err.message : friendlyNetworkError(err));
    }
  }

  async sync() {
    return this._call('sync', {}, { offlineFallback: true, retryAuth: false });
  }

  async setNick(rawNick) {
    const nick = normalizeNick(rawNick);
    if (nick.length < 2) throw new Error('Ник должен содержать от 2 до 24 символов.');
    const local = this._local();
    local.nick = nick;
    this._save();
    try {
      return await this._call('sync', {}, { offlineFallback: false, retryAuth: false });
    } catch (err) {
      throw new Error(`Ник сохранён, но сервер друзей сейчас недоступен: ${err.message}`);
    }
  }

  async addFriend(rawCode) {
    const code = String(rawCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 8) throw new Error('Код друга должен состоять из 8 символов, например A7K2-9QMF.');
    return this._call('friend-request', { code });
  }

  async respondFriend(fromId, accept) {
    return this._call('friend-respond', { fromId: String(fromId || ''), accept: Boolean(accept) });
  }

  async removeFriend(friendId) {
    return this._call('friend-remove', { friendId: String(friendId || '') });
  }

  async getMessages(friendId) {
    return this._call('messages', { friendId: String(friendId || '') });
  }

  async sendMessage(friendId, text) {
    return this._call('send', { friendId: String(friendId || ''), text: String(text || '') });
  }
}

module.exports = { SocialService, socialBaseFromCatalog };
