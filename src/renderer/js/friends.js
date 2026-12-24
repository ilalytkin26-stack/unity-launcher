import { app } from './state.js';
import { esc, icon } from './utils.js';

function initials(name) {
  const words = String(name || '?').trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return String(name || '?').slice(0, 2).toUpperCase();
}

function fmtClock(ts) {
  const d = new Date(Number(ts) || Date.now());
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function lastSeenText(friend) {
  if (!friend) return '';
  if (friend.online) return 'В сети';
  if (!friend.lastSeen) return 'Не в сети';
  const diff = Math.max(0, Date.now() - friend.lastSeen);
  if (diff < 60000) return 'Был(а) только что';
  if (diff < 3600000) return `Был(а) ${Math.floor(diff / 60000)} мин назад`;
  if (diff < 86400000) return `Был(а) ${Math.floor(diff / 3600000)} ч назад`;
  return `Был(а) ${new Date(friend.lastSeen).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })}`;
}

function avatarMarkup(name, online = null, extraClass = '') {
  const dot = online === null ? '' : `<span class="avatar__dot${online ? ' is-online' : ''}"></span>`;
  return `<span class="avatar ${extraClass}"><span class="avatar__text">${esc(initials(name))}</span>${dot}</span>`;
}

export function activeFriend() {
  const s = app.social;
  if (!s || !Array.isArray(s.friends) || !app.activeChatId) return null;
  return s.friends.find((f) => f.id === app.activeChatId) || null;
}

export function socialPillHtml() {
  const s = app.social;
  if (!s) return `${icon('refresh', 'spin')}Подключение…`;
  if (s.online) return `${icon('check')}Сервер друзей онлайн`;
  return `${icon('alert')}Сервер друзей недоступен`;
}

function serverBoxHtml() {
  const h = app.socialHost || { running: false, tunnel: { status: 'off' }, directAddresses: [] };
  const t = h.tunnel || { status: 'off' };
  let body = '';
  if (!h.running) {
    body += `<div class="server-box__row"><button class="btn btn--primary btn--sm" type="button" data-action="host-start">${icon('play')}Создать сервер друзей</button><span class="server-box__hint">Друг подключится по адресу — как в ArenaDuo</span></div>`;
  } else {
    if (t.status === 'ready' && t.address) {
      body += `<div class="server-address-row"><div class="server-address"><span>Адрес для друзей</span><code class="selectable">${esc(t.address)}</code></div><button class="btn btn--soft btn--sm" type="button" data-action="copy-server-address">${icon('copy')}Копировать</button></div>`;
    } else if (t.status === 'failed') {
      body += `<div class="server-box__warn">${icon('alert')}<span>Туннель не поднялся: ${esc(t.error || 'ошибка')}. Можно использовать прямой адрес (Radmin VPN / Tailscale / проброс порта) или повторить попытку.</span></div>`;
    } else {
      body += `<div class="server-box__starting"><span class="spinner"></span><span>Получаю публичный адрес туннеля (5–30 с)…</span></div>`;
    }
    if ((h.directAddresses || []).length) {
      body += `<div class="server-direct"><span class="server-direct__label">Прямые адреса (Radmin VPN / Tailscale / одна сеть):</span>${h.directAddresses
        .map((d) => `<code class="selectable" title="${esc(d.name)}">${esc(d.address)}</code>`)
        .join(' ')}</div>`;
    }
    body += `<div class="server-box__row"><button class="btn btn--ghost btn--sm" type="button" data-action="host-retry"${t.status === 'starting' ? ' disabled' : ''}>${icon('refresh')}${t.status === 'failed' ? 'Повторить туннель' : 'Перезапустить туннель'}</button><button class="btn btn--ghost btn--sm" type="button" data-action="host-stop">${icon('x')}Остановить сервер</button></div>`;
    body += `<div class="server-box__join-note">Пока вы хост — вы подключены к своему серверу. Друг вставляет адрес выше в поле «Подключиться к серверу друга».</div>`;
  }
  if (!h.running) {
    if (app.joinServerUrl) {
      const shown = String(app.joinServerUrl).replace(/^https?:\/\//, '').replace(/\/api\/social\/?$/, '');
      body += `<div class="server-box__connected"><span>${icon('check')}Подключено к серверу: <code class="selectable">${esc(shown)}</code></span><button class="btn btn--ghost btn--sm" type="button" data-action="social-disconnect">${icon('x')}Отключиться</button></div>`;
    } else {
      body += `<form id="join-server-form" class="join-server"><label class="field__label" for="join-server-input">Подключиться к серверу друга</label><div class="add-friend__row"><input id="join-server-input" class="input input--mono" placeholder="xxxx.pinggy-free.link:12345" maxlength="120" autocomplete="off" spellcheck="false" aria-label="Адрес сервера друга"><button class="btn btn--primary btn--square" type="submit" title="Подключиться" aria-label="Подключиться">${icon('arrow-right')}</button></div></form>`;
    }
  }
  return `<div class="server-box"><div class="server-box__title">${icon('users')} Сервер друзей</div>${body}</div>`;
}

export function friendsSideHtml() {
  const s = app.social;
  if (!s) {
    return `${serverBoxHtml()}<div class="friends-loading"><span class="spinner"></span><span>Подключаюсь к серверу друзей…</span></div>`;
  }
  const me = s.me || { nick: 'Игрок', code: '' };
  const online = !!s.online;
  const offlineNotice = online
    ? ''
    : `<div class="social-offline">${icon('alert')}<div><b>Сервер друзей недоступен</b><span>${esc(s.error || 'Нет связи с сервером.')}</span><small>Друзья и чат заработают, когда сервер каталога (npm run server) будет доступен. Лаунчер повторяет попытки автоматически.</small></div></div>`;

  const nameBlock = app.editingNick
    ? `<form id="nick-form" class="nick-form"><input id="nick-input" class="input input--sm" value="${esc(me.nick)}" maxlength="24" autocomplete="off" aria-label="Ваш ник"><button class="btn btn--primary btn--sm" type="submit">Сохранить</button><button class="btn btn--ghost btn--sm" type="button" data-action="cancel-nick">Отмена</button></form>`
    : `<div class="profile-card__name-row"><span class="profile-card__name">${esc(me.nick)}</span><button class="icon-btn icon-btn--sm" type="button" data-action="edit-nick" title="Изменить ник" aria-label="Изменить ник"${online ? '' : ' disabled'}>${icon('pencil')}</button></div>`;

  const profile = `<div class="profile-card">
    <div class="profile-card__top">
      ${avatarMarkup(me.nick, null, 'avatar--lg')}
      <div class="profile-card__info">
        ${nameBlock}
        <div class="profile-card__status"><span class="status-dot${online ? ' is-online' : ''}"></span>${online ? 'В сети на сервере друзей' : 'Локальный профиль'}</div>
      </div>
    </div>
    <div class="friend-code">
      <div><span class="friend-code__label">Ваш код друга</span><span class="friend-code__value selectable">${esc(me.code || '— — — —')}</span></div>
      <button class="btn btn--soft btn--sm" type="button" data-action="copy-code"${me.code ? '' : ' disabled'}>${icon('copy')}Копировать</button>
    </div>
    <div class="profile-card__hint">Передайте код другу — он введёт его в поле ниже, и вы сможете обмениваться сообщениями.</div>
  </div>`;

  const addForm = `<form id="add-friend-form" class="add-friend">
    <label class="field__label" for="friend-code-input">Добавить друга по коду</label>
    <div class="add-friend__row">
      <input id="friend-code-input" class="input input--mono" placeholder="${online ? 'A7K2-9QMF' : 'Сервер недоступен — код можно ввести'}" maxlength="12" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="Код друга">
      <button class="btn btn--primary btn--square" type="submit" title="Отправить заявку" aria-label="Отправить заявку">${icon('plus')}</button>
    </div>
    ${online ? '' : `<div class="field__hint">Поле работает — код можно ввести или вставить сейчас, а отправить заявку получится после восстановления связи с сервером.</div>`}
  </form>`;

  const incoming = s.incoming || [];
  const incomingHtml = incoming.length
    ? `<div class="friends-block">
        <div class="friends-block__title">Заявки в друзья <span class="pill pill--warn">${incoming.length}</span></div>
        ${incoming
          .map(
            (u) => `<div class="request-row">
              ${avatarMarkup(u.nick)}
              <div class="request-row__info"><b>${esc(u.nick)}</b><span>${esc(u.code)}</span></div>
              <button class="icon-btn icon-btn--sm request-row__accept" type="button" data-action="social-accept" data-id="${esc(u.id)}" title="Принять заявку" aria-label="Принять заявку">${icon('check')}</button>
              <button class="icon-btn icon-btn--sm icon-btn--danger" type="button" data-action="social-decline" data-id="${esc(u.id)}" title="Отклонить заявку" aria-label="Отклонить заявку">${icon('x')}</button>
            </div>`
          )
          .join('')}
      </div>`
    : '';

  const outgoing = s.outgoing || [];
  const outgoingHtml = outgoing.length
    ? `<div class="friends-block">
        <div class="friends-block__title">Исходящие заявки</div>
        ${outgoing.map((u) => `<div class="outgoing-row"><span class="status-dot"></span><span class="outgoing-row__name">${esc(u.nick)}</span><small>${esc(u.code)} · ждём ответа</small></div>`).join('')}
      </div>`
    : '';

  const friends = s.friends || [];
  const friendsHtml = `<div class="friends-block friends-block--grow">
    <div class="friends-block__title">Мои друзья${friends.length ? ` <span class="friends-block__count">${friends.length}</span>` : ''}</div>
    ${
      friends.length
        ? `<div class="friend-list">${friends
            .map((f) => {
              const unread = (s.unread && s.unread[f.id]) || 0;
              return `<div class="friend-row${app.activeChatId === f.id ? ' is-active' : ''}" data-action="open-chat" data-id="${esc(f.id)}" role="button" tabindex="0" aria-label="Открыть чат с ${esc(f.nick)}">
                ${avatarMarkup(f.nick, !!f.online)}
                <div class="friend-row__info"><b>${esc(f.nick)}</b><span>${esc(lastSeenText(f))}</span></div>
                ${unread ? `<span class="friend-row__unread">${unread > 99 ? '99+' : unread}</span>` : ''}
                <button class="icon-btn icon-btn--sm friend-row__remove" type="button" data-action="social-remove" data-id="${esc(f.id)}" title="Удалить из друзей" aria-label="Удалить из друзей">${icon('trash')}</button>
              </div>`;
            })
            .join('')}</div>`
        : `<div class="friends-empty">${icon('users')}<b>Пока нет друзей</b><span>Отправьте свой код другу или введите его код в поле выше.</span></div>`
    }
  </div>`;

  return `${serverBoxHtml()}${offlineNotice}${profile}${addForm}${incomingHtml}${outgoingHtml}${friendsHtml}`;
}

export function friendsLeftSig() {
  const s = app.social;
  if (!s) return 'null';
  const snap = {
    online: !!s.online,
    error: s.error || '',
    me: s.me || null,
    friends: (s.friends || []).map((f) => [f.id, f.nick, !!f.online, f.lastSeen ? Math.floor(f.lastSeen / 30000) : 0]),
    incoming: (s.incoming || []).map((u) => [u.id, u.nick]),
    outgoing: (s.outgoing || []).map((u) => [u.id, u.nick]),
    unread: s.unread || {},
    activeChatId: app.activeChatId,
    editingNick: !!app.editingNick,
    host: app.socialHost
      ? {
          running: !!app.socialHost.running,
          tunnel: app.socialHost.tunnel ? [app.socialHost.tunnel.status, app.socialHost.tunnel.address, app.socialHost.tunnel.error || ''] : null,
          direct: (app.socialHost.directAddresses || []).map((d) => d.address),
        }
      : null,
    joinUrl: app.joinServerUrl || '',
  };
  return JSON.stringify(snap);
}

export function chatHeaderHtml() {
  const f = activeFriend();
  if (!f) return '';
  const online = !!(app.social && app.social.online);
  return `<div class="chat-head__avatar">${avatarMarkup(f.nick, !!f.online && online)}</div>
    <div class="chat-head__info"><b>${esc(f.nick)}</b><span>${esc(online ? lastSeenText(f) : 'Сервер друзей недоступен')}</span></div>
    <span class="pill pill--info" title="Код друга">${esc(f.code)}</span>`;
}

export function chatMessagesMarkup() {
  if (app.chatLoading && app.chatMessages.length === 0) {
    return `<div class="chat-placeholder"><span class="spinner"></span><span>Загружаю сообщения…</span></div>`;
  }
  if (app.chatError && app.chatMessages.length === 0) {
    return `<div class="chat-placeholder chat-placeholder--error">${icon('alert')}<b>Не удалось загрузить сообщения</b><span>${esc(app.chatError)}</span></div>`;
  }
  if (!app.chatMessages.length) {
    return `<div class="chat-placeholder">${icon('chat')}<b>Сообщений пока нет</b><span>Напишите первое сообщение — оно появится у друга в чате.</span></div>`;
  }
  const meId = app.social && app.social.me ? app.social.me.id : null;
  return app.chatMessages
    .map((m) => {
      const own = m.from === meId;
      return `<div class="msg ${own ? 'msg--own' : 'msg--friend'}"><div class="msg__bubble selectable">${esc(m.text)}</div><div class="msg__time">${esc(fmtClock(m.at))}</div></div>`;
    })
    .join('');
}

export function chatPanelHtml() {
  const f = activeFriend();
  if (!f) {
    const hasFriends = app.social && Array.isArray(app.social.friends) && app.social.friends.length > 0;
    return `<div class="chat-empty">
      <div class="chat-empty__icon">${icon('chat')}</div>
      <h3>${hasFriends ? 'Выберите друга' : 'Начните с добавления друга'}</h3>
      <p>${hasFriends ? 'Откройте переписку в списке слева — новые сообщения и статус «в сети» обновляются автоматически.' : 'Поделитесь своим кодом или введите код друга слева, чтобы начать общение.'}</p>
    </div>`;
  }
  const online = !!(app.social && app.social.online);
  return `<div class="chat-head" id="chat-header">${chatHeaderHtml()}</div>
    <div class="chat-messages" id="chat-messages">${chatMessagesMarkup()}</div>
    <form class="chat-composer" id="chat-form">
      <input id="chat-input" class="input" type="text" placeholder="${online ? 'Напишите сообщение…' : 'Нет связи с сервером друзей…'}" maxlength="1000" autocomplete="off" aria-label="Сообщение"${online ? '' : ' disabled'}>
      <button class="btn btn--primary btn--square" type="submit" title="Отправить" aria-label="Отправить"${online ? '' : ' disabled'}>${icon('arrow-right')}</button>
    </form>`;
}

export function renderFriendsPage() {
  const s = app.social;
  const pillClass = s && s.online ? 'pill--success' : s ? 'pill--warn' : '';
  return `<div class="page friends-page">
    <section class="page-head">
      <div>
        <div class="eyebrow">${icon('users')} Сообщество</div>
        <h1 class="page-title">Друзья и чат</h1>
        <p class="page-lead">Добавляйте друзей по личному коду и обменивайтесь сообщениями прямо в лаунчере. Статус «в сети» и новые сообщения обновляются автоматически.</p>
      </div>
      <div class="page-head__side"><span class="pill ${pillClass}" id="social-status-pill">${socialPillHtml()}</span></div>
    </section>
    <div class="friends-layout">
      <aside class="friends-side" id="friends-side">${friendsSideHtml()}</aside>
      <section class="chat-panel" id="chat-panel">${chatPanelHtml()}</section>
    </div>
  </div>`;
}
