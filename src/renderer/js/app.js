import { app, games, getGame, getInstalled } from './state.js';
import { esc, icon, cleanError, fmtBytes, fmtDate, pluralGames } from './utils.js';
import { gameModalMarkup, confirmModalMarkup, updateProgressDom, updateModProgressDom } from './components.js';
import {
  PAGE_META,
  renderHome,
  renderCatalog,
  renderLibrary,
  renderDownloads,
  renderSettings,
  catalogGridHtml,
  genreChipsHtml,
} from './pages.js';
import {
  renderFriendsPage,
  friendsSideHtml,
  chatPanelHtml,
  chatHeaderHtml,
  chatMessagesMarkup,
  friendsLeftSig,
  socialPillHtml,
} from './friends.js';

const api = window.launcher;
const pageEl = document.getElementById('page');
const modalRoot = document.getElementById('modal-root');
const toastRoot = document.getElementById('toast-root');
const bootEl = document.getElementById('boot-screen');

function applyCatalogState(catalogState) {
  if (!catalogState || !catalogState.catalog) return;
  app.catalog = catalogState.catalog;
  app.catalogMeta = catalogState.meta || {};
  if (app.genre !== 'all' && !games().some((g) => g.genre === app.genre)) app.genre = 'all';
}

function renderSidebar() {
  document.querySelectorAll('.nav__item[data-nav]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.nav === app.page);
  });
  const installedCount = Object.keys((app.state && app.state.installed) || {}).length;
  const libBadge = document.getElementById('nav-library-count');
  if (libBadge) {
    libBadge.hidden = installedCount === 0;
    libBadge.textContent = String(installedCount);
  }
  const jobsCount = Object.keys((app.state && app.state.downloads) || {}).length;
  const dlBadge = document.getElementById('nav-downloads-count');
  if (dlBadge) {
    dlBadge.hidden = jobsCount === 0;
    dlBadge.textContent = String(jobsCount);
  }
  const unread = app.social && app.social.unread ? Object.values(app.social.unread).reduce((sum, n) => sum + (Number(n) || 0), 0) : 0;
  const friendsBadge = document.getElementById('nav-friends-count');
  if (friendsBadge) {
    friendsBadge.hidden = unread === 0;
    friendsBadge.textContent = unread > 99 ? '99+' : String(unread);
  }
  const storage = (app.state && app.state.storage) || {};
  const used = storage.usedBytes || 0;
  const free = storage.freeBytes || 0;
  const total = storage.totalBytes || used + free;
  const pct = total > 0 ? Math.max(2, Math.min(100, (used / total) * 100)) : 0;
  const card = document.getElementById('storage-card');
  if (card) {
    card.innerHTML = `<div class="storage-card__row"><span>${icon('drive')}Библиотека</span><b>${esc(fmtBytes(used))}</b></div>
      <div class="storage-bar"><span style="width:${pct.toFixed(1)}%"></span></div>
      <div class="storage-card__hint">Свободно ${esc(fmtBytes(free))} на диске</div>`;
  }
}

function renderTopbar() {
  const meta = PAGE_META[app.page] || PAGE_META.home;
  const title = document.getElementById('topbar-title');
  const subtitle = document.getElementById('topbar-subtitle');
  if (title) title.textContent = meta.title;
  if (subtitle) subtitle.textContent = meta.subtitle;

  const pill = document.getElementById('catalog-pill');
  const pillText = document.getElementById('catalog-pill-text');
  if (!pill || !pillText) return;
  const remote = app.catalogMeta && app.catalogMeta.source === 'remote';
  pill.classList.toggle('is-online', remote && !app.refreshing);
  pill.classList.toggle('is-local', !remote && !app.refreshing);
  pill.classList.toggle('is-loading', app.refreshing);
  pill.disabled = app.refreshing;
  if (app.refreshing) {
    pillText.textContent = 'Обновляю каталог…';
    pill.title = 'Запрашиваю каталог с сервера';
  } else if (remote) {
    pillText.textContent = 'Каталог онлайн';
    pill.title = `${app.catalogMeta.url} · обновлён ${fmtDate(app.catalogMeta.updatedAt || app.catalogMeta.loadedAt, { withTime: true })}`;
  } else {
    pillText.textContent = 'Локальный каталог';
    pill.title = `Сервер каталога недоступен${app.catalogMeta && app.catalogMeta.error ? `: ${app.catalogMeta.error}` : ''}. Нажмите, чтобы повторить.`;
  }
}

function chatSigValue() {
  if (app.activeChatId) return app.activeChatId;
  return app.social && Array.isArray(app.social.friends) && app.social.friends.length > 0 ? 'empty-has-friends' : 'none';
}

