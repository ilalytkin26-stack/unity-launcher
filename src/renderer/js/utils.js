export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function trimNumber(value, digits) {
  const text = value.toFixed(digits).replace('.', ',');
  return digits > 0 ? text.replace(/,0+$/, '') : text;
}

export function fmtBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${Math.round(n)} Б`;
  if (n < 1024 ** 2) {
    const v = n / 1024;
    return `${trimNumber(v, v < 10 ? 1 : 0)} КБ`;
  }
  if (n < 1024 ** 3) {
    const v = n / 1024 ** 2;
    return `${trimNumber(v, v < 100 ? 1 : 0)} МБ`;
  }
  const v = n / 1024 ** 3;
  return `${trimNumber(v, v < 100 ? 1 : 0)} ГБ`;
}

export function fmtSpeed(bytesPerSecond) {
  const n = Number(bytesPerSecond) || 0;
  return n > 0 ? `${fmtBytes(n)}/с` : '—';
}

export function fmtEta(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return '';
  if (s < 1) return 'меньше секунды';
  if (s < 60) return `${Math.round(s)} с`;
  const total = Math.round(s);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  return `${m}:${String(sec).padStart(2, '0')}`;
}

export function fmtPlaytime(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s === 0) return '0 мин';
  if (s < 60) return 'меньше минуты';
  const totalMinutes = Math.floor(s / 60);
  if (totalMinutes < 60) return `${totalMinutes} мин`;
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return m > 0 ? `${h} ч ${m} мин` : `${h} ч`;
}

export function pluralRu(n, forms) {
  const abs = Math.abs(Number(n) || 0) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return forms[2];
  if (last > 1 && last < 5) return forms[1];
  if (last === 1) return forms[0];
  return forms[2];
}

export function pluralGames(n) {
  return `${n} ${pluralRu(n, ['игра', 'игры', 'игр'])}`;
}

export function fmtDate(iso, { withTime = false } = {}) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const date = d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' }).replace(/\s*г\.$/, '');
  if (!withTime) return date;
  const time = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  return `${date}, ${time}`;
}

export function fmtRelativeDay(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOf(now) - startOf(d)) / 86400000);
  if (diffDays === 0) return 'сегодня';
  if (diffDays === 1) return 'вчера';
  return fmtDate(iso);
}

export function compareVersions(a, b) {
  const pa = String(a || '0').split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

export function icon(name, extraClass = '') {
  return `<svg class="icon${extraClass ? ` ${extraClass}` : ''}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}

export function initials(title) {
  const clean = String(title || '?').split(':')[0].trim();
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

export function coverSrc(game) {
  return game.coverRemote || `assets/covers/${game.id}.svg`;
}

export function phaseLabel(phase) {
  const map = {
    queued: 'В очереди',
    downloading: 'Загрузка',
    verifying: 'Проверка целостности',
    extracting: 'Распаковка',
    installing: 'Установка',
    paused: 'Загрузка на паузе',
    error: 'Ошибка загрузки',
  };
  return map[phase] || 'Загрузка';
}

export function cleanError(err) {
  const raw = String((err && err.message) || err || 'Неизвестная ошибка');
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim();
}

export function cssEscape(value) {
  if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(String(value));
  return String(value).replace(/["\\]/g, '\\$&');
}
