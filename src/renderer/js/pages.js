import {
  app,
  games,
  getGame,
  getInstalled,
  getJob,
  isRunning,
  getStats,
  installedIds,
  lastPlayedTime,
} from './state.js';
import {
  esc,
  icon,
  fmtBytes,
  fmtPlaytime,
  fmtDate,
  fmtRelativeDay,
  pluralGames,
  coverSrc,
  phaseLabel,
} from './utils.js';
import {
  coverArt,
  artBadges,
  primaryAction,
  updateAction,
  jobButtons,
  progressMarkup,
  gameCard,
  emptyState,
} from './components.js';

export const PAGE_META = {
  home: { title: 'Главная', subtitle: 'Обзор библиотеки и каталога' },
  catalog: { title: 'Каталог игр', subtitle: 'Скачивание и установка Unity-сборок' },
  library: { title: 'Мои игры', subtitle: 'Установленные игры и локальные сборки' },
  downloads: { title: 'Загрузки', subtitle: 'Прогресс скачивания и установки' },
  friends: { title: 'Друзья и чат', subtitle: 'Заявки в друзья и сообщения' },
  settings: { title: 'Настройки', subtitle: 'Каталог, библиотека и поиск игр' },
};

function statCard(iconName, tone, label, value) {
  return `<div class="stat-card">
    <div class="stat-card__icon${tone ? ` stat-card__icon--${tone}` : ''}">${icon(iconName)}</div>
    <div class="stat-card__text">
      <div class="stat-card__label">${esc(label)}</div>
      <div class="stat-card__value">${esc(value)}</div>
    </div>
  </div>`;
}

export function renderHome() {
  const all = games();
  if (all.length === 0) {
    return `<div class="page home-page">${emptyState(
      'alert',
      'Каталог недоступен',
      (app.catalogMeta && app.catalogMeta.error) || 'Не удалось загрузить список игр. Проверьте адрес каталога в настройках.',
      `<button class="btn btn--primary" type="button" data-action="refresh-catalog">${icon('refresh')}Повторить</button><button class="btn btn--soft" type="button" data-nav="settings">${icon('settings')}Настройки</button>`
    )}</div>`;
  }

  const featured = getGame(app.catalog.featured) || all[0];
  const installed = installedIds().filter((id) => getGame(id));
  const installedSorted = [...installed].sort((a, b) => lastPlayedTime(b) - lastPlayedTime(a));
  const storage = app.state.storage || {};
  const catalogBytes = all.reduce((sum, g) => sum + ((g.download && g.download.size) || 0), 0);
  const rest = all.filter((g) => g.id !== featured.id);
  const preview = (rest.length >= 4 ? rest : all).slice(0, 4);

  const hero = `<section class="hero" style="--a:${esc(featured.accent)};--b:${esc(featured.accent2)}">
    <div class="hero__backdrop"><img class="cover-img" src="${esc(coverSrc(featured))}" alt=""></div>
    <div class="hero__shade"></div>
    <div class="hero__content">
      <div class="eyebrow">${icon('spark')} Рекомендуем · ${esc(featured.genre)}${featured.players ? ` · ${esc(featured.players)}` : ''}</div>
      <h1 class="hero__title">${esc(featured.title)}</h1>
      <p class="hero__tagline">${esc(featured.tagline || featured.description || '')}</p>
      <div class="hero__actions">
        ${primaryAction(featured, { showSize: true })}
        ${updateAction(featured)}
        <button class="btn btn--ghost btn--lg" type="button" data-action="open-game" data-id="${featured.id}">Подробнее ${icon('arrow-right')}</button>
      </div>
      <div class="hero__meta">
        <span class="pill">${icon('box')}Версия ${esc(featured.version)}</span>
        ${featured.download ? `<span class="pill">${icon('download')}${fmtBytes(featured.download.size)}</span>` : ''}
        <span class="pill">${icon('monitor')}${esc(featured.engine)}</span>
      </div>
    </div>
  </section>`;

  const stats = `<section class="stat-grid">
    ${statCard('grid', '', 'В каталоге', pluralGames(all.length))}
    ${statCard('library', 'cyan', 'В библиотеке', installed.length ? pluralGames(installed.length) : 'Пока пусто')}
    ${statCard('download', 'lime', 'Можно скачать', fmtBytes(catalogBytes))}
    ${statCard('drive', 'warn', 'Свободно на диске', fmtBytes(storage.freeBytes || 0))}
  </section>`;

  const librarySection = `<section class="section">
    <div class="section-head">
      <div><h2>Моя библиотека</h2><p>${installed.length ? 'Установленные и найденные на ПК игры' : 'Здесь появятся установленные игры'}</p></div>
      <button class="section-link" type="button" data-nav="library">Все игры ${icon('arrow-right')}</button>
    </div>
    ${
      installed.length
        ? `<div class="rail">${installedSorted.map((id) => gameCard(getGame(id))).join('')}</div>`
        : emptyState(
            'library',
            'Библиотека пока пуста',
            'Скачайте игру из каталога или нажмите «Найти игры на ПК» — лаунчер сам обнаружит установленные Unity-сборки и добавит их в библиотеку.',
            `<button class="btn btn--primary" type="button" data-action="scan-library"${app.scanning ? ' disabled' : ''}>${app.scanning ? '<span class="spinner"></span>Ищу игры…' : `${icon('search')}Найти игры на ПК`}</button><button class="btn btn--soft" type="button" data-action="go-catalog">${icon('grid')}Открыть каталог</button>`
          )
    }
  </section>`;

  const catalogSection = `<section class="section">
    <div class="section-head">
      <div><h2>Игры в каталоге</h2><p>Скачивайте архивы и устанавливайте игры в один клик</p></div>
      <button class="section-link" type="button" data-nav="catalog">Весь каталог ${icon('arrow-right')}</button>
    </div>
    <div class="game-grid">${preview.map((g) => gameCard(g)).join('')}</div>
  </section>`;

  return `<div class="page home-page">${hero}${stats}${librarySection}${catalogSection}</div>`;
}

