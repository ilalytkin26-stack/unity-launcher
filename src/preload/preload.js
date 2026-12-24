'use strict';

const { contextBridge, ipcRenderer } = require('electron');

async function invoke(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (result && result.ok === false) throw new Error(result.error || 'Неизвестная ошибка');
  return result && Object.prototype.hasOwnProperty.call(result, 'data') ? result.data : result;
}

contextBridge.exposeInMainWorld('launcher', {
  getInitial: () => invoke('app:initial'),
  refreshCatalog: () => invoke('catalog:refresh'),
  scanLibrary: () => invoke('library:scan'),
  startDownload: (gameId) => invoke('download:start', gameId),
  pauseDownload: (gameId) => invoke('download:pause', gameId),
  resumeDownload: (gameId) => invoke('download:resume', gameId),
  cancelDownload: (gameId) => invoke('download:cancel', gameId),
  installMod: (gameId, modId) => invoke('mod:install', gameId, modId),
  uninstallMod: (gameId, modId) => invoke('mod:uninstall', gameId, modId),
  socialSync: () => invoke('social:sync'),
  socialSetNick: (nick) => invoke('social:setNick', nick),
  socialAddFriend: (code) => invoke('social:addFriend', code),
  socialRespond: (fromId, accept) => invoke('social:respond', fromId, accept),
  socialRemoveFriend: (friendId) => invoke('social:removeFriend', friendId),
  socialMessages: (friendId) => invoke('social:messages', friendId),
  socialSend: (friendId, text) => invoke('social:send', friendId, text),
  socialServerStatus: () => invoke('social:hostStatus'),
  socialHostStart: () => invoke('social:hostStart'),
  socialHostRetry: () => invoke('social:hostRetry'),
  socialHostStop: () => invoke('social:hostStop'),
  socialConnectServer: (address) => invoke('social:connectServer', address),
  socialDisconnectServer: () => invoke('social:disconnectServer'),
  launchGame: (gameId) => invoke('game:launch', gameId),
  uninstallGame: (gameId) => invoke('game:uninstall', gameId),
  openGameFolder: (gameId) => invoke('game:openFolder', gameId),
  openPath: (kind) => invoke('app:openPath', kind),
  chooseDirectory: (options) => invoke('dialog:chooseDirectory', options),
  updateSettings: (patch) => invoke('settings:update', patch),
  addScanRoot: () => invoke('settings:addScanRoot'),
  removeScanRoot: (root) => invoke('settings:removeScanRoot', root),
  onEvent: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('app:event', listener);
    return () => ipcRenderer.removeListener('app:event', listener);
  },
  window: {
    minimize: () => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('window:toggleMaximize'),
    close: () => ipcRenderer.invoke('window:close'),
  },
});
