import { compareVersions } from './utils.js';

export const app = {
  page: 'home',
  catalog: null,
  catalogMeta: null,
  state: null,
  appInfo: null,
  query: '',
  genre: 'all',
  sort: 'default',
  modal: null,
  pending: new Set(),
  scanning: false,
  refreshing: false,
  socialPollTimer: null,
  socialHost: null,
  joinServerUrl: null,
  serverUrl: null,
  activeChatId: null,
  chatMessages: [],
  chatLastId: 0,
  chatLoading: false,
  chatError: null,
  editingNick: false,
  friendsLeftSig: '',
  chatSig: 'none',
  lastFocus: null,
};

export function games() {
  return (app.catalog && app.catalog.games) || [];
}

export function getGame(id) {
  return games().find((g) => g.id === id) || null;
}

export function getInstalled(id) {
  return (app.state && app.state.installed && app.state.installed[id]) || null;
}

export function getJob(id) {
  return (app.state && app.state.downloads && app.state.downloads[id]) || null;
}

export function getStats(id) {
  return (app.state && app.state.stats && app.state.stats[id]) || null;
}

export function isRunning(id) {
  return !!(app.state && Array.isArray(app.state.running) && app.state.running.includes(id));
}

export function isUpdateAvailable(id) {
  const game = getGame(id);
  const inst = getInstalled(id);
  if (!game || !inst) return false;
  return compareVersions(inst.version, game.version) < 0;
}

export function installedIds() {
  return Object.keys((app.state && app.state.installed) || {});
}

export function lastPlayedTime(id) {
  const stats = getStats(id);
  const t = stats && stats.lastPlayed ? new Date(stats.lastPlayed).getTime() : 0;
  return Number.isFinite(t) ? t : 0;
}