function pageHtml() {
  switch (app.page) {
    case 'catalog':
      return renderCatalog();
    case 'library':
      return renderLibrary();
    case 'downloads':
      return renderDownloads();
    case 'friends':
      return renderFriendsPage();
    case 'settings':
      return renderSettings();
    default:
      return renderHome();
  }
}

function renderPage() {
  pageEl.innerHTML = pageHtml();
  if (app.page === 'friends') {
    app.friendsLeftSig = friendsLeftSig();
    app.chatSig = chatSigValue();
    const box = document.getElementById('chat-messages');
    if (box) box.scrollTop = box.scrollHeight;
  }
}

function updateCatalogGrid() {
  if (app.page !== 'catalog') return;
  const grid = document.getElementById('catalog-grid');
  if (grid) grid.innerHTML = catalogGridHtml();
  const chips = document.getElementById('genre-chips');
  if (chips) chips.innerHTML = genreChipsHtml();
}

function renderModal() {
  if (!app.modal) {
    modalRoot.innerHTML = '';
    return;
  }
  let html = '';
  if (app.modal.type === 'game') {
    const game = getGame(app.modal.id);
    if (!game) {
      app.modal = null;
      modalRoot.innerHTML = '';
      return;
    }
    html = gameModalMarkup(game);
  } else if (app.modal.type === 'confirm') {
    html = confirmModalMarkup(app.modal);
  }
  if (!html) {
    modalRoot.innerHTML = '';
    return;
  }
  const oldModal = modalRoot.querySelector('.modal');
  const oldScroll = oldModal ? oldModal.scrollTop : 0;
  modalRoot.innerHTML = html;
  const fresh = modalRoot.querySelector('.modal');
  if (fresh) fresh.scrollTop = oldScroll;
}

function renderAll({ force = false, keepScroll = true } = {}) {
  if (!app.state || !app.catalog) return;
  const prevScroll = pageEl.scrollTop;
  renderSidebar();
  renderTopbar();

  const active = document.activeElement;
  const formFocused = !!(active && pageEl.contains(active) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName));

  if (app.page === 'catalog' && !force) {
    updateCatalogGrid();
  } else if (!((app.page === 'settings' || app.page === 'friends') && !force && formFocused)) {
    renderPage();
  }
  renderModal();
  if (keepScroll) pageEl.scrollTop = prevScroll;
}

