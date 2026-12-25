'use strict';

/**
 * Приводит адрес сервера друга к виду http(s)://host:port/api/social/.
 * Принимает:
 *  - xxxx.pinggy-free.link:12345 (адрес из лаунчера друга, tcp:// тоже можно);
 *  - 26.106.69.17:47800 (Radmin VPN / Tailscale / LAN);
 *  - полный адрес http://host:port (добавит /api/social/);
 *  - готовый https://host/api/social/.
 */
function normalizeFriendServerAddress(input) {
  let raw = String(input || '').trim();
  if (!raw) throw new Error('Введите адрес сервера друга, например xxxx.pinggy-free.link:12345 или 26.106.69.17:47800.');
  if (raw.includes(' ') || raw.length > 300) throw new Error('Некорректный адрес сервера.');
  if (/^tcp:\/\//i.test(raw)) raw = `http://${raw.slice(6)}`;
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Некорректный адрес сервера. Пример: xxxx.pinggy-free.link:12345');
  }
  if (!u.hostname) throw new Error('Некорректный адрес сервера.');
  // Принимаем и полный адрес API, и просто host:port.
  if (/\/api\/social\/?$/i.test(u.pathname)) {
    u.pathname = '/api/social/';
    u.search = '';
    u.hash = '';
    const href = u.href;
    return href.endsWith('/') ? href : `${href}/`;
  }
  const proto = u.protocol === 'https:' ? 'https:' : 'http:';
  const port = u.port || (proto === 'https:' ? '443' : '80');
  return `${proto}//${u.hostname}:${port}/api/social/`;
}

module.exports = { normalizeFriendServerAddress };
