'use strict';

/**
 * Встроенный «сервер друзей» лаунчера (режим хоста, как комната в ArenaDuo):
 *  - HTTP API /api/social/* на 0.0.0.0:47800..47819 (данные — social-host-data.json в профиле лаунчера);
 *  - бесплатный публичный TCP-туннель Pinggy через встроенный в Windows ssh.exe
 *    (те же параметры, что в ArenaDuo/FreeTunnel.cs), с автоперезапуском при обрыве/истечении 60 минут;
 *  - прямые адреса (IP:порт) для Radmin VPN / Tailscale / локальной сети.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const { spawn } = require('child_process');
const { createSocialApi } = require('./social-api');

const SSH_USER = 'tcp@free.pinggy.io';
const START_TIMEOUT_MS = 45000;
const RESTART_DELAY_MS = 1800;
const MAX_FAST_RESTARTS = 3;
const BASE_PORT = 47800;
const PORT_TRIES = 20;

class EmbeddedSocialHost {
  constructor({ store, onUpdate, tunnel }) {
    this.store = store;
    this.onUpdate = onUpdate || (() => {});
    this.tunnelEnabled = tunnel !== false;
    this.dataFile = path.join(store.dir, 'social-host-data.json');
    this.api = createSocialApi({ dataFile: this.dataFile, log: (...args) => console.error('[social-host]', ...args) });
    this.server = null;
    this.port = 0;
    this.running = false;
    this.tunnel = { status: 'off', host: '', port: 0, address: '', error: '' };
    this.ssh = null;
    this.sshGen = 0;
    this.sshStartedAt = 0;
    this.tunnelTimer = null;
    this.restartTimer = null;
    this.restartCount = 0;
    this.stopping = false;
    this._startingPromise = null;
  }

  isRunning() {
    return this.running;
  }

  getLocalApiUrl() {
    return this.running ? `http://127.0.0.1:${this.port}/api/social/` : null;
  }

  _directAddresses() {
    if (!this.running) return [];
    const list = [];
    let nets = {};
    try {
      nets = os.networkInterfaces();
    } catch {
      return list;
    }
    const seen = new Set();
    for (const name of Object.keys(nets)) {
      for (const addr of nets[name] || []) {
        const isV4 = addr.family === 'IPv4' || addr.family === 4;
        if (!isV4 || addr.internal) continue;
        if (!addr.address || addr.address.startsWith('169.254.')) continue;
        const key = addr.address;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({ name, address: `${addr.address}:${this.port}` });
      }
    }
    return list;
  }

  getStatus() {
    return {
      running: this.running,
      port: this.port,
      localUrl: this.running ? `http://127.0.0.1:${this.port}` : null,
      directAddresses: this._directAddresses(),
      tunnel: { ...this.tunnel },
    };
  }

  _emit() {
    try {
      this.onUpdate(this.getStatus());
    } catch {
      /* ignore */
    }
  }

  async start() {
    if (this._startingPromise) return this._startingPromise;
    this._startingPromise = this._start().finally(() => {
      this._startingPromise = null;
    });
    return this._startingPromise;
  }

  async _start() {
    if (!this.running) await this._listen();
    this.stopping = false;
    if (this.tunnelEnabled && (this.tunnel.status === 'off' || this.tunnel.status === 'failed')) {
      this.restartCount = 0;
      this._spawnTunnel();
    }
    return this.getStatus();
  }

  _listen() {
    return new Promise((resolve, reject) => {
      let attemptPort = BASE_PORT;
      const attempt = () => {
        if (attemptPort >= BASE_PORT + PORT_TRIES) {
          reject(new Error(`Не удалось занять порт для сервера друзей (${BASE_PORT}–${BASE_PORT + PORT_TRIES - 1}).`));
          return;
        }
        const port = attemptPort;
        const srv = http.createServer((req, res) => {
          let pathname = '/';
          try {
            pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
          } catch {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Bad Request');
            return;
          }
          if (this.api.isSocialPath(pathname)) {
            this.api.handle(req, res, pathname);
            return;
          }
          const body = Buffer.from(JSON.stringify({ ok: true, service: 'unity-launcher-social-host' }), 'utf8');
          res.writeHead(pathname === '/' || pathname === '/health' ? 200 : 404, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': body.length,
            'Access-Control-Allow-Origin': '*',
          });
          res.end(body);
        });
        srv.keepAliveTimeout = 65000;
        srv.headersTimeout = 66000;
        srv.once('error', (err) => {
          if (err && err.code === 'EADDRINUSE') {
            attemptPort += 1;
            attempt();
          } else {
            reject(err);
          }
        });
        srv.listen(port, '0.0.0.0', () => {
          this.server = srv;
          this.port = port;
          this.running = true;
          resolve();
        });
      };
      attempt();
    });
  }

  _findSsh() {
    const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const candidates = [
      path.join(sysRoot, 'System32', 'OpenSSH', 'ssh.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'OpenSSH', 'ssh.exe'),
    ];
    for (const c of candidates) {
      try {
        if (fs.existsSync(c)) return c;
      } catch {
        /* ignore */
      }
    }
    for (const dir of String(process.env.PATH || '').split(';')) {
      if (!dir.trim()) continue;
      try {
        const c = path.join(dir.trim(), 'ssh.exe');
        if (fs.existsSync(c)) return c;
      } catch {
        /* ignore */
      }
    }
    return null;
  }

  _ensureAskPass() {
    // OpenSSH на Windows не запускает askpass по пути с кириллицей (C:\Users\Илья\...),
    // поэтому используем ASCII-путь C:\Users\Public (или ProgramData).
    const candidates = [
      path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'UnityLauncher_askpass.bat'),
      path.join(process.env.ProgramData || 'C:\\ProgramData', 'UnityLauncher_askpass.bat'),
      path.join(os.tmpdir(), 'UnityLauncher', 'askpass.bat'),
    ];
    for (const bat of candidates) {
      try {
        fs.mkdirSync(path.dirname(bat), { recursive: true });
        fs.writeFileSync(bat, '@echo off\r\necho x\r\n', 'ascii');
        return bat;
      } catch {
        /* пробуем следующий путь */
      }
    }
    return '';
  }

  _killTunnelProcess() {
    this.sshGen += 1;
    if (this.tunnelTimer) {
      clearTimeout(this.tunnelTimer);
      this.tunnelTimer = null;
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.ssh;
    this.ssh = null;
    if (child) {
      try {
        if (!child.killed) child.kill();
      } catch {
        /* ignore */
      }
    }
  }

  _failTunnel(message) {
    this._killTunnelProcess();
    this.tunnel = { status: 'failed', host: '', port: 0, address: '', error: message };
    this._emit();
  }

  _handleTunnelLine(line, gen) {
    if (gen !== this.sshGen) return;
    const m = /tcp:\/\/([A-Za-z0-9.-]+):(\d{1,5})/.exec(line);
    if (!m) return;
    const host = m[1];
    const port = Number(m[2]);
    if (!host || !host.includes('.') || host.length > 120 || !(port > 0 && port <= 65535)) return;
    if (this.tunnelTimer) {
      clearTimeout(this.tunnelTimer);
      this.tunnelTimer = null;
    }
    this.tunnel = { status: 'ready', host, port, address: `${host}:${port}`, error: '' };
    this._emit();
  }

  _spawnTunnel() {
    if (this.stopping || !this.running) return;
    this._killTunnelProcess();
    this.tunnel = { status: 'starting', host: '', port: 0, address: '', error: '' };
    this._emit();

    const ssh = this._findSsh();
    if (!ssh) {
      this._failTunnel('не найден встроенный SSH-клиент Windows (OpenSSH)');
      return;
    }
    const askpass = this._ensureAskPass();
    const args = [
      '-T', '-p', '443',
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=NUL',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ConnectTimeout=10',
      '-o', 'PreferredAuthentications=password',
      '-o', 'PubkeyAuthentication=no',
      '-o', 'NumberOfPasswordPrompts=1',
      '-R', `0:127.0.0.1:${this.port}`,
      SSH_USER,
    ];
    const env = { ...process.env };
    if (askpass) {
      env.SSH_ASKPASS = askpass;
      env.SSH_ASKPASS_REQUIRE = 'force';
      env.DISPLAY = '1';
    }

    const gen = ++this.sshGen;
    let child;
    try {
      child = spawn(ssh, args, { env, cwd: os.tmpdir(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      this._failTunnel(`ошибка запуска туннеля: ${err.message}`);
      return;
    }
    this.ssh = child;
    this.sshStartedAt = Date.now();
    if (process.env.LAUNCHER_DEBUG_SOCIAL) console.log('[social-host] ssh spawn pid', child.pid, 'askpass=', askpass);

    const onData = (chunk) => {
      if (gen !== this.sshGen || this.stopping) return;
      for (const raw of String(chunk).split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('RB:')) continue;
        if (process.env.LAUNCHER_DEBUG_SOCIAL) console.log('[social-host] ssh:', line);
        this._handleTunnelLine(line, gen);
      }
    };
    if (child.stdout) child.stdout.on('data', onData);
    if (child.stderr) child.stderr.on('data', onData);

    child.on('error', (err) => {
      if (process.env.LAUNCHER_DEBUG_SOCIAL) console.log('[social-host] ssh error:', err.message);
      if (gen !== this.sshGen) return;
      this._failTunnel(`ошибка SSH: ${err.message}`);
    });

    child.on('exit', (code) => {
      if (gen !== this.sshGen || this.stopping) return;
      this.ssh = null;
      if (this.tunnelTimer) {
        clearTimeout(this.tunnelTimer);
        this.tunnelTimer = null;
      }
      const ranLong = Date.now() - this.sshStartedAt > 5 * 60 * 1000;
      if (ranLong) this.restartCount = 0;
      if (process.env.LAUNCHER_DEBUG_SOCIAL) console.log('[social-host] ssh exit code', code, 'ranLong', ranLong, 'restartCount', this.restartCount);
      if (this.restartCount < MAX_FAST_RESTARTS) {
        this.restartCount += 1;
        this.tunnel = { status: 'starting', host: '', port: 0, address: '', error: '' };
        this._emit();
        this.restartTimer = setTimeout(
          () => {
            this.restartTimer = null;
            this._spawnTunnel();
          },
          ranLong ? 300 : RESTART_DELAY_MS
        );
      } else {
        this._failTunnel(
          ranLong
            ? 'бесплатная сессия туннеля истекла (лимит 60 минут)'
            : `не удалось подключиться к бесплатному серверу (код выхода ${code})`
        );
      }
    });

    this.tunnelTimer = setTimeout(() => {
      if (gen !== this.sshGen || this.tunnel.status !== 'starting') return;
      this._failTunnel('бесплатный сервис не выдал адрес за 45 секунд');
    }, START_TIMEOUT_MS);
  }

  retryTunnel() {
    if (!this.running) return this.start();
    if (!this.tunnelEnabled) return this.getStatus();
    this.stopping = false;
    this.restartCount = 0;
    this._spawnTunnel();
    return this.getStatus();
  }

  stop() {
    this.stopping = true;
    this._killTunnelProcess();
    this.tunnel = { status: 'off', host: '', port: 0, address: '', error: '' };
    if (this.server) {
      try {
        this.server.close();
      } catch {
        /* ignore */
      }
    }
    this.server = null;
    this.port = 0;
    this.running = false;
    this.restartCount = 0;
    this._emit();
  }

  shutdownSync() {
    this.stopping = true;
    this._killTunnelProcess();
    if (this.server) {
      try {
        this.server.close();
      } catch {
        /* ignore */
      }
    }
    this.server = null;
    this.port = 0;
    this.running = false;
  }
}

module.exports = { EmbeddedSocialHost };