function updateWindowState() {
  const active = document.activeElement;
  const tag = active && active.tagName;
  if ((app.page === 'settings' || app.page === 'friends') && pageEl.contains(active) && (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')) {
    renderSidebar();
    renderTopbar();
    renderModal();
    return;
  }
  renderAll({ force: false });
}

function showToast(level, message, timeout = 5200) {
  const kind = ['success', 'error', 'info'].includes(level) ? level : 'info';
  const el = document.createElement('div');
  el.className = `toast toast--${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.innerHTML = `<span class="toast__icon">${icon(kind === 'success' ? 'check' : kind === 'error' ? 'alert' : 'info')}</span><span class="toast__text"></span>`;
  el.querySelector('.toast__text').textContent = String(message || '');
  const dismiss = () => {
    if (el.classList.contains('is-leaving')) return;
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 240);
  };
  el.addEventListener('click', dismiss);
  toastRoot.appendChild(el);
  while (toastRoot.children.length > 4) toastRoot.firstElementChild.remove();
  setTimeout(dismiss, timeout);
}

function handleProgress(job) {
  if (!job || !job.gameId || !app.state) return;
  if (job.removed) {
    delete app.state.downloads[job.gameId];
    renderAll({ force: false });
    return;
  }
  app.state.downloads[job.gameId] = job;
  updateProgressDom(job);
}

function handleModProgress(job) {
  if (!job || !job.key || !app.state) return;
  app.state.modJobs = app.state.modJobs || {};
  updateModProgressDom(job);
  if (job.removed) {
    delete app.state.modJobs[job.key];
    renderModal();
    return;
  }
  app.state.modJobs[job.key] = job;
}

function handleEvent(ev) {
  if (!ev || !app.state) return;
  if (ev.type === 'state') {
    app.state = ev.state;
    updateWindowState();
  } else if (ev.type === 'catalog') {
    applyCatalogState(ev.catalog);
    const active = document.activeElement;
    const settingsTyping = app.page === 'settings' && active && pageEl.contains(active) && active.tagName === 'INPUT';
    renderAll({ force: app.page === 'catalog' || !settingsTyping });
  } else if (ev.type === 'progress') {
    handleProgress(ev.job);
  } else if (ev.type === 'mod-progress') {
    handleModProgress(ev.job);
  } else if (ev.type === 'social-host') {
    applySocialHostInfo(ev);
    if (app.page === 'friends') updateFriendsDom();
  } else if (ev.type === 'toast') {
    showToast(ev.level || 'info', ev.message);
  }
}

function navigate(page) {
  if (!PAGE_META[page]) page = 'home';
  app.page = page;
  renderAll({ force: true, keepScroll: false });
  pageEl.scrollTop = 0;
  pageEl.focus({ preventScroll: true });
  if (page === 'friends') {
    refreshSocial();
    refreshSocialHostStatus();
  }
}

function openModal(modal) {
  app.lastFocus = document.activeElement;
  app.modal = modal;
  renderModal();
  const closeBtn = modalRoot.querySelector('.modal__close');
  if (closeBtn) closeBtn.focus({ preventScroll: true });
}

function closeModal() {
  if (!app.modal) return;
  app.modal = null;
  modalRoot.innerHTML = '';
  const last = app.lastFocus;
  app.lastFocus = null;
  if (last && typeof last.focus === 'function' && document.contains(last)) last.focus({ preventScroll: true });
}

function openGame(id) {
  if (!getGame(id)) return;
  openModal({ type: 'game', id });
}

async function guard(key, fn) {
  if (app.pending.has(key)) return;
  app.pending.add(key);
  try {
    await fn();
  } catch (err) {
    showToast('error', cleanError(err));
  } finally {
    app.pending.delete(key);
  }
}

async function refreshCatalog() {
  if (app.refreshing) return;
  app.refreshing = true;
  renderTopbar();
  try {
    const catState = await api.refreshCatalog();
    applyCatalogState(catState);
    if (app.catalogMeta.source === 'remote') {
      showToast('success', `Каталог обновлён: ${pluralGames(games().length)} с сервера`);
    } else {
      showToast('error', `Сервер каталога недоступен — показан встроенный каталог${app.catalogMeta.error ? `: ${app.catalogMeta.error}` : ''}`, 7000);
    }
  } catch (err) {
    showToast('error', `Не удалось обновить каталог: ${cleanError(err)}`);
  } finally {
    app.refreshing = false;
    renderAll({ force: app.page === 'settings' || app.page === 'catalog' });
  }
}

async function scanLibrary() {
  if (app.scanning) return;
  app.scanning = true;
  renderAll({ force: true });
  try {
    const result = await api.scanLibrary();
    if (result.added > 0) {
      showToast('success', `Проверено Unity-сборок: ${result.found}. Добавлено в библиотеку: ${result.added}.`);
    } else if (result.found > 0) {
      showToast('info', `Найдено Unity-сборок: ${result.found}, новых нет — все уже в библиотеке.`);
    } else {
      showToast('info', 'Готовые Unity-сборки не найдены. Добавьте папку с играми в настройках.');
    }
  } catch (err) {
    showToast('error', `Ошибка поиска игр: ${cleanError(err)}`);
  } finally {
    app.scanning = false;
    renderAll({ force: true });
  }
}

function askUninstall(id) {
  const game = getGame(id);
  const inst = getInstalled(id);
  if (!game || !inst) return;
  if (app.state.running && app.state.running.includes(id)) {
    showToast('info', 'Игра запущена. Закройте её перед удалением.');
    return;
  }
  const local = inst.source === 'local';
  openModal({
    type: 'confirm',
    iconName: local ? 'folder' : 'trash',
    tone: local ? 'info' : 'danger',
    title: local ? `Убрать «${game.title}» из лаунчера?` : `Удалить «${game.title}»?`,
    text: local
      ? 'Файлы игры на диске останутся нетронутыми — лаунчер просто перестанет показывать эту сборку в библиотеке.'
      : 'Игра будет перемещена в корзину вместе с файлами в папке библиотеки. Если сохранения лежат внутри папки игры, они тоже удалятся.',
    confirmLabel: local ? 'Убрать из лаунчера' : 'Удалить игру',
    confirmAction: 'confirm-uninstall',
    gameId: id,
  });
}

async function confirmUninstall(id) {
  const game = getGame(id);
  closeModal();
  await guard(`uninstall:${id}`, async () => {
    const res = await api.uninstallGame(id);
    if (res && res.removed === 'local') showToast('success', `«${game ? game.title : 'Игра'}» убрана из лаунчера. Файлы на диске не тронуты.`);
    else showToast('success', `«${game ? game.title : 'Игра'}» удалена — папка перемещена в корзину.`);
  });
}

// ---------- Друзья и чат ----------
function socialSnapshot(res) {
  const { messages, message, notice, ...snap } = res || {};
  return { snap, messages, notice };
}

function updateSocialPill() {
  const pill = document.getElementById('social-status-pill');
  if (!pill) return;
  pill.className = `pill ${app.social && app.social.online ? 'pill--success' : app.social ? 'pill--warn' : ''}`;
  pill.innerHTML = socialPillHtml();
}

function applySocialSnapshot(res) {
  const { snap } = socialSnapshot(res);
  if (!snap || !snap.me) return;
  app.social = snap;
  if (app.activeChatId && !(snap.friends || []).some((f) => f.id === app.activeChatId)) {
    app.activeChatId = null;
    app.chatMessages = [];
    app.chatLastId = 0;
    app.chatError = null;
    app.chatLoading = false;
    app.chatSig = null;
  }
  renderSidebar();
  if (app.page === 'friends') updateFriendsDom();
}

function applySocialHostInfo(info) {
  if (!info || typeof info !== 'object') return;
  if (Object.prototype.hasOwnProperty.call(info, 'host')) app.socialHost = info.host || null;
  if (Object.prototype.hasOwnProperty.call(info, 'joinUrl')) app.joinServerUrl = info.joinUrl || null;
  if (Object.prototype.hasOwnProperty.call(info, 'serverUrl')) app.serverUrl = info.serverUrl || null;
}

async function refreshSocialHostStatus() {
  try {
    const info = await api.socialServerStatus();
    applySocialHostInfo(info);
    if (app.page === 'friends') updateFriendsDom();
  } catch {
    /* ignore */
  }
}

function renderChatArea(scroll = false) {
  const box = document.getElementById('chat-messages');
  if (!box) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 90;
  const prevTop = box.scrollTop;
  box.innerHTML = chatMessagesMarkup();
  if (scroll || nearBottom) box.scrollTop = box.scrollHeight;
  else box.scrollTop = prevTop;
}

function updateComposerState() {
  const input = document.getElementById('chat-input');
  const btn = document.querySelector('#chat-form button[type="submit"]');
  const online = !!(app.social && app.social.online);
  if (input) {
    input.disabled = !online;
    input.placeholder = online ? 'Напишите сообщение…' : 'Нет связи с сервером друзей…';
  }
  if (btn) btn.disabled = !online;
}

function updateFriendsDom() {
  if (app.page !== 'friends') return;
  const side = document.getElementById('friends-side');
  if (!side) return;
  const online = !!(app.social && app.social.online);
  if (app.activeChatId && !online) {
    app.chatLoading = false;
    if (app.chatMessages.length === 0) app.chatError = (app.social && app.social.error) || 'Сервер друзей недоступен.';
  }

  const leftSig = friendsLeftSig();
  if (leftSig !== app.friendsLeftSig) {
    const activeEl = document.activeElement;
    const codeInput = document.getElementById('friend-code-input');
    const codeVal = codeInput ? codeInput.value : '';
    const codeFocused = activeEl === codeInput;
    const nickInput = document.getElementById('nick-input');
    const nickVal = nickInput ? nickInput.value : '';
    const nickFocused = activeEl === nickInput;
    const joinInput = document.getElementById('join-server-input');
    const joinVal = joinInput ? joinInput.value : '';
    const joinFocused = activeEl === joinInput;
    side.innerHTML = friendsSideHtml();
    app.friendsLeftSig = leftSig;
    const newJoin = document.getElementById('join-server-input');
    if (newJoin) {
      newJoin.value = joinVal;
      if (joinFocused) {
        newJoin.focus();
        try { newJoin.setSelectionRange(joinVal.length, joinVal.length); } catch { /* ignore */ }
      }
    }
    const newCode = document.getElementById('friend-code-input');
    if (newCode) {
      newCode.value = codeVal;
      if (codeFocused) {
        newCode.focus();
        try { newCode.setSelectionRange(codeVal.length, codeVal.length); } catch { /* ignore */ }
      }
    }
    const newNick = document.getElementById('nick-input');
    if (newNick) {
      newNick.value = nickVal;
      if (nickFocused) {
        newNick.focus();
        try { newNick.setSelectionRange(nickVal.length, nickVal.length); } catch { /* ignore */ }
      }
    }
  }
  updateSocialPill();

  const panel = document.getElementById('chat-panel');
  if (!panel) return;
  const sig = chatSigValue();
  if (sig !== app.chatSig) {
    panel.innerHTML = chatPanelHtml();
    app.chatSig = sig;
    renderChatArea(true);
    if (app.activeChatId && app.chatLoading && online) refreshChatMessages({ scroll: true });
    return;
  }
  const header = document.getElementById('chat-header');
  if (header) header.innerHTML = chatHeaderHtml();
  updateComposerState();
  if (app.activeChatId && app.chatError && app.chatMessages.length === 0 && !app.chatLoading) renderChatArea(false);
}

async function refreshChatMessages({ scroll = false, force = false } = {}) {
  const friendId = app.activeChatId;
  if (!friendId || !app.social || !app.social.online) return;
  try {
    const res = await api.socialMessages(friendId);
    if (app.activeChatId !== friendId) return;
    const { snap, messages = [] } = socialSnapshot(res);
    app.social = snap;
    app.chatError = null;
    app.chatLoading = false;
    const lastId = messages.length ? messages[messages.length - 1].id : 0;
    const changed = force || lastId !== app.chatLastId || messages.length !== app.chatMessages.length;
    app.chatMessages = messages;
    app.chatLastId = lastId;
    if (changed) renderChatArea(scroll);
    renderSidebar();
    updateFriendsDom();
  } catch (err) {
    if (app.activeChatId !== friendId) return;
    app.chatLoading = false;
    app.chatError = cleanError(err);
    renderChatArea(false);
  }
}

async function refreshSocial() {
  if (app.socialBusy) return;
  app.socialBusy = true;
  try {
    const res = await api.socialSync();
    app.social = res;
    if (app.activeChatId && !(res.friends || []).some((f) => f.id === app.activeChatId)) {
      app.activeChatId = null;
      app.chatMessages = [];
      app.chatLastId = 0;
      app.chatError = null;
      app.chatLoading = false;
    }
    renderSidebar();
    if (app.page === 'friends') {
      updateFriendsDom();
      if (app.activeChatId && app.social.online) await refreshChatMessages();
    }
  } catch (err) {
    if (!app.social || app.social.online) {
      app.social = {
        online: false,
        error: cleanError(err),
        me: (app.social && app.social.me) || null,
        friends: [],
        incoming: [],
        outgoing: [],
        unread: {},
      };
    }
    renderSidebar();
    if (app.page === 'friends') updateFriendsDom();
  } finally {
    app.socialBusy = false;
  }
}

function openChat(friendId) {
  if (!app.social || !(app.social.friends || []).some((f) => f.id === friendId)) return;
  if (app.activeChatId === friendId) {
    refreshChatMessages({ scroll: true, force: true });
    return;
  }
  app.activeChatId = friendId;
  app.chatMessages = [];
  app.chatLastId = 0;
  app.chatError = null;
  app.chatLoading = !!(app.social && app.social.online);
  app.chatSig = null;
  updateFriendsDom();
}

async function copyText(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* попробуем запасной способ */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

async function connectFriendServerFromForm() {
  const input = document.getElementById('join-server-input');
  if (!input) return;
  const address = input.value.trim();
  if (!address) {
    showToast('info', 'Введите адрес сервера друга, например xxxx.pinggy-free.link:12345.');
    input.focus();
    return;
  }
  await guard('social-connect', async () => {
    const info = await api.socialConnectServer(address);
    if (info && info.social) app.social = info.social;
    applySocialHostInfo(info);
    app.friendsLeftSig = '';
    if (app.page === 'friends') updateFriendsDom();
    showToast('success', 'Подключено к серверу друга — теперь можно обмениваться кодами и общаться.');
    refreshSocial();
  });
}

async function addFriendFromForm() {
  const input = document.getElementById('friend-code-input');
  if (!input) return;
  const code = input.value.trim();
  if (!code) {
    showToast('info', 'Введите код друга, например A7K2-9QMF.');
    input.focus();
    return;
  }
  if (!app.social || !app.social.online) {
    showToast('error', `Сервер друзей недоступен — отправить заявку пока нельзя. Код сохранён в поле. ${app.social && app.social.error ? app.social.error : ''}`.trim(), 6500);
    input.focus();
    return;
  }
  await guard('social-add', async () => {
    const res = await api.socialAddFriend(code);
    applySocialSnapshot(res);
    if (res.notice === 'accepted') showToast('success', 'Теперь вы друзья! Можно начинать переписку.');
    else showToast('success', 'Заявка в друзья отправлена.');
    const fresh = document.getElementById('friend-code-input');
    if (fresh) fresh.value = '';
  });
}

async function respondFriend(friendId, accept) {
  await guard(`social-respond:${friendId}`, async () => {
    const res = await api.socialRespond(friendId, accept);
    applySocialSnapshot(res);
    showToast(accept ? 'success' : 'info', accept ? 'Заявка принята — теперь вы друзья!' : 'Заявка отклонена.');
  });
}

function askSocialRemove(friendId) {
  const friend = ((app.social && app.social.friends) || []).find((f) => f.id === friendId);
  if (!friend) return;
  openModal({
    type: 'confirm',
    iconName: 'users',
    tone: 'danger',
    title: `Удалить «${friend.nick}» из друзей?`,
    text: 'Вы больше не сможете писать друг другу, пока снова не добавите этого игрока по коду. История переписки останется на сервере.',
    confirmLabel: 'Удалить из друзей',
    confirmAction: 'social-remove-confirm',
    gameId: friendId,
  });
}

async function confirmSocialRemove(friendId) {
  closeModal();
  await guard(`social-remove:${friendId}`, async () => {
    const res = await api.socialRemoveFriend(friendId);
    if (app.activeChatId === friendId) {
      app.activeChatId = null;
      app.chatMessages = [];
      app.chatLastId = 0;
      app.chatError = null;
      app.chatLoading = false;
      app.chatSig = null;
    }
    applySocialSnapshot(res);
    showToast('info', 'Игрок удалён из друзей.');
  });
}

async function saveNickFromForm() {
  const input = document.getElementById('nick-input');
  if (!input) return;
  const nick = input.value.trim();
  if (nick.length < 2) {
    showToast('error', 'Ник должен содержать от 2 до 24 символов.');
    input.focus();
    return;
  }
  await guard('social-nick', async () => {
    const res = await api.socialSetNick(nick);
    app.editingNick = false;
    applySocialSnapshot(res);
    showToast('success', 'Ник обновлён.');
  });
}

async function sendChatMessage() {
  const input = document.getElementById('chat-input');
  const friendId = app.activeChatId;
  if (!input || !friendId) return;
  const text = input.value.trim();
  if (!text) return;
  if (app.pending.has('chat-send')) return;
  app.pending.add('chat-send');
  try {
    const res = await api.socialSend(friendId, text);
    input.value = '';
    const { snap } = socialSnapshot(res);
    if (snap && snap.me) app.social = snap;
    await refreshChatMessages({ scroll: true, force: true });
    renderSidebar();
  } catch (err) {
    showToast('error', cleanError(err));
  } finally {
    app.pending.delete('chat-send');
    const fresh = document.getElementById('chat-input');
    if (fresh) fresh.focus();
  }
}

async function saveCatalogUrl() {
  const input = document.getElementById('catalog-url');
  if (!input) return;
  const url = input.value.trim();
  if (!/^https?:\/\//i.test(url)) {
    showToast('error', 'Адрес каталога должен начинаться с http:// или https://');
    input.focus();
    return;
  }
  await guard('save-catalog', async () => {
    const res = await api.updateSettings({ catalogUrl: url });
    if (res && res.state) app.state = res.state;
    if (res && res.catalog) applyCatalogState(res.catalog);
    if (app.catalogMeta.source === 'remote') {
      showToast('success', `Каталог сохранён и загружен: ${pluralGames(games().length)}`);
    } else {
      showToast('error', `Каталог сохранён, но сервер недоступен: ${app.catalogMeta.error || 'нет ответа'}`, 7000);
    }
    renderAll({ force: true });
  });
}

async function changeLibrary() {
  await guard('change-library', async () => {
    const picked = await api.chooseDirectory({
      title: 'Выберите папку для библиотеки игр',
      defaultPath: app.state.settings.libraryDir,
    });
    if (!picked) return;
    const res = await api.updateSettings({ libraryDir: picked });
    if (res && res.state) app.state = res.state;
    if (res && res.catalog) applyCatalogState(res.catalog);
    showToast('success', 'Папка библиотеки изменена. Новые игры будут устанавливаться в неё.');
    renderAll({ force: true });
  });
}

async function saveKeepArchives(checked) {
  await guard('keep-archives', async () => {
    const res = await api.updateSettings({ keepArchives: checked });
    if (res && res.state) app.state = res.state;
    if (res && res.catalog) applyCatalogState(res.catalog);
    showToast('info', checked ? 'ZIP-архивы будут сохраняться после установки.' : 'ZIP-архивы будут удаляться после успешной установки.');
    renderAll({ force: true });
  });
}

async function addScanRoot() {
  await guard('add-scan-root', async () => {
    const res = await api.addScanRoot();
    if (!res || res.canceled) return;
    if (res.scan && res.scan.added > 0) {
      showToast('success', `Папка добавлена. Найдено новых игр: ${res.scan.added}.`);
    } else if (res.alreadyAdded) {
      showToast('info', 'Эта папка уже есть в списке поиска. Новых игр не найдено.');
    } else {
      showToast('info', 'Папка добавлена, но готовых Unity-сборок в ней не найдено.');
    }
    renderAll({ force: true });
  });
}

async function removeScanRoot(root) {
  await guard('remove-scan-root', async () => {
    await api.removeScanRoot(root);
    showToast('info', 'Папка убрана из поиска. Игры из неё остаются в библиотеке.');
    renderAll({ force: true });
  });
}

async function handleAction(action, el) {
  const id = el.dataset.id || '';
  const key = `dl:${id}`;

  switch (action) {
    case 'refresh-catalog':
      await refreshCatalog();
      break;
    case 'go-catalog':
      navigate('catalog');
      break;
    case 'close-modal':
      closeModal();
      break;
    case 'open-game':
      openGame(id);
      break;
    case 'set-genre':
      app.genre = el.dataset.genre || 'all';
      updateCatalogGrid();
      break;
    case 'reset-filters':
      app.query = '';
      app.genre = 'all';
      app.sort = 'default';
      renderAll({ force: true });
      break;
    case 'scan-library':
      await scanLibrary();
      break;
    case 'install':
      await guard(key, async () => {
        await api.startDownload(id);
      });
      break;
    case 'resume-download':
    case 'retry-download':
      await guard(key, async () => {
        await api.resumeDownload(id);
      });
      break;
    case 'pause-download':
      await guard(key, async () => {
        await api.pauseDownload(id);
      });
      break;
    case 'cancel-download':
      await guard(key, async () => {
        await api.cancelDownload(id);
      });
      break;
    case 'install-mod':
      await guard(`mod:${el.dataset.gameId}:${el.dataset.modId}`, async () => {
        await api.installMod(el.dataset.gameId, el.dataset.modId);
      });
      break;
    case 'remove-mod':
      await guard(`mod-remove:${el.dataset.gameId}:${el.dataset.modId}`, async () => {
        await api.uninstallMod(el.dataset.gameId, el.dataset.modId);
      });
      break;
    case 'edit-nick':
      if (!app.social || !app.social.online) {
        showToast('info', 'Сервер друзей недоступен — ник можно изменить, когда появится связь.');
        break;
      }
      app.editingNick = true;
      app.friendsLeftSig = '';
      updateFriendsDom();
      setTimeout(() => {
        const input = document.getElementById('nick-input');
        if (input) {
          input.focus();
          input.select();
        }
      }, 30);
      break;
    case 'cancel-nick':
      app.editingNick = false;
      app.friendsLeftSig = '';
      updateFriendsDom();
      break;
    case 'copy-code': {
      const code = app.social && app.social.me ? app.social.me.code : '';
      const ok = await copyText(code);
      showToast(ok ? 'success' : 'error', ok ? `Код друга скопирован: ${code}` : 'Не удалось скопировать код — выделите его вручную.');
      break;
    }
    case 'open-chat':
      openChat(id);
      break;
    case 'social-accept':
      await respondFriend(id, true);
      break;
    case 'social-decline':
      await respondFriend(id, false);
      break;
    case 'social-remove':
      askSocialRemove(id);
      break;
    case 'social-remove-confirm':
      await confirmSocialRemove(id);
      break;
    case 'host-start':
    case 'host-retry':
      await guard('social-host', async () => {
        const info = action === 'host-retry' ? await api.socialHostRetry() : await api.socialHostStart();
        applySocialHostInfo(info);
        app.friendsLeftSig = '';
        if (app.page === 'friends') updateFriendsDom();
        if (action === 'host-start') showToast('info', 'Сервер друзей запускается. Получаю адрес для друзей…');
        refreshSocial();
      });
      break;
    case 'host-stop':
      await guard('social-host', async () => {
        const info = await api.socialHostStop();
        applySocialHostInfo(info);
        app.friendsLeftSig = '';
        if (app.page === 'friends') updateFriendsDom();
        showToast('info', 'Сервер друзей остановлен.');
        refreshSocial();
      });
      break;
    case 'copy-server-address': {
      const address = app.socialHost && app.socialHost.tunnel ? app.socialHost.tunnel.address : '';
      const ok = await copyText(address);
      showToast(ok ? 'success' : 'error', ok ? `Адрес сервера скопирован: ${address}` : 'Не удалось скопировать адрес.');
      break;
    }
    case 'social-disconnect':
      await guard('social-disconnect', async () => {
        const info = await api.socialDisconnectServer();
        applySocialHostInfo(info);
        app.friendsLeftSig = '';
        if (app.page === 'friends') updateFriendsDom();
        showToast('info', 'Отключено от сервера друга.');
        refreshSocial();
      });
      break;
    case 'launch':
      await guard(`launch:${id}`, async () => {
        await api.launchGame(id);
      });
      break;
    case 'ask-uninstall':
      askUninstall(id);
      break;
    case 'confirm-uninstall':
      await confirmUninstall(id);
      break;
    case 'open-folder':
      await guard(`folder:${id}`, async () => {
        await api.openGameFolder(id);
      });
      break;
    case 'open-path':
      await guard('open-path', async () => {
        await api.openPath(el.dataset.kind);
      });
      break;
    case 'save-catalog-url':
      await saveCatalogUrl();
      break;
    case 'change-library':
      await changeLibrary();
      break;
    case 'add-scan-root':
      await addScanRoot();
      break;
    case 'remove-scan-root':
      await removeScanRoot(el.dataset.root || '');
      break;
    default:
      break;
  }
}

function bindEvents() {
  api.onEvent(handleEvent);

  document.addEventListener('click', (e) => {
    const windowBtn = e.target.closest('[data-window]');
    if (windowBtn) {
      const kind = windowBtn.dataset.window;
      if (kind === 'minimize') api.window.minimize();
      else if (kind === 'maximize') api.window.toggleMaximize();
      else if (kind === 'close') api.window.close();
      return;
    }

    if (e.target.matches && e.target.matches('[data-dismiss-modal]')) {
      closeModal();
      return;
    }

    const actionEl = e.target.closest('[data-action]');
    if (actionEl) {
      if (actionEl.disabled) return;
      handleAction(actionEl.dataset.action, actionEl);
      return;
    }

    const navEl = e.target.closest('[data-nav]');
    if (navEl) {
      navigate(navEl.dataset.nav);
      return;
    }

    const openEl = e.target.closest('[data-open-game]');
    if (openEl) openGame(openEl.dataset.openGame);
  });

  document.addEventListener('input', (e) => {
    if (e.target && e.target.id === 'catalog-search') {
      app.query = e.target.value;
      updateCatalogGrid();
    }
  });

  document.addEventListener('submit', (e) => {
    if (!e.target) return;
    if (e.target.id === 'add-friend-form') {
      e.preventDefault();
      addFriendFromForm();
    } else if (e.target.id === 'chat-form') {
      e.preventDefault();
      sendChatMessage();
    } else if (e.target.id === 'nick-form') {
      e.preventDefault();
      saveNickFromForm();
    } else if (e.target.id === 'join-server-form') {
      e.preventDefault();
      connectFriendServerFromForm();
    }
  });

  window.addEventListener('focus', () => {
    if (app.state) refreshSocial();
  });

  document.addEventListener('change', (e) => {
    if (!e.target) return;
    if (e.target.id === 'catalog-sort') {
      app.sort = e.target.value;
      updateCatalogGrid();
    } else if (e.target.id === 'keep-archives') {
      saveKeepArchives(e.target.checked);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && app.modal) {
      e.preventDefault();
      closeModal();
      return;
    }
    if (e.key === 'Enter' && e.target && e.target.id === 'catalog-url') {
      e.preventDefault();
      saveCatalogUrl();
      return;
    }
    if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.matches && e.target.matches('[role="button"][data-action]')) {
      e.preventDefault();
      e.target.click();
      return;
    }
    if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.matches && e.target.matches('[data-open-game]')) {
      e.preventDefault();
      openGame(e.target.dataset.openGame);
    }
  });

  document.addEventListener(
    'error',
    (e) => {
      const target = e.target;
      if (!target || target.tagName !== 'IMG' || !target.classList.contains('cover-img')) return;
      const art = target.closest('.art');
      if (art) art.classList.add('no-img');
      const hero = target.closest('.hero__backdrop');
      if (hero) hero.classList.add('no-img');
    },
    true
  );
}

function hideBoot() {
  if (!bootEl) return;
  bootEl.classList.add('is-hidden');
  setTimeout(() => bootEl.remove(), 450);
}

function showBootError(message) {
  if (!bootEl) return;
  const spinner = bootEl.querySelector('.boot__spinner');
  if (spinner) spinner.remove();
  const text = document.getElementById('boot-text');
  if (text) {
    text.textContent = `Не удалось запустить лаунчер: ${message}. Перезапустите приложение.`;
    text.style.color = '#ff9eab';
  }
}

async function init() {
  bindEvents();
  try {
    const initial = await api.getInitial();
    app.state = initial.state;
    app.appInfo = initial.appInfo;
    applyCatalogState(initial.catalog);
    if (initial.socialHost) applySocialHostInfo(initial.socialHost);
    app.query = '';
    app.genre = 'all';
    app.sort = 'default';
    renderAll({ force: true, keepScroll: false });
    hideBoot();
    document.documentElement.dataset.ready = '1';
    refreshSocial();
    if (app.socialPollTimer) clearInterval(app.socialPollTimer);
    app.socialPollTimer = setInterval(() => {
      if (!document.hidden) refreshSocial();
    }, 3500);
  } catch (err) {
    showBootError(cleanError(err));
    document.documentElement.dataset.ready = 'error';
  }
}

init();
