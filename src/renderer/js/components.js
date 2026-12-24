import { app, getInstalled, getJob, isRunning, isUpdateAvailable, getStats } from './state.js';
import {
  esc,
  icon,
  fmtBytes,
  fmtSpeed,
  fmtEta,
  fmtPlaytime,
  fmtRelativeDay,
  phaseLabel,
  coverSrc,
  initials,
  clamp,
  compareVersions,
} from './utils.js';

export function coverArt(game, extraClass = '') {
  return `<div class="art ${extraClass}" style="--a:${esc(game.accent)};--b:${esc(game.accent2)}">
    <div class="art__fallback" aria-hidden="true"><span>${esc(initials(game.title))}</span></div>
    <img class="cover-img" src="${esc(coverSrc(game))}" alt="" loading="lazy" draggable="false">
  </div>`;
}

export function artBadges(game) {
  const id = game.id;
  const job = getJob(id);
  const inst = getInstalled(id);
  let badge = '';
  if (isRunning(id)) {
    badge = `<span class="badge badge--running"><span class="badge__dot"></span>Запущено</span>`;
  } else if (job) {
    if (['queued', 'downloading', 'verifying', 'extracting', 'installing'].includes(job.phase)) {
      badge = `<span class="badge badge--local"><span class="spinner" style="width:10px;height:10px;border-width:1.5px"></span>${esc(phaseLabel(job.phase))}</span>`;
    } else if (job.phase === 'paused') {
      badge = `<span class="badge badge--update">${icon('pause')}Пауза</span>`;
    } else {
      badge = `<span class="badge badge--update">${icon('alert')}Ошибка загрузки</span>`;
    }
  } else if (inst) {
    if (isUpdateAvailable(id)) {
      badge = `<span class="badge badge--update">${icon('refresh')}Есть обновление</span>`;
    } else if (inst.source === 'local') {
      badge = `<span class="badge badge--local">${icon('monitor')}Найдена на ПК</span>`;
    } else {
      badge = `<span class="badge badge--installed">${icon('check')}В библиотеке</span>`;
    }
  }
  return badge ? `<div class="art__badges">${badge}</div>` : '';
}

export function primaryAction(game, { compact = false, full = false, showSize = false } = {}) {
  const id = game.id;
  const inst = getInstalled(id);
  const job = getJob(id);
  const cls = `btn btn--primary${compact ? ' btn--sm' : ''}${full ? ' btn--block' : ''}`;

  if (isRunning(id)) {
    return `<button class="${cls}" type="button" disabled><span class="live-dot"></span>Запущено</button>`;
  }
  if (job) {
    if (job.phase === 'paused') {
      return `<button class="${cls}" type="button" data-action="resume-download" data-id="${id}">${icon('play')}Продолжить</button>`;
    }
    if (job.phase === 'error') {
      return `<button class="${cls}" type="button" data-action="retry-download" data-id="${id}">${icon('refresh')}Повторить</button>`;
    }
    return `<button class="${cls}" type="button" disabled><span class="spinner"></span>${esc(phaseLabel(job.phase))}</button>`;
  }
  if (inst) {
    return `<button class="${cls}" type="button" data-action="launch" data-id="${id}">${icon('play')}Играть</button>`;
  }
  if (app.catalogMeta && app.catalogMeta.source === 'fallback') {
    return `<button class="${cls}" type="button" data-action="refresh-catalog" title="Сервер каталога недоступен. Нажмите, чтобы проверить соединение снова.">${icon('refresh')}${compact ? 'Нет сервера' : 'Сервер недоступен'}</button>`;
  }
  if (!game.download) {
    return `<button class="${cls}" type="button" disabled>Нет архива</button>`;
  }
  const label = compact && !showSize ? 'Скачать' : `Скачать${game.download.size ? ` · ${fmtBytes(game.download.size)}` : ''}`;
  return `<button class="${cls}" type="button" data-action="install" data-id="${id}">${icon('download')}${esc(label)}</button>`;
}

