'use strict';

/** Сценарии для smoke-проверки интерфейса. */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { EmbeddedSocialHost } = require('./social-host');

function apiPost(base, action, body) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body || {}), 'utf8');
    const req = http.request(
      `${base}/api/social/${action}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { json = null; }
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(json);
          else reject(new Error(`API ${action}: ${res.statusCode} ${json && json.error ? json.error : ''}`));
        });
      }
    );
    req.on('error', reject);
    req.end(data);
  });
}

async function visual({ js, shot, step, sleep }) {
  await step('главная отрисована', async () => {
    const info = await js(`(() => ({
      cards: document.querySelectorAll('.game-card').length,
      hero: document.querySelector('.hero__title')?.textContent || '',
      nav: document.querySelectorAll('.nav__item').length,
      libRows: document.querySelectorAll('.lib-row').length,
      bootGone: !document.getElementById('boot-screen'),
      title: document.title
    }))()`);
    if (!info.cards || !info.hero) throw new Error(`Главная не отрисована: ${JSON.stringify(info)}`);
    await shot('01-home');
  });

  await step('каталог: 8 карточек и фильтры', async () => {
    await js(`document.querySelector('[data-nav="catalog"]').click()`);
    await sleep(450);
    const info = await js(`(() => ({
      cards: document.querySelectorAll('#catalog-grid .game-card').length,
      chips: document.querySelectorAll('#genre-chips .chip').length,
      title: document.querySelector('.page-title')?.textContent || ''
    }))()`);
    if (info.cards !== 8) throw new Error(`Ожидалось 8 карточек, получено ${info.cards}`);
    await shot('02-catalog');
  });

  await step('каталог: поиск и жанр фильтруют список', async () => {
    await js(`(() => { const i = document.getElementById('catalog-search'); i.value = 'рыцар'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await sleep(200);
    const found = await js(`document.querySelectorAll('#catalog-grid .game-card').length`);
    if (found !== 1) throw new Error(`Поиск «рыцар» должен вернуть 1 игру, вернул ${found}`);
    await shot('03-catalog-search');
    await js(`(() => { const i = document.getElementById('catalog-search'); i.value = 'нет такой игры'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await sleep(200);
    const emptyShown = await js(`!!document.querySelector('#catalog-grid .empty-state')`);
    if (!emptyShown) throw new Error('Для пустого результата не показано пустое состояние');
    await js(`document.querySelector('#catalog-grid [data-action="reset-filters"]').click()`);
    await sleep(250);
    const reset = await js(`document.querySelectorAll('#catalog-grid .game-card').length`);
    if (reset !== 8) throw new Error(`После сброса фильтров ожидалось 8 игр, получено ${reset}`);
    const cleared = await js(`document.getElementById('catalog-search').value`);
    if (cleared !== '') throw new Error('Поле поиска не очистилось после сброса фильтров');
    await js(`document.querySelector('#genre-chips [data-genre="Хоррор"]').click()`);
    await sleep(200);
    const horror = await js(`document.querySelectorAll('#catalog-grid .game-card').length`);
    if (horror !== 2) throw new Error(`Жанр «Хоррор» должен вернуть 2 игры, вернул ${horror}`);
    await js(`document.querySelector('#genre-chips [data-genre="all"]').click()`);
    await sleep(150);
  });

  await step('карточка игры открывает модальное окно', async () => {
    await js(`document.querySelector('#catalog-grid .game-card').click()`);
    await sleep(350);
    const info = await js(`(() => ({
      modal: !!document.querySelector('.game-modal'),
      title: document.querySelector('.game-modal__title')?.textContent || '',
      buttons: [...document.querySelectorAll('.game-modal .action-panel .btn')].map(b => b.textContent.trim())
    }))()`);
    if (!info.modal) throw new Error('Модальное окно не открылось');
    await shot('04-game-modal');
    await js(`document.querySelector('[data-action="close-modal"]').click()`);
    await sleep(200);
  });

  await step('мои игры', async () => {
    await js(`document.querySelector('[data-nav="library"]').click()`);
    await sleep(400);
    await shot('05-library');
  });

  await step('загрузки', async () => {
    await js(`document.querySelector('[data-nav="downloads"]').click()`);
    await sleep(400);
    await shot('06-downloads');
  });

  await step('настройки', async () => {
    await js(`document.querySelector('[data-nav="settings"]').click()`);
    await sleep(400);
    const info = await js(`(() => ({
      url: document.getElementById('catalog-url')?.value || '',
      roots: document.querySelectorAll('.root-item').length,
      panels: document.querySelectorAll('.settings-card').length
    }))()`);
    if (!info.url || info.panels !== 4) throw new Error(`Настройки неполные: ${JSON.stringify(info)}`);
    await shot('07-settings');
  });

  await step('возврат на главную', async () => {
    await js(`document.querySelector('[data-nav="home"]').click()`);
    await sleep(350);
    const ok = await js(`!!document.querySelector('.hero')`);
    if (!ok) throw new Error('Главная не открылась повторно');
  });
}

async function download({ js, shot, step, sleep }) {
  const DEFAULT_URL = process.env.LAUNCHER_CATALOG_URL || 'http://127.0.0.1:8765/catalog.json';
  const getState = () =>
    js(`window.launcher.getInitial().then(r => ({
      installed: Object.keys(r.state.installed),
      installedMap: r.state.installed,
      downloads: Object.keys(r.state.downloads),
      downloadsMap: r.state.downloads,
      running: r.state.running,
      catalogSource: r.catalog.meta.source,
      catalogError: r.catalog.meta.error,
      settings: r.state.settings,
      downloadsDir: r.appInfo.downloadsDir
    }))`);

  const waitFor = async (predicate, timeoutMs, label) => {
    const started = Date.now();
    let last = null;
    while (Date.now() - started < timeoutMs) {
      last = await getState();
      if (predicate(last)) return last;
      await sleep(90);
    }
    throw new Error(`Таймаут ожидания «${label}». Последнее состояние: ${JSON.stringify({ installed: last && last.installed, downloads: last && last.downloads, catalogSource: last && last.catalogSource })}`);
  };

  const click = (selector) =>
    js(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('Не найден элемент: ' + ${JSON.stringify(selector)});
      if (el.disabled) throw new Error('Элемент disabled: ' + ${JSON.stringify(selector)});
      el.click();
      return true;
    })()`);

  const installDir = path.join(process.env.LAUNCHER_PROFILE_DIR, 'library', 'ChaosCards');

  await step('изолированный профиль: каталог с сервера, библиотека пуста, 8 кнопок «Скачать»', async () => {
    const s = await waitFor((x) => x.catalogSource === 'remote' && x.installed.length === 0, 12000, 'каталог с сервера');
    if (s.downloads.length !== 0) throw new Error('В новом профиле не должно быть загрузок');
    await click('[data-nav="catalog"]');
    await sleep(450);
    const info = await js(`({
      cards: document.querySelectorAll('#catalog-grid .game-card').length,
      installButtons: document.querySelectorAll('#catalog-grid [data-action="install"]').length,
      pill: document.getElementById('catalog-pill-text').textContent
    })`);
    if (info.cards !== 8 || info.installButtons !== 8) throw new Error(`Ожидалось 8 карточек и 8 кнопок «Скачать»: ${JSON.stringify(info)}`);
    if (info.pill !== 'Каталог онлайн') throw new Error(`Статус каталога: ${info.pill}`);
    await shot('10-catalog-empty');
  });

  const waitJob = async (predicate, timeoutMs, label) => {
    const started = Date.now();
    let last = null;
    while (Date.now() - started < timeoutMs) {
      last = await getState();
      const job = last.downloadsMap['chaos-cards'] || null;
      if (job && predicate(job, last)) return { job, state: last };
      await sleep(70);
    }
    throw new Error(`Таймаут ожидания «${label}». Загрузка: ${JSON.stringify(last && last.downloadsMap['chaos-cards'])}`);
  };

  await step('скачивание ChaosCards: прогресс, пауза, докачка и установка через интерфейс', async () => {
    await click('#catalog-grid [data-action="install"][data-id="chaos-cards"]');
    await click('[data-nav="downloads"]');
    await waitJob((j) => j.phase === 'downloading' && j.received > 400_000, 10000, 'активная загрузка');
    await sleep(350);
    const uiActive = await js(`(() => {
      const card = document.querySelector('[data-job-card="chaos-cards"]');
      return {
        phase: card?.querySelector('[data-dl-phase]')?.textContent || '',
        hasPause: !!card?.querySelector('[data-action="pause-download"]'),
        barWidth: card?.querySelector('[data-dl-bar]')?.style.width || ''
      };
    })()`);
    if (uiActive.phase !== 'Загрузка' || !uiActive.hasPause) throw new Error(`UI активной загрузки неверный: ${JSON.stringify(uiActive)}`);
    await shot('11-downloads-progress');

    await click('[data-job-card="chaos-cards"] [data-action="pause-download"]');
    const paused = await waitJob((j) => j.phase === 'paused', 8000, 'пауза загрузки');
    await sleep(350);
    const partFiles = fs.readdirSync(paused.state.downloadsDir).filter((f) => f.startsWith('chaos-cards-') && f.endsWith('.part'));
    if (partFiles.length !== 1) throw new Error(`После паузы ожидался один .part-файл: ${partFiles.join(', ')}`);
    const partSize = fs.statSync(path.join(paused.state.downloadsDir, partFiles[0])).size;
    if (!(partSize > 100_000)) throw new Error(`После паузы .part слишком мал: ${partSize} байт`);
    const uiPaused = await js(`(() => {
      const card = document.querySelector('[data-job-card="chaos-cards"]');
      return {
        phase: card?.querySelector('[data-dl-phase]')?.textContent || '',
        hasResume: !!card?.querySelector('[data-action="resume-download"]'),
        hasCancel: !!card?.querySelector('[data-action="cancel-download"]')
      };
    })()`);
    if (!uiPaused.hasResume || !uiPaused.hasCancel) throw new Error(`UI паузы неверный: ${JSON.stringify(uiPaused)}`);
    await shot('11b-downloads-paused');

    await click('[data-job-card="chaos-cards"] [data-action="resume-download"]');
    await waitJob((j) => ['downloading', 'verifying', 'extracting', 'installing'].includes(j.phase), 8000, 'возобновление загрузки');
    const s = await waitFor((x) => x.installed.includes('chaos-cards') && x.downloads.length === 0, 35000, 'установка ChaosCards');
    const inst = s.installedMap['chaos-cards'];
    if (!inst || inst.source !== 'download') throw new Error(`Неверная запись установки: ${JSON.stringify(inst)}`);
    if (path.resolve(inst.dir) !== path.resolve(installDir)) throw new Error(`Игра установлена не в библиотеку профиля: ${inst.dir}`);
    if (!fs.existsSync(path.join(installDir, 'ChaosCards.exe'))) throw new Error('В установленной папке нет ChaosCards.exe');
    if (!fs.existsSync(path.join(installDir, 'ChaosCards_Data', 'globalgamemanagers'))) throw new Error('В установленной папке нет ChaosCards_Data/globalgamemanagers');
    const leftovers = fs.readdirSync(s.downloadsDir).filter((f) => f.startsWith('chaos-cards-'));
    if (leftovers.length !== 0) throw new Error(`Временные файлы не удалены: ${leftovers.join(', ')}`);
    await click('[data-nav="catalog"]');
    await sleep(450);
    const card = await js(`(() => {
      const el = document.querySelector('#catalog-grid [data-open-game="chaos-cards"]');
      return { badge: el?.querySelector('.badge')?.textContent.trim() || '', button: el?.querySelector('.game-card__actions .btn--primary')?.textContent.trim() || '' };
    })()`);
    if (card.button !== 'Играть') throw new Error(`После установки ожидалась кнопка «Играть»: ${JSON.stringify(card)}`);
    if (!/В библиотеке/.test(card.badge)) throw new Error(`После установки ожидался бейдж «В библиотеке»: ${JSON.stringify(card)}`);
    await shot('12-catalog-installed');
  });

  await step('модальное окно установленной игры показывает источник и статус', async () => {
    await click('#catalog-grid [data-open-game="chaos-cards"]');
    await sleep(350);
    const text = await js(`document.querySelector('.game-modal')?.textContent || ''`);
    if (!text.includes('Скачана через лаунчер')) throw new Error('В модальном окне нет источника «Скачана через лаунчер»');
    if (!text.includes('Установлена')) throw new Error('В модальном окне нет статуса «Установлена»');
    await shot('13-installed-modal');
    await click('.game-modal [data-action="close-modal"]');
    await sleep(200);
  });

  await step('запуск ChaosCards из библиотеки, процесс живёт, затем завершается', async () => {
    await click('[data-nav="library"]');
    await sleep(450);
    await shot('14-library-installed');
    await click('.lib-row [data-action="launch"][data-id="chaos-cards"]');
    const running = await waitFor((x) => x.running.includes('chaos-cards'), 12000, 'процесс ChaosCards запущен');
    const uiRunning = await js(`document.querySelector('.lib-row .btn--primary')?.textContent.trim() || ''`);
    if (!/Запущено/.test(uiRunning)) throw new Error(`Кнопка запуска не перешла в «Запущено»: ${uiRunning}`);
    const launchButtonsLeft = await js(`document.querySelectorAll('.lib-row [data-action="launch"]').length`);
    if (launchButtonsLeft !== 0) throw new Error('У запущенной игры всё ещё активна кнопка запуска');
    await sleep(1500);
    await shot('15-library-running');
    const stillRunning = (await getState()).running.includes('chaos-cards');
    if (!stillRunning) throw new Error('Процесс игры завершился сразу после запуска');
    try {
      execFileSync('taskkill', ['/IM', 'ChaosCards.exe', '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* процесс мог завершиться сам */
    }
    await waitFor((x) => !x.running.includes('chaos-cards'), 12000, 'процесс ChaosCards завершён');
    await sleep(350);
    const stats = await js(`window.launcher.getInitial().then(r => r.state.stats['chaos-cards'] || null)`);
    if (!stats || !(stats.launches >= 1) || !(stats.playTimeSec >= 1)) throw new Error(`Статистика запуска не записана: ${JSON.stringify(stats)}`);
    await shot('16-library-after-exit');
  });

  await step('удаление игры: подтверждение, корзина, очистка библиотеки', async () => {
    await click('.lib-row [data-action="ask-uninstall"][data-id="chaos-cards"]');
    await sleep(300);
    const hasConfirm = await js(`!!document.querySelector('.confirm-modal')`);
    if (!hasConfirm) throw new Error('Окно подтверждения удаления не открылось');
    await shot('17-confirm-uninstall');
    await click('.confirm-modal [data-action="confirm-uninstall"]');
    await waitFor((x) => !x.installed.includes('chaos-cards'), 10000, 'удаление ChaosCards из библиотеки');
    await sleep(400);
    if (fs.existsSync(installDir)) throw new Error(`Папка игры всё ещё существует после удаления: ${installDir}`);
    const emptyShown = await js(`!!document.querySelector('.library-page .empty-state')`);
    if (!emptyShown) throw new Error('После удаления последней игры не показано пустое состояние библиотеки');
  });

  await step('настройки: недоступный адрес каталога и возврат к локальному серверу', async () => {
    await click('[data-nav="settings"]');
    await sleep(400);
    await js(`(() => {
      const i = document.getElementById('catalog-url');
      i.value = 'http://127.0.0.1:9/catalog.json';
      i.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-action="save-catalog-url"]').click();
    })()`);
    const offline = await waitFor((x) => x.catalogSource === 'fallback', 15000, 'переход на встроенный каталог');
    if (!offline.catalogError) throw new Error('Не сохранился текст ошибки каталога');
    await sleep(500);
    const pill1 = await js(`document.getElementById('catalog-pill-text').textContent`);
    if (pill1 !== 'Локальный каталог') throw new Error(`Статус после недоступного URL: ${pill1}`);
    await shot('18-settings-offline');

    await click('[data-nav="catalog"]');
    await sleep(400);
    const cards = await js(`document.querySelectorAll('#catalog-grid .game-card').length`);
    if (cards !== 8) throw new Error(`Встроенный каталог должен показывать 8 игр, показал ${cards}`);
    await shot('19-catalog-fallback');

    await click('[data-nav="settings"]');
    await sleep(400);
    await js(`(() => {
      const i = document.getElementById('catalog-url');
      i.value = ${JSON.stringify(DEFAULT_URL)};
      i.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-action="save-catalog-url"]').click();
    })()`);
    const online = await waitFor((x) => x.catalogSource === 'remote', 15000, 'возврат к серверу каталога');
    if (online.installed.length !== 0) throw new Error('После удаления библиотека должна оставаться пустой');
    await sleep(500);
    const pill2 = await js(`document.getElementById('catalog-pill-text').textContent`);
    if (pill2 !== 'Каталог онлайн') throw new Error(`Статус после возврата URL: ${pill2}`);
    await shot('20-settings-online');
  });
}

async function compact({ window, js, shot, step, sleep }) {
  await step('минимальное окно 1060×700: главная и каталог', async () => {
    window.setSize(1060, 700);
    await sleep(600);
    await shot('30-compact-home');
    await js(`document.querySelector('[data-nav="catalog"]').click()`);
    await sleep(500);
    const overflow = await js(`document.documentElement.scrollWidth > window.innerWidth + 1`);
    if (overflow) throw new Error('На странице каталога появилась горизонтальная прокрутка');
    await shot('31-compact-catalog');
  });
  await step('минимальное окно: библиотека и настройки', async () => {
    await js(`document.querySelector('[data-nav="library"]').click()`);
    await sleep(500);
    await shot('32-compact-library');
    await js(`document.querySelector('[data-nav="settings"]').click()`);
    await sleep(500);
    const overflow = await js(`document.documentElement.scrollWidth > window.innerWidth + 1`);
    if (overflow) throw new Error('На странице настроек появилась горизонтальная прокрутка');
    await js(`document.getElementById('page').scrollTop = 420`);
    await sleep(250);
    await shot('33-compact-settings');
  });
  await step('минимальное окно: друзья и чат', async () => {
    await js(`document.querySelector('[data-nav="friends"]').click()`);
    await sleep(750);
    const overflow = await js(`document.documentElement.scrollWidth > window.innerWidth + 1`);
    if (overflow) throw new Error('На странице друзей появилась горизонтальная прокрутка');
    const fits = await js(`(() => { const l = document.querySelector('.friends-layout'); if (!l) return false; const r = l.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth + 1; })()`);
    if (!fits) throw new Error('Макет друзей не помещается в окно 1060×700');
    await shot('33b-compact-friends');
  });
  await step('минимальное окно: модальное окно игры', async () => {
    await js(`(() => { const el = document.querySelector('.lib-row'); if (el) el.click(); else { document.querySelector('[data-nav="home"]').click(); document.querySelector('.game-card').click(); } })()`);
    await sleep(450);
    const fits = await js(`(() => { const m = document.querySelector('.modal'); if (!m) return false; const r = m.getBoundingClientRect(); return r.left >= -1 && r.right <= window.innerWidth + 1 && r.top >= -1 && r.bottom <= window.innerHeight + 1; })()`);
    if (!fits) throw new Error('Модальное окно не помещается в окно 1060×700');
    await shot('34-compact-modal');
  });
}

async function social({ js, shot, step, sleep }) {
  const catalogUrl = process.env.LAUNCHER_CATALOG_URL || 'http://127.0.0.1:8765/catalog.json';
  const base = new URL('/api/social/', catalogUrl).origin;
  const waitDom = async (expression, timeoutMs, label) => {
    const started = Date.now();
    let last = null;
    while (Date.now() - started < timeoutMs) {
      last = await js(expression);
      if (last) return last;
      await sleep(150);
    }
    throw new Error(`Таймаут ожидания «${label}». Последнее: ${JSON.stringify(last)}`);
  };
  const click = (selector) =>
    js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('Не найден элемент: ' + ${JSON.stringify(selector)}); if (el.disabled) throw new Error('Элемент disabled: ' + ${JSON.stringify(selector)}); el.click(); return true; })()`);
  const fill = (selector, value) =>
    js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('Не найден элемент: ' + ${JSON.stringify(selector)}); el.focus(); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);

  const B = { id: `b-${crypto.randomUUID()}`, token: crypto.randomBytes(24).toString('hex'), nick: 'Борис' };
  const C = { id: `c-${crypto.randomUUID()}`, token: crypto.randomBytes(24).toString('hex'), nick: 'Виктор' };
  let me = null;

  await step('друзья: профиль, ник и код друга', async () => {
    await click('[data-nav="friends"]');
    const code = await waitDom(`document.querySelector('.friend-code__value')?.textContent.trim()`, 12000, 'код друга');
    if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) throw new Error(`Неверный формат кода друга: ${code}`);
    await waitDom(`document.getElementById('social-status-pill')?.textContent.includes('онлайн')`, 6000, 'статус сервера друзей');
    await click('[data-action="edit-nick"]');
    await fill('#nick-input', 'Илья');
    await js(`document.getElementById('nick-form').requestSubmit()`);
    await waitDom(`document.querySelector('.profile-card__name')?.textContent.trim() === 'Илья'`, 8000, 'сохранение ника');
    me = await js(`window.launcher.socialSync().then(r => ({ id: r.me.id, code: r.me.code, nick: r.me.nick }))`);
    if (me.code !== code || me.nick !== 'Илья') throw new Error(`Профиль на сервере не совпал: ${JSON.stringify(me)}`);
    await shot('40-friends-profile');
  });

  await step('друзья: входящая заявка от Бориса и принятие', async () => {
    const b = await apiPost(base, 'sync', B);
    await apiPost(base, 'friend-request', { id: B.id, token: B.token, nick: B.nick, code: me.code });
    await waitDom(`!!document.querySelector('.request-row [data-action="social-accept"][data-id="${B.id}"]')`, 10000, 'входящая заявка в UI');
    await shot('41-friend-request');
    await click(`.request-row [data-action="social-accept"][data-id="${B.id}"]`);
    await waitDom(`!!document.querySelector('.friend-row[data-id="${B.id}"]')`, 9000, 'Борис в списке друзей');
    if (b.me.code.length !== 9) throw new Error('Не получен код Бориса');
    await shot('42-friend-accepted');
  });

  await step('чат: сообщение Ильи и ответ Бориса приходят автоматически', async () => {
    await click(`.friend-row[data-id="${B.id}"]`);
    await waitDom(`(() => { const i = document.getElementById('chat-input'); return i && !i.disabled; })()`, 6000, 'поле ввода чата');
    const myText = 'Привет, Борис! Это тест чата.';
    await fill('#chat-input', myText);
    await js(`document.getElementById('chat-form').requestSubmit()`);
    await waitDom(`[...document.querySelectorAll('.msg--own .msg__bubble')].some(el => el.textContent === ${JSON.stringify(myText)})`, 8000, 'своё сообщение в чате');

    const inbox = await apiPost(base, 'messages', { id: B.id, token: B.token, nick: B.nick, friendId: me.id });
    if (!inbox.messages.some((m) => m.text === myText)) throw new Error('Борис не получил сообщение Ильи через API');
    const replyText = 'Привет! Сообщение получено.';
    await apiPost(base, 'send', { id: B.id, token: B.token, nick: B.nick, friendId: me.id, text: replyText });
    await waitDom(`[...document.querySelectorAll('.msg--friend .msg__bubble')].some(el => el.textContent === ${JSON.stringify(replyText)})`, 10000, 'ответ Бориса в UI');
    await shot('43-chat');
  });

  await step('чат: счётчик непрочитанных в меню и сброс после открытия', async () => {
    await click('[data-nav="home"]');
    await sleep(300);
    const text = 'Есть ли кто дома?';
    await apiPost(base, 'send', { id: B.id, token: B.token, nick: B.nick, friendId: me.id, text });
    const badge = await waitDom(`(() => { const b = document.getElementById('nav-friends-count'); return b && !b.hidden ? b.textContent.trim() : null; })()`, 10000, 'бейдж непрочитанных');
    if (badge !== '1') throw new Error(`Ожидался 1 непрочитанное сообщение, бейдж: ${badge}`);
    await shot('44-unread-badge');
    await click('[data-nav="friends"]');
    await waitDom(`[...document.querySelectorAll('.msg--friend .msg__bubble')].some(el => el.textContent === ${JSON.stringify(text)})`, 10000, 'новое сообщение в открытом чате');
    await waitDom(`document.getElementById('nav-friends-count')?.hidden === true`, 8000, 'сброс бейджа непрочитанных');
    await shot('45-chat-reply');
  });

  await step('друзья: добавление Виктора по коду из интерфейса', async () => {
    const c = await apiPost(base, 'sync', C);
    await fill('#friend-code-input', c.me.code);
    await js(`document.getElementById('add-friend-form').requestSubmit()`);
    await waitDom(`document.getElementById('friend-code-input')?.value === ''`, 8000, 'отправка заявки по коду');
    const cInbox = await apiPost(base, 'sync', C);
    if (!cInbox.incoming.some((u) => u.id === me.id)) throw new Error('Заявка от Ильи не дошла до Виктора');
    await apiPost(base, 'friend-respond', { id: C.id, token: C.token, nick: C.nick, fromId: me.id, accept: true });
    await waitDom(`!!document.querySelector('.friend-row[data-id="${C.id}"]')`, 10000, 'Виктор появился в списке друзей');
    const count = await js(`document.querySelectorAll('.friend-row').length`);
    if (count !== 2) throw new Error(`Ожидалось 2 друга, в списке ${count}`);
    await shot('46-two-friends');
  });

  await step('друзья: удаление Бориса через подтверждение и ошибка неверного кода', async () => {
    await click(`.friend-row [data-action="social-remove"][data-id="${B.id}"]`);
    await waitDom(`!!document.querySelector('.confirm-modal')`, 4000, 'окно подтверждения удаления друга');
    await shot('47-confirm-remove-friend');
    await click('.confirm-modal [data-action="social-remove-confirm"]');
    await waitDom(`!document.querySelector('.friend-row[data-id="${B.id}"]')`, 9000, 'Борис удалён из списка');
    await fill('#friend-code-input', 'ZZZZ-ZZZZ');
    await js(`document.getElementById('add-friend-form').requestSubmit()`);
    await waitDom(`[...document.querySelectorAll('.toast--error .toast__text')].some(el => el.textContent.includes('не найден'))`, 8000, 'сообщение об ошибке неверного кода');
    await shot('48-friend-removed-error');
  });
}

async function friendserver({ js, shot, step, sleep }) {
  const waitDom = async (expression, timeoutMs, label) => {
    const started = Date.now();
    let last = null;
    while (Date.now() - started < timeoutMs) {
      last = await js(expression);
      if (last) return last;
      await sleep(150);
    }
    throw new Error(`Таймаут ожидания «${label}». Последнее: ${JSON.stringify(last)}`);
  };
  const click = (selector) =>
    js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('Не найден элемент: ' + ${JSON.stringify(selector)}); if (el.disabled) throw new Error('Элемент disabled: ' + ${JSON.stringify(selector)}); el.click(); return true; })()`);
  const fill = (selector, value) =>
    js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('Не найден элемент: ' + ${JSON.stringify(selector)}); el.focus(); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);

  // Внешний «сервер друга» — отдельный встроенный сервер без туннеля (как у друга с Radmin VPN / LAN).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ul-smoke-friend-server-'));
  const ext = new EmbeddedSocialHost({ store: { dir, data: {} }, tunnel: false, onUpdate: () => {} });
  const H = { id: `h-${crypto.randomUUID()}`, token: crypto.randomBytes(24).toString('hex'), nick: 'Хозяин' };
  let extBase = '';
  let myId = '';
  let myCode = '';

  try {
    await ext.start();
    const extPort = ext.getStatus().port;
    extBase = `http://127.0.0.1:${extPort}`;
    const hSync = await apiPost(extBase, 'sync', H);
    const hostCode = hSync.me.code;

    await step('сервер друзей: создание своего сервера и остановка', async () => {
      await click('[data-nav="friends"]');
      await waitDom(`!!document.querySelector('[data-action="host-start"]')`, 8000, 'кнопка «Создать сервер друзей»');
      await shot('50-friends-server-empty');
      await click('[data-action="host-start"]');
      await waitDom(`!!document.querySelector('[data-action="host-stop"]')`, 8000, 'запуск своего сервера');
      const status = await js(`window.launcher.socialServerStatus()`);
      if (!status.host || !status.host.running || !status.host.localUrl) throw new Error(`Свой сервер не запустился: ${JSON.stringify(status)}`);
      const health = await new Promise((resolve, reject) => {
        http.get(`${status.host.localUrl}/health`, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        }).on('error', reject);
      });
      if (health !== 200) throw new Error(`/health своего сервера вернул ${health}`);
      await waitDom(`!!document.querySelector('.server-box .server-box__join-note')`, 4000, 'подсказка хоста');
      await shot('51-friends-host-server');
      if (process.env.SMOKE_TUNNEL === '1') {
        const addr = await waitDom(`document.querySelector('.server-address-row code')?.textContent.trim()`, 55000, 'публичный адрес туннеля Pinggy');
        if (!/^[a-z0-9.-]+\.pinggy-free\.link:\d+$/i.test(addr)) throw new Error(`Неожиданный адрес туннеля: ${addr}`);
        await click('[data-action="copy-server-address"]');
        await waitDom(`[...document.querySelectorAll('.toast__text')].some(el => el.textContent.includes(${JSON.stringify(addr)}))`, 6000, 'тост копирования адреса сервера');
        await shot('51b-friends-host-tunnel');
      }
      await click('[data-action="host-stop"]');
      await waitDom(`!!document.querySelector('[data-action="host-start"]')`, 6000, 'остановка своего сервера');
      const after = await js(`window.launcher.socialServerStatus()`);
      if (after.host && after.host.running) throw new Error('Свой сервер не остановился');
    });

    await step('сервер друзей: ошибка неверного адреса и подключение к серверу друга', async () => {
      await fill('#join-server-input', 'плохой адрес');
      await js(`document.getElementById('join-server-form').requestSubmit()`);
      await waitDom(`[...document.querySelectorAll('.toast--error .toast__text')].some(el => el.textContent.includes('Некорректный адрес'))`, 6000, 'ошибка неверного адреса сервера');
      await fill('#join-server-input', `127.0.0.1:${extPort}`);
      await js(`document.getElementById('join-server-form').requestSubmit()`);
      await waitDom(`!!document.querySelector('.server-box__connected')`, 10000, 'подключение к серверу друга');
      const connectedText = await js(`document.querySelector('.server-box__connected')?.textContent || ''`);
      if (!connectedText.includes(`127.0.0.1:${extPort}`)) throw new Error(`В подключении неверный адрес: ${connectedText}`);
      await waitDom(`!!document.getElementById('friend-code-input')`, 4000, 'форма добавления друга после подключения');
      myCode = await waitDom(`document.querySelector('.friend-code__value')?.textContent.trim()`, 8000, 'код друга на сервере друга');
      const me = await js(`window.launcher.socialSync().then(r => ({ id: r.me.id, code: r.me.code, online: r.online }))`);
      if (!me.online || me.code !== myCode) throw new Error(`Профиль на сервере друга не совпал: ${JSON.stringify(me)}`);
      myId = me.id;
      await shot('52-friends-joined-server');
    });

    await step('сервер друзей: заявка от хозяина, принятие и чат через сервер друга', async () => {
      await apiPost(extBase, 'friend-request', { ...H, code: myCode });
      await waitDom(`!!document.querySelector('.request-row [data-action="social-accept"][data-id="${H.id}"]')`, 10000, 'входящая заявка от хозяина');
      await click(`.request-row [data-action="social-accept"][data-id="${H.id}"]`);
      await waitDom(`!!document.querySelector('.friend-row[data-id="${H.id}"]')`, 9000, 'хозяин в списке друзей');
      await shot('53-friends-friend-accepted');
      await click(`.friend-row[data-id="${H.id}"]`);
      await waitDom(`(() => { const i = document.getElementById('chat-input'); return i && !i.disabled; })()`, 6000, 'поле ввода чата');
      const myText = 'Привет с сервера друга!';
      await fill('#chat-input', myText);
      await js(`document.getElementById('chat-form').requestSubmit()`);
      await waitDom(`[...document.querySelectorAll('.msg--own .msg__bubble')].some(el => el.textContent === ${JSON.stringify(myText)})`, 8000, 'своё сообщение через сервер друга');
      const hostInbox = await apiPost(extBase, 'messages', { ...H, friendId: myId });
      if (!hostInbox.messages.some((m) => m.text === myText)) throw new Error('Хозяин не получил сообщение через свой сервер');
      const reply = 'Привет! Сервер друга работает.';
      await apiPost(extBase, 'send', { ...H, friendId: myId, text: reply });
      await waitDom(`[...document.querySelectorAll('.msg--friend .msg__bubble')].some(el => el.textContent === ${JSON.stringify(reply)})`, 10000, 'ответ хозяина через сервер друга');
      await shot('54-friends-chat-via-server');
    });

    await step('сервер друзей: отключение от сервера друга', async () => {
      await click('[data-action="social-disconnect"]');
      await waitDom(`!!document.getElementById('join-server-form')`, 8000, 'возврат формы подключения');
      const removed = await js(`!document.querySelector('.server-box__connected')`);
      if (!removed) throw new Error('Строка подключения не исчезла после отключения');
      const status = await js(`window.launcher.socialServerStatus()`);
      if (status.joinUrl) throw new Error(`Адрес сервера не сброшен: ${status.joinUrl}`);
      await shot('55-friends-disconnected');
    });
  } finally {
    try {
      const st = await js(`window.launcher.socialServerStatus()`);
      if (st.host && st.host.running) await js(`window.launcher.socialHostStop()`);
      if (st.joinUrl) await js(`window.launcher.socialDisconnectServer()`);
    } catch {
      /* ignore */
    }
    ext.stop();
    await sleep(300);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function mods({ js, shot, step, sleep }) {
  const getState = () =>
    js(`window.launcher.getInitial().then(r => ({
      installed: Object.keys(r.state.installed),
      installedMap: r.state.installed,
      downloads: Object.keys(r.state.downloads),
      modJobs: r.state.modJobs,
      catalogSource: r.catalog.meta.source
    }))`);
  const waitFor = async (predicate, timeoutMs, label) => {
    const started = Date.now();
    let last = null;
    while (Date.now() - started < timeoutMs) {
      last = await getState();
      if (predicate(last)) return last;
      await sleep(100);
    }
    throw new Error(`Таймаут ожидания «${label}». Состояние: ${JSON.stringify({ installed: last && last.installed, downloads: last && last.downloads })}`);
  };
  const waitDom = async (expression, timeoutMs, label) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const value = await js(expression);
      if (value) return value;
      await sleep(120);
    }
    throw new Error(`Таймаут ожидания «${label}»`);
  };
  const click = (selector) =>
    js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('Не найден элемент: ' + ${JSON.stringify(selector)}); if (el.disabled) throw new Error('Элемент disabled: ' + ${JSON.stringify(selector)}); el.click(); return true; })()`);

  let gameDir = null;

  await step('моды: установка ChaosCards из каталога (для установки мода)', async () => {
    await waitFor((s) => s.catalogSource === 'remote' && s.installed.length === 0, 12000, 'удалённый каталог в чистом профиле');
    await click('[data-nav="catalog"]');
    await sleep(400);
    await click('#catalog-grid [data-action="install"][data-id="chaos-cards"]');
    const s = await waitFor((x) => x.installed.includes('chaos-cards') && x.downloads.length === 0, 180000, 'установка ChaosCards');
    gameDir = s.installedMap['chaos-cards'].dir;
    if (!fs.existsSync(path.join(gameDir, 'ChaosCards.exe'))) throw new Error('Игра не установлена в библиотеку профиля');
  });

  await step('моды: раздел «Моды» в карточке игры и установка Neon Table', async () => {
    await click('[data-nav="catalog"]');
    await sleep(400);
    await click('#catalog-grid [data-open-game="chaos-cards"]');
    await waitDom(`!!document.querySelector('.game-modal .mods-section')`, 5000, 'раздел модов в карточке игры');
    const info = await js(`(() => ({
      title: document.querySelector('.mod-item__title')?.textContent.trim() || '',
      count: document.querySelectorAll('.mod-item').length,
      desc: document.querySelector('.mod-item__desc')?.textContent || '',
      action: document.querySelector('.mod-item [data-action="install-mod"]')?.textContent.trim() || ''
    }))()`);
    if (info.count !== 1 || info.title !== 'Neon Table') throw new Error(`Неверный список модов: ${JSON.stringify(info)}`);
    await shot('50-game-modal-mod');
    await click('.mod-item [data-action="install-mod"]');
    await waitDom(`document.querySelector('.mod-item .pill--success')?.textContent.includes('Установлен')`, 12000, 'статус «Установлен» у мода');
    const target = path.join(gameDir, 'Mods', 'neon-table');
    const themePath = path.join(target, 'theme.json');
    if (!fs.existsSync(themePath)) throw new Error(`Мод не распакован в ${target}`);
    const theme = JSON.parse(fs.readFileSync(themePath, 'utf8'));
    if (theme.cardBack !== 'neon-gradient') throw new Error('Содержимое theme.json не совпадает с опубликованным модом');
    if (!fs.existsSync(path.join(target, 'README.txt'))) throw new Error('README.txt мода не установлен');
    const leftover = fs.existsSync(path.join(gameDir, '.mod-staging'));
    if (leftover) throw new Error('Временная папка .mod-staging не удалена после установки мода');
    const st = await getState();
    const rec = st.installedMap['chaos-cards'].mods && st.installedMap['chaos-cards'].mods['neon-table'];
    if (!rec || rec.version !== '1.0.0') throw new Error(`Мод не учтён в состоянии: ${JSON.stringify(st.installedMap['chaos-cards'].mods)}`);
    await sleep(350);
    await shot('51-game-modal-mod-installed');
  });

  await step('моды: удаление мода из карточки игры', async () => {
    await click('.mod-item [data-action="remove-mod"]');
    await waitDom(`!!document.querySelector('.mod-item [data-action="install-mod"]') && !document.querySelector('.mod-item .pill--success')`, 10000, 'мод удалён из карточки');
    const target = path.join(gameDir, 'Mods', 'neon-table');
    if (fs.existsSync(target)) throw new Error('Папка мода всё ещё существует после удаления');
    const st = await getState();
    const rec = st.installedMap['chaos-cards'].mods && st.installedMap['chaos-cards'].mods['neon-table'];
    if (rec) throw new Error('Мод остался в состоянии после удаления');
    await shot('52-game-modal-mod-removed');
    await click('.game-modal [data-action="close-modal"]');
  });
}

async function updateall({ js, shot, step, sleep }) {
  const getSnap = () =>
    js(`window.launcher.getInitial().then(r => ({
      source: r.catalog.meta.source,
      error: r.catalog.meta.error,
      games: r.catalog.catalog.games.map(g => ({ id: g.id, title: g.title, version: g.version, executable: g.executable })),
      installed: r.state.installed,
      downloads: r.state.downloads,
      libraryDir: r.state.settings.libraryDir
    }))`);

  const waitSnap = async (predicate, timeoutMs, label) => {
    const started = Date.now();
    let last = null;
    while (Date.now() - started < timeoutMs) {
      last = await getSnap();
      if (predicate(last)) return last;
      await sleep(150);
    }
    throw new Error(`Таймаут ожидания «${label}». Загрузки: ${JSON.stringify(Object.keys((last && last.downloads) || {}))}`);
  };

  const waitDom = async (expression, timeoutMs, label) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const value = await js(expression);
      if (value) return value;
      await sleep(150);
    }
    throw new Error(`Таймаут ожидания «${label}»`);
  };

  let targets = [];

  await step('поиск игр с обновлением в лаунчере', async () => {
    const snap = await waitSnap((s) => s.source === 'remote', 12000, 'онлайн-каталог');
    targets = snap.games.filter((g) => snap.installed[g.id] && snap.installed[g.id].version !== g.version);
    if (targets.length === 0) throw new Error('Лаунчер не видит ни одного обновления');
    console.log('[smoke] найдены обновления:', targets.map((g) => `${g.id} ${snap.installed[g.id].version} -> ${g.version}`).join(', '));
    await js(`document.querySelector('[data-nav="library"]').click()`);
    await waitDom(`document.querySelectorAll('.lib-row [data-action="install"]').length >= ${targets.length}`, 8000, 'кнопки «Обновить» в библиотеке');
    await sleep(400);
    await shot('60-library-updates-available');
  });

  await step('запуск обновления всех игр с обновлением через кнопки лаунчера', async () => {
    for (const game of targets) {
      await js(`(() => { const el = document.querySelector('.lib-row [data-action="install"][data-id="${game.id}"]'); if (!el) throw new Error('Нет кнопки обновления для ${game.id}'); el.click(); return true; })()`);
      await sleep(150);
    }
    const snap = await waitSnap(
      (s) =>
        targets.every((g) => s.installed[g.id] && s.installed[g.id].version === g.version && s.installed[g.id].source === 'download') &&
        Object.keys(s.downloads).length === 0,
      180000,
      'установка всех обновлений'
    );
    console.log('[smoke] после обновления:', targets.map((g) => `${g.id} ${snap.installed[g.id].version} (${snap.installed[g.id].dir})`).join('; '));
    await sleep(500);
  });

  await step('проверка установленных файлов и отсутствия оставшихся обновлений', async () => {
    const snap = await getSnap();
    for (const game of targets) {
      const inst = snap.installed[game.id];
      if (!inst) throw new Error(`Нет записи установки ${game.id}`);
      const exe = path.join(inst.dir, inst.executable || game.executable);
      if (!fs.existsSync(exe)) throw new Error(`Не найден файл игры после обновления: ${exe}`);
      if (!fs.existsSync(path.join(inst.dir, `${game.executable.replace(/\.exe$/i, '')}_Data`, 'globalgamemanagers'))) {
        throw new Error(`Не найдена папка данных Unity после обновления ${game.id}`);
      }
    }
    const remaining = snap.games.filter((g) => snap.installed[g.id] && snap.installed[g.id].version !== g.version);
    if (remaining.length > 0) throw new Error(`Остались игры с обновлением: ${remaining.map((g) => g.id).join(', ')}`);
    await waitDom(`document.querySelectorAll('.lib-row [data-action="install"]').length === 0`, 8000, 'кнопки «Обновить» исчезли');
    await sleep(400);
    await shot('61-library-updated');
  });
}

async function paste({ window, js, shot, step, sleep }) {
  const { clipboard } = require('electron');
  const testPaste = async (navigate, selector, text) => {
    clipboard.writeText(text);
    await js(`document.querySelector('[data-nav="${navigate}"]').click()`);
    await sleep(500);
    await js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('Нет поля ' + ${JSON.stringify(selector)}); el.focus(); el.value = ''; return true; })()`);
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'V', modifiers: ['control'] });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'V', modifiers: ['control'] });
    await sleep(400);
    return js(`document.querySelector(${JSON.stringify(selector)})?.value || ''`);
  };

  await step('вставка Ctrl+V в поле адреса каталога', async () => {
    const text = 'http://127.0.0.1:8765/catalog.json?paste=ok';
    const value = await testPaste('settings', '#catalog-url', text);
    if (value !== text) throw new Error(`Ctrl+V не вставил текст в поле адреса каталога: ${JSON.stringify(value)}`);
    await shot('70-paste-catalog-url');
  });

  await step('вставка Ctrl+V в поле кода друга', async () => {
    const text = 'ABCD-EFGH';
    const value = await testPaste('friends', '#friend-code-input', text);
    if (value !== text) throw new Error(`Ctrl+V не вставил текст в поле кода друга: ${JSON.stringify(value)}`);
    await js(`(() => { const el = document.getElementById('friend-code-input'); if (el) el.value = ''; return true; })()`);
    await shot('71-paste-friend-code');
  });
}

module.exports = { visual, download, compact, social, friendserver, mods, updateall, paste };