function filteredGames() {
  const query = app.query.trim().toLowerCase();
  const terms = query.split(/\s+/).filter(Boolean);
  const list = games().filter((g) => {
    if (app.genre !== 'all' && g.genre !== app.genre) return false;
    if (terms.length === 0) return true;
    const hay = [g.title, g.genre, g.tagline, g.description, g.players, g.engine, ...(g.tags || [])].join(' ').toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
  const installed = (g) => (getInstalled(g.id) ? 0 : 1);
  if (app.sort === 'title') list.sort((a, b) => a.title.localeCompare(b.title, 'ru'));
  else if (app.sort === 'sizeAsc') list.sort((a, b) => ((a.download && a.download.size) || 0) - ((b.download && b.download.size) || 0));
  else if (app.sort === 'sizeDesc') list.sort((a, b) => ((b.download && b.download.size) || 0) - ((a.download && a.download.size) || 0));
  else if (app.sort === 'installed') list.sort((a, b) => installed(a) - installed(b) || a.title.localeCompare(b.title, 'ru'));
  return list;
}

export function genreChipsHtml() {
  const counts = new Map();
  for (const g of games()) counts.set(g.genre, (counts.get(g.genre) || 0) + 1);
  const chip = (key, label, count) =>
    `<button class="chip${app.genre === key ? ' is-active' : ''}" type="button" data-action="set-genre" data-genre="${esc(key)}">${esc(label)}<span class="chip__count">${count}</span></button>`;
  return (
    chip('all', 'Все игры', games().length) +
    [...counts.entries()].map(([name, count]) => chip(name, name, count)).join('')
  );
}

function sortOptionsHtml() {
  const options = [
    ['default', 'По умолчанию'],
    ['installed', 'Сначала установленные'],
    ['title', 'По алфавиту'],
    ['sizeAsc', 'Сначала компактные'],
    ['sizeDesc', 'Сначала крупные'],
  ];
  return options
    .map(([value, label]) => `<option value="${value}"${app.sort === value ? ' selected' : ''}>${esc(label)}</option>`)
    .join('');
}

export function catalogGridHtml() {
  const list = filteredGames();
  if (list.length === 0) {
    return emptyState(
      'search',
      'Ничего не найдено',
      'Попробуйте изменить запрос или сбросить выбранный жанр.',
      `<button class="btn btn--primary" type="button" data-action="reset-filters">${icon('refresh')}Сбросить фильтры</button>`
    );
  }
  return list.map((g) => gameCard(g)).join('');
}

export function renderCatalog() {
  const total = games().length;
  const found = filteredGames().length;
  const sourcePill =
    app.catalogMeta && app.catalogMeta.source === 'remote'
      ? `<span class="pill pill--success">${icon('check')}Сервер онлайн</span>`
      : `<span class="pill pill--warn">${icon('info')}Локальный каталог</span>`;
  return `<div class="page catalog-page">
    <section class="page-head">
      <div>
        <div class="eyebrow">${icon('box')} Коллекция Unity-игр</div>
        <h1 class="page-title">Каталог игр</h1>
        <p class="page-lead">Скачивайте игры в один клик: лаунчер проверит контрольную сумму архива, безопасно распакует его и добавит игру в вашу библиотеку.</p>
      </div>
      <div class="page-head__side">
        <span class="pill">${icon('box')}${pluralGames(total)}</span>
        ${sourcePill}
      </div>
    </section>
    <div class="catalog-toolbar">
      <label class="search catalog-search">${icon('search')}<input id="catalog-search" type="search" placeholder="Поиск по названию, жанру, тегам…" value="${esc(app.query)}" autocomplete="off" spellcheck="false"></label>
      <div class="select-wrap">
        <select id="catalog-sort" class="select" aria-label="Сортировка">${sortOptionsHtml()}</select>
        ${icon('chevron', 'select-wrap__icon')}
      </div>
    </div>
    <div class="chips catalog-chips" id="genre-chips">${genreChipsHtml()}</div>
    <div class="game-grid" id="catalog-grid">${catalogGridHtml()}</div>
  </div>`;
}

function libraryRow(game) {
  const id = game.id;
  const inst = getInstalled(id);
  const stats = getStats(id);
  const kicker = [game.genre, game.players].filter(Boolean).join(' · ');
  const source =
    inst.source === 'local'
      ? `<span class="pill pill--info">${icon('monitor')}Найдена на ПК</span>`
      : `<span class="pill pill--success">${icon('download')}Скачана лаунчером</span>`;
  const last = stats && stats.lastPlayed ? `Играли ${fmtRelativeDay(stats.lastPlayed)}` : 'Ещё не запускали';
  const removeLabel = inst.source === 'download' ? 'Удалить игру' : 'Убрать из лаунчера';
  return `<article class="lib-row" data-open-game="${id}" tabindex="0" role="button" aria-label="${esc(game.title)} — открыть подробнее">
    <div class="lib-row__art">${coverArt(game)}${artBadges(game)}</div>
    <div class="lib-row__info">
      <div class="lib-row__kicker"><span>${esc(kicker)}</span>${source}</div>
      <h3 class="lib-row__title">${esc(game.title)}</h3>
      <div class="lib-row__meta">
        <span>${icon('box')}v${esc(inst.version)}</span>
        <span>${icon('drive')}${fmtBytes(inst.sizeBytes || 0)}</span>
        <span>${icon('clock')}${esc(last)}</span>
        <span>${icon('play')}${esc(fmtPlaytime(stats && stats.playTimeSec))}</span>
      </div>
    </div>
    <div class="lib-row__actions">
      ${updateAction(game)}
      ${primaryAction(game)}
      <button class="icon-btn" type="button" data-action="open-folder" data-id="${id}" title="Открыть папку игры" aria-label="Открыть папку игры">${icon('folder')}</button>
      <button class="icon-btn icon-btn--danger" type="button" data-action="ask-uninstall" data-id="${id}" title="${removeLabel}" aria-label="${removeLabel}">${icon('trash')}</button>
    </div>
  </article>`;
}

export function renderLibrary() {
  const ids = installedIds().filter((id) => getGame(id));
  const sorted = [...ids].sort((a, b) => lastPlayedTime(b) - lastPlayedTime(a) || getGame(a).title.localeCompare(getGame(b).title, 'ru'));
  const storage = app.state.storage || {};
  const stats = app.state.stats || {};
  const totalPlay = Object.values(stats).reduce((sum, s) => sum + ((s && s.playTimeSec) || 0), 0);

  const head = `<section class="page-head">
    <div>
      <div class="eyebrow">${icon('library')} Ваша коллекция</div>
      <h1 class="page-title">Мои игры</h1>
      <p class="page-lead">Игры, установленные через лаунчер, и локальные Unity-сборки, найденные на этом компьютере. Локальные сборки запускаются на месте и не копируются.</p>
    </div>
    <div class="page-head__side">
      <button class="btn btn--soft" type="button" data-action="scan-library"${app.scanning ? ' disabled' : ''}>${app.scanning ? '<span class="spinner"></span>Ищу игры…' : `${icon('search')}Найти игры на ПК`}</button>
      <button class="btn btn--soft btn--square" type="button" data-action="open-path" data-kind="library" title="Открыть папку библиотеки" aria-label="Открыть папку библиотеки">${icon('folder')}</button>
    </div>
  </section>`;

  const statsRow = `<section class="stat-grid stat-grid--3">
    ${statCard('library', '', 'Установлено', ids.length ? pluralGames(ids.length) : 'Пока пусто')}
    ${statCard('drive', 'cyan', 'Занято играми', fmtBytes(storage.usedBytes || 0))}
    ${statCard('clock', 'lime', 'Наиграно всего', fmtPlaytime(totalPlay))}
  </section>`;

  const content = sorted.length
    ? `<div class="lib-list">${sorted.map((id) => libraryRow(getGame(id))).join('')}</div>`
    : emptyState(
        'library',
        'В библиотеке пока нет игр',
        'Нажмите «Найти игры на ПК», чтобы добавить уже собранные Unity-игры, или откройте каталог и скачайте игру через лаунчер.',
        `<button class="btn btn--primary" type="button" data-action="scan-library"${app.scanning ? ' disabled' : ''}>${icon('search')}Найти игры на ПК</button><button class="btn btn--soft" type="button" data-action="go-catalog">${icon('grid')}Открыть каталог</button>`
      );

  return `<div class="page library-page">${head}${statsRow}${content}</div>`;
}

function jobHint(job) {
  if (job.phase === 'error') return 'Проверьте соединение и нажмите «Повторить»';
  if (job.phase === 'paused') return 'Можно закрыть лаунчер — при следующем запуске загрузка останется на паузе';
  if (job.phase === 'queued') return 'Начнётся автоматически после освобождения очереди';
  if (job.phase === 'downloading') return 'Окно можно свернуть — загрузка продолжится';
  return 'Идёт проверка и установка, это может занять немного времени';
}

function downloadCard(game, job) {
  return `<article class="dl-card" data-job-card="${esc(game.id)}">
    <div class="dl-card__art">${coverArt(game)}</div>
    <div class="dl-card__body">
      <div class="dl-card__head">
        <div>
          <h3 class="dl-card__title">${esc(game.title)}</h3>
          <span class="dl-card__ver">Версия ${esc(job.version || game.version)}${game.download && game.download.size ? ` · ${fmtBytes(game.download.size)}` : ''}</span>
        </div>
        <button class="icon-btn icon-btn--sm" type="button" data-action="open-game" data-id="${game.id}" title="Подробнее об игре" aria-label="Подробнее об игре">${icon('info')}</button>
      </div>
      ${progressMarkup(job)}
      <div class="dl-card__actions">${jobButtons(job)}<span class="dl-card__hint">${esc(jobHint(job))}</span></div>
    </div>
  </article>`;
}

export function renderDownloads() {
  const entries = Object.entries(app.state.downloads || {})
    .map(([id, job]) => ({ game: getGame(id), job: { ...job, gameId: job.gameId || id } }))
    .filter((x) => x.game);

  const head = `<section class="page-head">
    <div>
      <div class="eyebrow">${icon('download')} Скачивание и установка</div>
      <h1 class="page-title">Загрузки</h1>
      <p class="page-lead">Лаунчер скачивает ZIP-архив с докачкой, проверяет SHA-256, безопасно распаковывает его и заменяет старую версию игры только после успешной установки.</p>
    </div>
    <div class="page-head__side">
      <button class="btn btn--soft" type="button" data-action="open-path" data-kind="downloads">${icon('folder')}Папка загрузок</button>
    </div>
  </section>`;

  if (entries.length === 0) {
    return `<div class="page downloads-page">${head}${emptyState(
      'download',
      'Активных загрузок нет',
      'Выберите игру в каталоге и нажмите «Скачать» — здесь появится прогресс, скорость, оставшееся время и кнопки паузы и отмены.',
      `<button class="btn btn--primary" type="button" data-action="go-catalog">${icon('grid')}Перейти в каталог</button>`
    )}</div>`;
  }

  return `<div class="page downloads-page">${head}<div class="dl-list">${entries.map((e) => downloadCard(e.game, e.job)).join('')}</div></div>`;
}

export function renderSettings() {
  const settings = app.state.settings;
  const meta = app.catalogMeta || {};
  const info = app.appInfo || {};
  const roots = settings.scanRoots || [];

  const statusHtml =
    meta.source === 'remote'
      ? `<div class="status-line status-line--ok">${icon('check')}<div><b>Каталог загружен с сервера.</b> Обновлён: ${esc(fmtDate(meta.updatedAt || meta.loadedAt, { withTime: true }))}. Доступно игр: ${games().length}. Кнопка «Сохранить и обновить» повторно запрашивает каталог.</div></div>`
      : `<div class="status-line status-line--warn">${icon('alert')}<div><b>Сервер каталога недоступен — показан встроенный каталог.</b>${meta.error ? ` Причина: ${esc(meta.error)}.` : ''} Запустите <span class="hint-code">start-catalog-server.bat</span> или укажите адрес внешнего сервера.</div></div>`;

  const catalogCard = `<section class="panel settings-card settings-card--wide">
    <div class="panel__head">
      <div class="panel__icon">${icon('download')}</div>
      <div><div class="panel__title">Каталог и загрузки</div><div class="panel__subtitle">Откуда лаунчер берёт список игр и архивы</div></div>
    </div>
    <div class="field">
      <label class="field__label" for="catalog-url">Адрес каталога (catalog.json)</label>
      <div class="field__row">
        <input id="catalog-url" class="input input--mono" type="url" value="${esc(settings.catalogUrl)}" placeholder="http://127.0.0.1:8765/catalog.json" spellcheck="false" autocomplete="off">
        <button class="btn btn--primary" type="button" data-action="save-catalog-url">${icon('refresh')}Сохранить и обновить</button>
      </div>
      <div class="field__hint">${info.managedByBootstrap ? '<b>Лаунчер запущен через загрузчик:</b> адрес каталога задаётся автоматически при каждом запуске. ' : ''}Локальный сервер: <span class="hint-code">${esc(info.defaultCatalogUrl || 'http://127.0.0.1:8765/catalog.json')}</span>. Для публикации в интернете выложите папку <span class="hint-code">catalog-server</span> на статический хостинг и укажите URL файла catalog.json.</div>
    </div>
    ${statusHtml}
    <div class="toggle-row">
      <div class="toggle-row__text"><b>Сохранять ZIP-архивы после установки</b><span>По умолчанию архив удаляется после успешной распаковки, чтобы не занимать диск.</span></div>
      <label class="switch"><input id="keep-archives" type="checkbox"${settings.keepArchives ? ' checked' : ''}><span class="switch__track"></span></label>
    </div>
  </section>`;

  const libraryCard = `<section class="panel settings-card">
    <div class="panel__head">
      <div class="panel__icon panel__icon--cyan">${icon('drive')}</div>
      <div><div class="panel__title">Библиотека игр</div><div class="panel__subtitle">Куда устанавливаются скачанные игры</div></div>
    </div>
    <div class="field">
      <div class="field__label">Папка библиотеки</div>
      <div class="field__row">
        <div class="path-box" title="${esc(settings.libraryDir)}">${esc(settings.libraryDir)}</div>
        <button class="btn btn--soft btn--sm" type="button" data-action="change-library">${icon('folder')}Изменить</button>
        <button class="btn btn--soft btn--sm btn--square" type="button" data-action="open-path" data-kind="library" title="Открыть папку библиотеки" aria-label="Открыть папку библиотеки">${icon('external')}</button>
      </div>
      <div class="field__hint">Уже установленные игры останутся на своих местах. Новые загрузки будут устанавливаться в выбранную папку.</div>
    </div>
  </section>`;

  const aboutCard = `<section class="panel settings-card">
    <div class="panel__head">
      <div class="panel__icon">${icon('info')}</div>
      <div><div class="panel__title">О лаунчере</div><div class="panel__subtitle">Unity Launcher ${esc(info.version || '1.0.0')}</div></div>
    </div>
    <div class="about-grid">
      <div class="about-row"><span class="about-row__label">Данные и настройки</span><span class="about-row__value about-row__value--mono">${esc(info.dataDir || app.state.dataDir || '')}</span></div>
      <div class="about-row"><span class="about-row__label">Временные загрузки</span><span class="about-row__value about-row__value--mono">${esc(info.downloadsDir || app.state.downloadsDir || '')}</span></div>
    </div>
    <div class="actions-row" style="margin-top:14px">
      <button class="btn btn--soft btn--sm" type="button" data-action="open-path" data-kind="data">${icon('folder')}Папка данных</button>
      <button class="btn btn--soft btn--sm" type="button" data-action="open-path" data-kind="downloads">${icon('download')}Папка загрузок</button>
    </div>
    <div class="about-note">Чтобы добавить в каталог новую Unity-игру, упакуйте сборку командой <code>npm run publish</code> и выложите содержимое <code>catalog-server</code> на сервер. Лаунчер проверяет SHA-256 архива и распаковывает ZIP только внутри папки библиотеки.</div>
  </section>`;

  const scanCard = `<section class="panel settings-card settings-card--wide">
    <div class="panel__head">
      <div class="panel__icon panel__icon--lime">${icon('search')}</div>
      <div><div class="panel__title">Поиск Unity-игр на ПК</div><div class="panel__subtitle">Лаунчер найдёт готовые сборки и добавит их в библиотеку без копирования</div></div>
    </div>
    <div class="field">
      <div class="field__label">Папки для поиска</div>
      ${
        roots.length
          ? `<div class="root-list">${roots
              .map(
                (root) => `<div class="root-item">${icon('folder')}<span class="root-item__path" title="${esc(root)}">${esc(root)}</span><button class="icon-btn icon-btn--danger icon-btn--sm" type="button" data-action="remove-scan-root" data-root="${esc(root)}" title="Убрать папку из поиска" aria-label="Убрать папку из поиска">${icon('x')}</button></div>`
              )
              .join('')}</div>`
          : `<div class="root-empty">Папки для поиска не добавлены — проверяется только папка библиотеки.</div>`
      }
      <div class="actions-row">
        <button class="btn btn--soft" type="button" data-action="add-scan-root">${icon('plus')}Добавить папку</button>
        <button class="btn btn--primary" type="button" data-action="scan-library"${app.scanning ? ' disabled' : ''}>${app.scanning ? '<span class="spinner"></span>Ищу игры…' : `${icon('search')}Найти игры сейчас`}</button>
      </div>
      <div class="field__hint">Поиск идёт по папкам с <span class="hint-code">UnityPlayer.dll</span>, <span class="hint-code">.exe</span> и <span class="hint-code">*_Data</span>. Служебные папки Unity (Library, Temp, Logs) пропускаются, найденные сборки не копируются и не изменяются.</div>
    </div>
  </section>`;

  return `<div class="page settings-page">
    <section class="page-head">
      <div>
        <div class="eyebrow">${icon('settings')} Конфигурация</div>
        <h1 class="page-title">Настройки</h1>
        <p class="page-lead">Укажите адрес каталога для скачивания игр, выберите папку библиотеки и добавьте папки, где лаунчер должен искать готовые Unity-сборки.</p>
      </div>
    </section>
    <div class="settings-grid">${catalogCard}${libraryCard}${aboutCard}${scanCard}</div>
  </div>`;
}