export function updateAction(game, { compact = false, full = false } = {}) {
  if (!isUpdateAvailable(game.id)) return '';
  if (isRunning(game.id) || getJob(game.id)) return '';
  const cls = `btn btn--accent${compact ? ' btn--sm' : ''}${full ? ' btn--block' : ''}`;
  const label = compact ? 'Обновить' : `Обновить до ${game.version}`;
  return `<button class="${cls}" type="button" data-action="install" data-id="${game.id}" title="Установить версию ${esc(game.version)}">${icon('refresh')}${esc(label)}</button>`;
}

export function jobButtons(job, { compact = false } = {}) {
  const sm = compact ? ' btn--sm' : '';
  const id = job.gameId;
  const btn = (action, cls, iconName, label = '', title = '') =>
    `<button class="btn ${cls}${sm}" type="button" data-action="${action}" data-id="${id}"${
      title ? ` title="${esc(title)}" aria-label="${esc(title)}"` : ''
    }>${icon(iconName)}${label ? `<span>${esc(label)}</span>` : ''}</button>`;

  if (job.phase === 'downloading') {
    return (
      btn('pause-download', 'btn--soft', 'pause', 'Пауза') +
      btn('cancel-download', 'btn--ghost btn--square', 'x', '', 'Отменить загрузку')
    );
  }
  if (job.phase === 'paused') {
    return btn('resume-download', 'btn--primary', 'play', 'Продолжить') + btn('cancel-download', 'btn--ghost', 'x', 'Отменить');
  }
  if (job.phase === 'error') {
    return btn('retry-download', 'btn--primary', 'refresh', 'Повторить') + btn('cancel-download', 'btn--ghost', 'x', 'Убрать');
  }
  if (job.phase === 'queued') {
    return btn('cancel-download', 'btn--ghost', 'x', 'Отменить');
  }
  return btn('cancel-download', 'btn--ghost btn--square', 'x', '', 'Отменить установку');
}

function progressMeta(job) {
  const phase = job.phase;
  const indeterminate = ['verifying', 'extracting', 'installing'].includes(phase);
  const pct = job.total > 0 ? clamp(Number(job.percent) || 0, 0, 100) : 0;
  const label = phaseLabel(phase);
  let pctText = job.total > 0 ? `${Math.round(pct)}%` : '';
  let width = `${pct}%`;
  let stats = '';
  let msg = job.message || '';
  let cls = `dl dl--${phase}`;

  if (indeterminate) {
    pctText = '…';
    width = '42%';
    if (phase === 'verifying') stats = 'Сверяю контрольную сумму SHA-256…';
    else if (phase === 'extracting') stats = 'Распаковываю архив в библиотеку…';
    else stats = 'Переношу файлы на место…';
    msg = '';
  } else if (phase === 'downloading') {
    const parts = [`${fmtBytes(job.received || 0)} / ${fmtBytes(job.total || 0)}`];
    if (job.speed > 0) parts.push(fmtSpeed(job.speed));
    if (job.eta > 0) parts.push(`осталось ${fmtEta(job.eta)}`);
    stats = parts.join(' · ');
  } else if (phase === 'queued') {
    stats = 'Ожидает очереди — начнётся автоматически';
  } else if (phase === 'paused') {
    stats = job.total > 0
      ? `${fmtBytes(job.received || 0)} из ${fmtBytes(job.total)} · ${Math.round(pct)}%`
      : `${fmtBytes(job.received || 0)} скачано`;
    msg = 'Файл сохранён — можно продолжить позже';
  } else if (phase === 'error') {
    pctText = '';
    stats = job.error || 'Не удалось загрузить игру';
    msg = '';
  }
  return { label, pctText, width, indeterminate, stats, msg, cls };
}

export function progressMarkup(job) {
  const m = progressMeta(job);
  return `<div class="${m.cls}" data-dl="${esc(job.gameId)}">
    <div class="dl__top">
      <span class="dl__phase" data-dl-phase>${esc(m.label)}</span>
      <span class="dl__pct" data-dl-pct>${esc(m.pctText)}</span>
    </div>
    <div class="progress${m.indeterminate ? ' is-indeterminate' : ''}" data-dl-progress>
      <div class="progress__bar" data-dl-bar style="width:${m.width}"></div>
    </div>
    <div class="dl__meta">
      <span data-dl-stats>${esc(m.stats)}</span>
      <span class="dl__msg" data-dl-msg>${esc(m.msg)}</span>
    </div>
  </div>`;
}

