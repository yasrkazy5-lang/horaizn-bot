'use strict';

/**
 * Horizon Control - Starling TCP client
 * No third-party dependencies. Node.js built-ins only.
 */
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const DEFAULT_CONFIG = '/storage/emulated/0/Starling/horizon-control.json';

class HorizonControl extends EventEmitter {
  constructor(options = {}) {
    super();
    this.configPath = options.configPath || process.env.HORIZON_CONFIG || DEFAULT_CONFIG;
    this.timeout = Math.max(1000, Number(options.timeout) || 8000);
    this._config = null;
    this._lastStatus = null;
  }

  readConfig() {
    const raw = fs.readFileSync(this.configPath, 'utf8');
    const config = JSON.parse(raw);
    const port = Number(config.port);
    const token = String(config.token || '');
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Invalid Starling control port in horizon-control.json');
    }
    if (!token) throw new Error('Starling control token is missing');
    this._config = { host: config.host || '127.0.0.1', port, token };
    return this._config;
  }

  request(command) {
    if (typeof command !== 'string' || !command.trim()) {
      return Promise.reject(new Error('A non-empty Horizon command is required'));
    }
    let config;
    try { config = this.readConfig(); } catch (error) {
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: config.host, port: config.port });
      let buffer = '';
      let phase = 'auth';
      let settled = false;

      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        socket.setTimeout(0);
        socket.destroy();
        if (error) reject(error);
        else resolve(value);
      };

      socket.setTimeout(this.timeout, () => {
        finish(new Error('Timed out waiting for Starling response'));
      });
      socket.once('error', error => finish(new Error('Starling connection failed: ' + error.message)));
      socket.once('connect', () => {
        socket.write('auth ' + config.token + '\n' + command.trim() + '\n');
      });
      socket.on('data', chunk => {
        buffer += chunk.toString('utf8');
        let newline;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          let payload;
          try { payload = JSON.parse(line); } catch (_) {
            finish(new Error('Invalid JSON response from Starling: ' + line.slice(0, 180)));
            return;
          }
          if (phase === 'auth') {
            if (!payload || payload.ok !== true) {
              finish(new Error('Starling authentication was rejected'));
              return;
            }
            phase = 'result';
            continue;
          }
          if (payload && payload.ok === false) {
            finish(new Error(payload.error || payload.message || 'Starling command failed'));
            return;
          }
          finish(null, payload);
          return;
        }
      });
    });
  }

  async hello() { return this.request('hello'); }
  async status() {
    const result = await this.request('status');
    this._lastStatus = result;
    this.emit('status', result);
    return result;
  }
  async state() { return this.request('state'); }
  async inventory() { return this.request('inventory'); }
  async entities(radius = 16, type = '') {
    const r = Math.max(1, Math.min(128, Number(radius) || 16));
    return this.request('entities ' + r + (type ? ' ' + quoteArg(type) : ''));
  }
  async messages() { return this.request('messages'); }
  async events() { return this.request('events'); }
  async screen() { return this.request('screen'); }

  async move(direction, amount = 1, options = {}) {
    const allowed = new Set(['forward', 'back', 'left', 'right', 'up', 'down']);
    if (!allowed.has(direction)) throw new Error('Unsupported movement direction');
    const n = Math.max(0.1, Math.min(100, Number(amount) || 1));
    return this.request('move ' + direction + ' ' + n + (options.sprint ? ' --sprint' : ''));
  }
  async goto(x, y, z) {
    return this.request('goto ' + [x, y, z].map(integerCoordinate).join(' '));
  }
  async look(yaw, pitch) {
    return this.request('look ' + finiteNumber(yaw) + ' ' + finiteNumber(pitch));
  }
  async breakBlock(x, y, z) {
    return this.request('break ' + [x, y, z].map(integerCoordinate).join(' '));
  }
  async placeBlock(x, y, z, item) {
    const suffix = item ? ' --item ' + quoteArg(item) : '';
    return this.request('place ' + [x, y, z].map(integerCoordinate).join(' ') + suffix);
  }
  async attack(entityId) {
    return this.request('attack' + (entityId == null ? '' : ' ' + String(entityId)));
  }
  async chat(message) {
    return this.request('chat ' + quoteArg(String(message).slice(0, 256)));
  }
  async command(command) {
    return this.request('command ' + String(command).replace(/[\r\n]/g, ' ').slice(0, 256));
  }
  async stop() { return this.request('stop'); }
}

function finiteNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error('Coordinate/angle must be a finite number');
  return String(n);
}
function integerCoordinate(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error('Coordinates must be finite numbers');
  return String(Math.round(n));
}
function quoteArg(value) {
  return '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ') + '"';
}

module.exports = { HorizonControl };
