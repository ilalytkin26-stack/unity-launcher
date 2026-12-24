'use strict';

/**
 * Социальный API лаунчера: друзья по коду, заявки, чат, непрочитанные.
 * Хранит данные в JSON-файле (по умолчанию catalog-server/social-data.json).
 * Эндпоинты: POST /api/social/{sync|friend-request|friend-respond|friend-remove|messages|send}
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PREFIX = '/api/social/';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ONLINE_WINDOW_MS = 15000;
const MAX_MESSAGES = 500;

function createSocialApi({ dataFile, log } = {}) {
  const file = dataFile || path.join(__dirname, '..', 'catalog-server', 'social-data.json');
  let db = load();
  let saveTimer = null;

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && raw.users && typeof raw.users === 'object') {
        raw.messages = raw.messages || {};
        raw.nextMessageId = Number(raw.nextMessageId) || 1;
        return raw;
      }
    } catch {
      /* новый файл */
    }
    return { users: {}, messages: {}, nextMessageId: 1 };
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(db), 'utf8');
      fs.renameSync(tmp, file);
    } catch (err) {
      console.error('[social] Не удалось сохранить данные:', err.message);
    }
  }

  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      save();
    }, 40);
  }

  function fail(status, message) {
    const err = new Error(message);
    err.statusCode = status;
    err.userMessage = message;
    return err;
  }

  function formatCode(code) {
    const c = String(code || '');
    return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
  }

  function normalizeCode(input) {
    return String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  function cleanNick(nick, fallback) {
    const s = String(nick || '')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 24);
    return s.length >= 2 ? s : fallback;
  }

  function validId(id) {
    return typeof id === 'string' && /^[a-zA-Z0-9_-]{8,64}$/.test(id);
  }

  function validToken(token) {
    return typeof token === 'string' && /^[a-f0-9]{32,96}$/i.test(token);
  }

  function newCode() {
    for (let attempt = 0; attempt < 100; attempt++) {
      let code = '';
      for (let i = 0; i < 8; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
      if (!Object.values(db.users).some((u) => u.code === code)) return code;
    }
    throw new Error('Не удалось сгенерировать код друга');
  }

  function convKey(a, b) {
    return [a, b].sort().join('|');
  }

  function publicUser(u, now) {
    return {
      id: u.id,
      nick: u.nick,
      code: formatCode(u.code),
      online: now - (u.lastSeen || 0) < ONLINE_WINDOW_MS,
      lastSeen: u.lastSeen || 0,
    };
  }

  function snapshot(user) {
    const now = Date.now();
    const friends = (user.friends || [])
      .map((id) => db.users[id])
      .filter(Boolean)
      .map((u) => publicUser(u, now))
      .sort((a, b) => Number(b.online) - Number(a.online) || a.nick.localeCompare(b.nick, 'ru'));
    const incoming = (user.incoming || [])
      .map((id) => db.users[id])
      .filter(Boolean)
      .map((u) => ({ id: u.id, nick: u.nick, code: formatCode(u.code) }));
    const outgoing = (user.outgoing || [])
      .map((id) => db.users[id])
      .filter(Boolean)
      .map((u) => ({ id: u.id, nick: u.nick, code: formatCode(u.code) }));
    const unread = {};
    for (const fid of user.friends || []) {
      const list = db.messages[convKey(user.id, fid)] || [];
      const lastRead = (user.lastRead && user.lastRead[fid]) || 0;
      let count = 0;
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].id <= lastRead) break;
        if (list[i].from === fid) count += 1;
      }
      if (count > 0) unread[fid] = count;
    }
    return {
      online: true,
      me: { id: user.id, nick: user.nick, code: formatCode(user.code) },
      friends,
      incoming,
      outgoing,
      unread,
      serverTime: now,
    };
  }

  function touch(body) {
    const id = body && body.id;
    const token = typeof (body && body.token) === 'string' ? body.token.toLowerCase() : '';
    if (!validId(id) || !validToken(token)) throw fail(400, 'Некорректный идентификатор профиля.');
    const user = db.users[id];
    if (!user || user.token !== token) throw fail(401, 'Профиль не найден на сервере. Подождите пару секунд — лаунчер восстановит его автоматически.');
    user.lastSeen = Date.now();
    return user;
  }

  function createOrUpdate(body) {
    const id = body && body.id;
    const token = typeof (body && body.token) === 'string' ? body.token.toLowerCase() : '';
    if (!validId(id) || !validToken(token)) throw fail(400, 'Некорректный идентификатор профиля.');
    let user = db.users[id];
    if (!user) {
      user = {
        id,
        token,
        nick: cleanNick(body.nick, `Игрок-${id.slice(0, 4).toUpperCase()}`),
        code: newCode(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        friends: [],
        incoming: [],
        outgoing: [],
        lastRead: {},
        sendTimes: [],
      };
      db.users[id] = user;
    } else {
      if (user.token !== token) throw fail(401, 'Неверный токен профиля.');
      user.lastSeen = Date.now();
      if (typeof body.nick === 'string' && body.nick.trim().length >= 2) {
        user.nick = cleanNick(body.nick, user.nick);
      }
    }
    scheduleSave();
    return user;
  }

  function addFriends(a, b) {
    if (!a.friends.includes(b.id)) a.friends.push(b.id);
    if (!b.friends.includes(a.id)) b.friends.push(a.id);
    a.incoming = a.incoming.filter((x) => x !== b.id);
    b.incoming = b.incoming.filter((x) => x !== a.id);
    a.outgoing = a.outgoing.filter((x) => x !== b.id);
    b.outgoing = b.outgoing.filter((x) => x !== a.id);
  }

  const handlers = {
    sync(body) {
      return snapshot(createOrUpdate(body));
    },

    'friend-request'(body) {
      const user = touch(body);
      const code = normalizeCode(body.code);
      if (code.length !== 8) throw fail(400, 'Код друга должен состоять из 8 символов, например A7K2-9QMF.');
      const target = Object.values(db.users).find((u) => u.code === code);
      if (!target) throw fail(404, 'Пользователь с таким кодом не найден. Проверьте код друга.');
      if (target.id === user.id) throw fail(400, 'Нельзя добавить самого себя.');
      if (user.friends.includes(target.id)) throw fail(409, 'Этот игрок уже у вас в друзьях.');
      if (user.outgoing.includes(target.id)) throw fail(409, 'Заявка уже отправлена — дождитесь ответа.');
      if ((user.outgoing || []).length >= 50 || (user.incoming || []).length >= 50) throw fail(429, 'Слишком много заявок. Обработайте текущие.');
      let notice = 'sent';
      if (user.incoming.includes(target.id)) {
        addFriends(user, target);
        notice = 'accepted';
      } else {
        user.outgoing.push(target.id);
        target.incoming.push(user.id);
      }
      save();
      return { ...snapshot(user), notice };
    },

    'friend-respond'(body) {
      const user = touch(body);
      const fromId = String(body.fromId || '');
      if (!user.incoming.includes(fromId)) throw fail(404, 'Заявка не найдена или уже обработана.');
      const other = db.users[fromId];
      const accept = Boolean(body.accept);
      if (accept && other) {
        addFriends(user, other);
      } else {
        user.incoming = user.incoming.filter((x) => x !== fromId);
        if (other) other.outgoing = other.outgoing.filter((x) => x !== user.id);
      }
      save();
      return { ...snapshot(user), notice: accept ? 'accepted' : 'declined' };
    },

    'friend-remove'(body) {
      const user = touch(body);
      const friendId = String(body.friendId || '');
      if (!user.friends.includes(friendId)) throw fail(404, 'Этот игрок не у вас в друзьях.');
      user.friends = user.friends.filter((x) => x !== friendId);
      const other = db.users[friendId];
      if (other) other.friends = other.friends.filter((x) => x !== user.id);
      save();
      return snapshot(user);
    },

    messages(body) {
      const user = touch(body);
      const friendId = String(body.friendId || '');
      if (!user.friends.includes(friendId)) throw fail(403, 'Чат доступен только с друзьями.');
      const list = db.messages[convKey(user.id, friendId)] || [];
      user.lastRead = user.lastRead || {};
      user.lastRead[friendId] = list.length ? list[list.length - 1].id : 0;
      scheduleSave();
      return { ...snapshot(user), messages: list };
    },

    send(body) {
      const user = touch(body);
      const friendId = String(body.friendId || '');
      if (!user.friends.includes(friendId)) throw fail(403, 'Чат доступен только с друзьями.');
      const text = String(body.text || '')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
        .trim()
        .slice(0, 1000);
      if (!text) throw fail(400, 'Сообщение не может быть пустым.');
      const now = Date.now();
      user.sendTimes = (user.sendTimes || []).filter((t) => now - t < 10000);
      if (user.sendTimes.length >= 15) throw fail(429, 'Слишком много сообщений подряд — подождите несколько секунд.');
      user.sendTimes.push(now);
      const key = convKey(user.id, friendId);
      const list = db.messages[key] || (db.messages[key] = []);
      const message = { id: db.nextMessageId++, from: user.id, text, at: now };
      list.push(message);
      if (list.length > MAX_MESSAGES) list.splice(0, list.length - MAX_MESSAGES);
      user.lastRead = user.lastRead || {};
      user.lastRead[friendId] = message.id;
      scheduleSave();
      return { ...snapshot(user), message };
    },
  };

  function sendJson(res, status, data) {
    const body = Buffer.from(JSON.stringify(data), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    });
    res.end(body);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > 64 * 1024) {
          reject(fail(413, 'Слишком большой запрос.'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve(raw ? JSON.parse(raw) : {});
        } catch {
          reject(fail(400, 'Некорректный JSON в запросе.'));
        }
      });
      req.on('error', reject);
    });
  }

  async function handle(req, res, pathname) {
    const action = pathname.slice(PREFIX.length).replace(/\/+$/, '');
    try {
      if (req.method === 'OPTIONS') {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method !== 'POST') throw fail(405, 'Метод не поддерживается.');
      const handler = handlers[action];
      if (!handler) throw fail(404, 'Неизвестный метод социального API.');
      const body = await readJson(req);
      const result = handler(body || {});
      sendJson(res, 200, result);
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500 && log) log('[social] Ошибка:', err.message);
      sendJson(res, status, { error: err.userMessage || (status >= 500 ? 'Внутренняя ошибка сервера друзей.' : err.message) });
    }
  }

  return { handle, isSocialPath: (pathname) => pathname.startsWith(PREFIX) };
}

module.exports = { createSocialApi };