export function updateProgressDom(job) {
  const m = progressMeta(job);
  document.querySelectorAll('[data-dl]').forEach((el) => {
    if (el.getAttribute('data-dl') !== job.gameId) return;
    el.className = m.cls;
    const phase = el.querySelector('[data-dl-phase]');
    const pct = el.querySelector('[data-dl-pct]');
    const bar = el.querySelector('[data-dl-bar]');
    const progress = el.querySelector('[data-dl-progress]');
    const stats = el.querySelector('[data-dl-stats]');
    const msg = el.querySelector('[data-dl-msg]');
    if (phase) phase.textContent = m.label;
    if (pct) pct.textContent = m.pctText;
    if (bar) bar.style.width = m.width;
    if (progress) progress.classList.toggle('is-indeterminate', m.indeterminate);
    if (stats) stats.textContent = m.stats;
    if (msg) msg.textContent = m.msg;
  });
}

export function gameCard(game) {
  const id = game.id;
  const kicker = [game.genre, game.players].filter(Boolean).join(' · ');
  return `<article class="game-card" data-open-game="${id}" tabindex="0" role="button" aria-label="${esc(game.title)} — открыть подробнее">
    <div class="game-card__art">${coverArt(game)}${artBadges(game)}</div>
    <div class="game-card__body">
      <div class="game-card__kicker">${esc(kicker)}</div>
      <h3 class="game-card__title">${esc(game.title)}</h3>
      <div class="game-card__foot">
        <span class="game-card__size">${game.download ? fmtBytes(game.download.size) : 'Нет архива'}</span>
        <div class="game-card__actions">${updateAction(game, { compact: true })}${primaryAction(game, { compact: true })}</div>
      </div>
    </div>
  </article>`;
}

export function emptyState(iconName, title, text, actionsHtml = '') {
  return `<div class="empty-state">
    <div class="empty-state__icon">${icon(iconName)}</div>
    <h3>${esc(title)}</h3>
    <p>${esc(text)}</p>
    ${actionsHtml ? `<div class="empty-state__actions">${actionsHtml}</div>` : ''}
  </div>`;
}

function metaItem(label, value) {
  return `<div class="meta-item"><div class="meta-item__label">${esc(label)}</div><div class="meta-item__value">${esc(value)}</div></div>`;
}

function modPhaseLabel(phase) {
  const map = {
    queued: 'В очереди',
    downloading: 'Скачивание',
    verifying: 'Проверка SHA-256',
    extracting: 'Распаковка',
    installing: 'Установка',
  };
  return map[phase] || 'Установка';
}

