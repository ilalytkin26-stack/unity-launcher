'use strict';

const fs = require('fs');
const path = require('path');

class Store {
  constructor(filePath, defaultsFactory) {
    this.filePath = filePath;
    this.dir = path.dirname(filePath);
    this.defaultsFactory = defaultsFactory;
    this.data = null;
  }

  load() {
    let loaded = null;
    try {
      if (fs.existsSync(this.filePath)) {
        loaded = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      }
    } catch (err) {
      try {
        fs.copyFileSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}.bak`);
      } catch {
        /* ignore */
      }
    }
    const defaults = this.defaultsFactory();
    this.data = this._merge(defaults, loaded && typeof loaded === 'object' ? loaded : {});
    return this.data;
  }

  _merge(defaults, loaded) {
    const result = { ...defaults, ...loaded };
    result.settings = { ...defaults.settings, ...(loaded.settings || {}) };
    if (!Array.isArray(result.settings.scanRoots)) result.settings.scanRoots = defaults.settings.scanRoots;
    if (!Array.isArray(result.ignoredPaths)) result.ignoredPaths = [];
    if (!result.installed || typeof result.installed !== 'object') result.installed = {};
    if (!result.stats || typeof result.stats !== 'object') result.stats = {};
    if (!result.downloads || typeof result.downloads !== 'object') result.downloads = {};
    return result;
  }

  save() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }
}

module.exports = { Store };