export function modsSectionMarkup(game) {
  const list = Array.isArray(game.mods) ? game.mods : [];
  if (list.length === 0) return '';
  const inst = getInstalled(game.id);
  const installedMods = (inst && inst.mods) || {};
  const jobs = (app.state && app.state.modJobs) || {};
  const running = isRunning(game.id);
  const anyInstalled = Object.keys(installedMods).length;

  const items = list
    .map((mod) => {
      const key = `${game.id}:${mod.id}`;
      const rec = installedMods[mod.id] || null;
      const job = jobs[key] && !jobs[key].removed ? jobs[key] : null;
      const update = !!rec && compareVersions(rec.version, mod.version) < 0;

      let badge = '';
      if (update) badge = `<span class="pill pill--warn">Доступно обновление</span>`;
      else if (rec) badge = `<span class="pill pill--success">${icon('check')}Установлен</span>`;

      let action = '';
      if (job) {
        action = `<button class="btn btn--sm btn--soft" type="button" disabled><span class="spinner"></span>${esc(modPhaseLabel(job.phase))}</button>`;
      } else if (!inst) {
        action = `<button class="btn btn--sm btn--soft" type="button" disabled title="Сначала установите игру">${icon('download')}Установить</button>`;
      } else if (rec && !update) {
        action = `<button class="icon-btn icon-btn--danger icon-btn--sm" type="button" data-action="remove-mod" data-game-id="${game.id}" data-mod-id="${esc(mod.id)}" title="${running ? 'Закройте игру, чтобы удалить мод' : 'Удалить мод'}" aria-label="Удалить мод"${running ? ' disabled' : ''}>${icon('trash')}</button>`;
      } else {
        action = `<button class="btn btn--sm ${update ? 'btn--accent' : 'btn--soft'}" type="button" data-action="install-mod" data-game-id="${game.id}" data-mod-id="${esc(mod.id)}"${
          running ? ' disabled title="Закройте игру перед установкой мода"' : ''
        }>${icon(update ? 'refresh' : 'download')}${update ? 'Обновить' : 'Установить'}</button>`;
      }

      const meta = [];
      if (mod.author) meta.push(esc(mod.author));
      meta.push(`v${esc(mod.version)}`);
      if (mod.download && mod.download.size) meta.push(fmtBytes(mod.download.size));
      if (mod.target) meta.push(`папка ${esc(mod.target)}`);
      const pct = job ? Math.round(job.percent || 0) : 0;

      return `<div class="mod-item" data-mod-item="${key}">
        <div class="mod-item__icon">${icon('box')}</div>
        <div class="mod-item__body">
          <div class="mod-item__top"><span class="mod-item__title">${esc(mod.title)}</span>${badge}</div>
          <div class="mod-item__desc">${esc(mod.description || '')}</div>
          <div class="mod-item__meta">${meta.join(' · ')}</div>
          <div class="mod-item__progress" data-mod-progress="${key}"${job && job.phase === 'downloading' ? '' : ' hidden'}>
            <div class="progress"><div class="progress__bar" data-mod-bar style="width:${pct}%"></div></div>
            <span data-mod-pct>${pct}%</span>
          </div>
        </div>
        <div class="mod-item__action">${action}</div>
      </div>`;
    })
    .join('');

  return `<div class="mods-section">
    <div class="mods-section__head">
      <div class="mods-section__title">${icon('box')} Моды <span class="mods-section__count">${list.length}</span></div>
      ${anyInstalled ? `<span class="mods-section__hint">Установлено: ${anyInstalled}</span>` : ''}
    </div>
    <div class="mod-list">${items}</div>
    <div class="mods-section__note">Моды распаковываются в папку игры (по умолчанию Mods/&lt;id&gt;), проверяются по SHA-256 и удаляются вместе с файлами мода. После обновления игры моды нужно установить заново.</div>
  </div>`;
}

export function updateModProgressDom(job) {
  if (!job || !job.key) return;
  document.querySelectorAll('[data-mod-progress]').forEach((el) => {
    if (el.getAttribute('data-mod-progress') !== job.key) return;
    if (job.removed) {
      el.hidden = true;
      return;
    }
    const downloading = job.phase === 'downloading';
    el.hidden = !downloading;
    const pct = Math.round(Number(job.percent) || 0);
    const bar = el.querySelector('[data-mod-bar]');
    const text = el.querySelector('[data-mod-pct]');
    if (bar) bar.style.width = `${pct}%`;
    if (text) text.textContent = `${pct}%`;
  });
}

export function gameModalMarkup(game) {
  const id = game.id;
  const inst = getInstalled(id);
  const job = getJob(id);
  const stats = getStats(id);
  const running = isRunning(id);
  const update = isUpdateAvailable(id);

  let statusLabel = 'Не установлена';
  if (running) statusLabel = 'Запущена';
  else if (job) statusLabel = phaseLabel(job.phase);
  else if (inst) statusLabel = update ? 'Установлена, есть обновление' : 'Установлена';
  else if (isUpdateAvailable(id)) statusLabel = 'Есть обновление';

  const sourceLabel = inst ? (inst.source === 'download' ? 'Скачана через лаунчер' : 'Найдена на ПК') : 'Каталог лаунчера';
  const playLabel = stats && stats.playTimeSec
    ? `${fmtPlaytime(stats.playTimeSec)}${stats.lastPlayed ? ` · ${fmtRelativeDay(stats.lastPlayed)}` : ''}`
    : game.players || '—';

  return `<div class="modal-backdrop" data-dismiss-modal>
    <section class="modal game-modal" role="dialog" aria-modal="true" aria-labelledby="game-modal-title" data-modal-content>
      <button class="icon-btn modal__close" type="button" data-action="close-modal" title="Закрыть" aria-label="Закрыть">${icon('x')}</button>
      <div class="game-modal__top">
        <div class="game-modal__intro">
          <div class="eyebrow">${icon('box')} ${esc(game.genre)}${game.players ? ` · ${esc(game.players)}` : ''}</div>
          <h2 class="game-modal__title" id="game-modal-title">${esc(game.title)}</h2>
          <p class="game-modal__tagline">${esc(game.tagline || '')}</p>
          <div class="chips game-modal__tags">
            ${(game.tags || []).map((t) => `<span class="pill">${esc(t)}</span>`).join('')}
            <span class="pill">${icon('monitor')}${esc(game.engine)}</span>
          </div>
        </div>
        <div class="game-modal__cover">${coverArt(game)}</div>
      </div>
      <div class="game-modal__body">
        <div class="game-modal__main">
          <p class="game-modal__desc selectable">${esc(game.description || 'Описание пока не добавлено.')}</p>
          <div class="meta-grid">
            ${metaItem('Версия', `v${game.version}`)}
            ${metaItem('Архив', game.download ? fmtBytes(game.download.size) : '—')}
            ${metaItem('На диске', game.download && game.download.installSize ? `~${fmtBytes(game.download.installSize)}` : inst ? fmtBytes(inst.sizeBytes) : '—')}
            ${metaItem('Статус', statusLabel)}
            ${metaItem('Источник', sourceLabel)}
            ${metaItem('В игре', playLabel)}
          </div>
          ${modsSectionMarkup(game)}
          ${
            job
              ? `<div class="game-modal__progress">
                  <div class="game-modal__progress-head"><span>${icon('download')} Загрузка и установка</span><span>v${esc(job.version || game.version)}</span></div>
                  ${progressMarkup(job)}
                </div>`
              : ''
          }
        </div>
        <aside class="game-modal__side">
          <div class="action-panel">
            ${primaryAction(game, { full: true, showSize: true })}
            ${updateAction(game, { full: true })}
            ${inst && job && ['paused', 'error'].includes(job.phase) && !running ? `<button class="btn btn--soft btn--block" type="button" data-action="launch" data-id="${id}">${icon('play')}Играть в текущую версию</button>` : ''}
            ${job ? `<div class="job-controls">${jobButtons(job)}</div>` : ''}
            ${
              inst
                ? `<div class="action-panel__row">
                    <button class="btn btn--soft" type="button" data-action="open-folder" data-id="${id}">${icon('folder')}Папка игры</button>
                    <button class="btn btn--danger" type="button" data-action="ask-uninstall" data-id="${id}">${icon('trash')}${inst.source === 'download' ? 'Удалить' : 'Убрать'}</button>
                  </div>`
                : ''
            }
            <div class="side-status">
              <div class="side-status__row">${icon('shield')}<span>Проверка SHA-256 и безопасная распаковка архива</span></div>
              <div class="side-status__row">${icon('drive')}<span>${inst ? `Папка: ${esc(inst.dir)}` : 'Установка в папку библиотеки лаунчера'}</span></div>
            </div>
          </div>
        </aside>
      </div>
    </section>
  </div>`;
}

export function confirmModalMarkup({ iconName = 'trash', tone = 'danger', title, text, confirmLabel, confirmAction = 'confirm-uninstall', gameId }) {
  return `<div class="modal-backdrop" data-dismiss-modal>
    <section class="modal confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title">
      <button class="icon-btn modal__close" type="button" data-action="close-modal" title="Закрыть" aria-label="Закрыть">${icon('x')}</button>
      <div class="confirm-modal__icon${tone === 'info' ? ' confirm-modal__icon--info' : ''}">${icon(iconName)}</div>
      <h3 id="confirm-title">${esc(title)}</h3>
      <p>${esc(text)}</p>
      <div class="confirm-actions">
        <button class="btn btn--soft" type="button" data-action="close-modal">Отмена</button>
        <button class="btn ${tone === 'info' ? 'btn--primary' : 'btn--danger-solid'}" type="button" data-action="${confirmAction}" data-id="${esc(gameId)}">${esc(confirmLabel)}</button>
      </div>
    </section>
  </div>`;
}
