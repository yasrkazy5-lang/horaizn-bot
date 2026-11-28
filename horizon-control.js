'use strict';
// =====================================================================
//  بوت ماين كرافت (MineBot) v4 - ملف واحد: سيرفر + أسطول بوتات + واجهة
//  التشغيل:  cd ~/minebot && node بوت_ماين_كرافت.js
//  ثم افتح:  http://127.0.0.1:3000
//  متغيرات اختيارية: MC_HOST MC_PORT MC_USER MC_VERSION MC_OWNER MC_AUTH
//                     WEB_PORT WEB_HOST
//  الإعدادات تحفظ تلقائياً في:  ~/.minebot_data.json
// =====================================================================

const fs = require('fs');
const net = require('net');

// ---------------------------- تقرير الأخطاء بالتفصيل ----------------------------
// كل خطأ يتسجل في ملف أخطاء_البوت.log مع الحالة والمكان والمكدس، وفي اللوق ملخص
const ERR_LOG_FILE = require('path').join(__dirname, 'أخطاء_البوت.log');
function errorReport(c, where, err) {
  const e = err || {};
  const msg = e.message || String(e);
  const lines = String(e.stack || '').split('\n').slice(0, 8).map((x) => x.trim());
  let state = {};
  try {
    const b = c && c.bot;
    state = c ? {
      bot: c.label || (c.cfg && c.cfg.username),
      status: c.status,
      mode: c.mode,
      task: c.task,
      pos: b && b.entity ? [Math.round(b.entity.position.x), Math.round(b.entity.position.y), Math.round(b.entity.position.z)] : null,
      health: b ? b.health : null,
      held: b && b.heldItem ? b.heldItem.name : null,
      gather: c.gather ? { name: c.gather.name, got: c.gather.got, qty: c.gather.qty, status: c.gather.status } : null,
    } : {};
  } catch (_) { /* تجاهل */ }
  const rec = { time: new Date().toISOString(), where: where, message: msg, stack: lines, state: state };
  try { fs.appendFileSync(ERR_LOG_FILE, JSON.stringify(rec) + '\n'); } catch (_) { /* تجاهل */ }
  const summary = 'خطأ في ' + where + ': ' + msg + ' (التفاصيل في أخطاء_البوت.log)';
  if (c) logC(c, 'err', summary);
  else console.error(summary);
  return rec;
}
process.on('uncaughtException', (e) => { errorReport(null, 'uncaughtException', e); });
process.on('unhandledRejection', (e) => { errorReport(null, 'unhandledRejection', e); });
const zlib = require('zlib');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const armorManager = require('mineflayer-armor-manager');
const { Vec3 } = require('vec3');

// مكتبات اختيارية: إن لم تكن مثبتة تعمل البقية بدونها
let viewerLib = null;
viewerLib = null; // الكاميرا الحية 3D موقوفة
let collectPlugin = null;
try { collectPlugin = require('mineflayer-collectblock').plugin; } catch (e) { console.log('mineflayer-collectblock غير مثبتة: سيُستخدم جمع الخشب البسيط'); }
let viewerPortSeq = 3100;

const WEB = {
  port: parseInt(process.env.WEB_PORT || '3000', 10),
  host: process.env.WEB_HOST || '127.0.0.1'
};
const AUTH = process.env.MC_AUTH || 'offline';
const DATA_FILE = path.join(os.homedir(), '.minebot_data.json');
const RADAR_DIST = 24;

const DEFAULTS = {
  autoReconnect: true, autoDefense: true, autoEat: true, kiting: true,
  creeper: true, mlg: true, autoBridge: true, radar: true, autoSort: true, autoArmor: true, guardOwner: true
};


/* ---------------------------- Horizon Control / Starling engine ----------------------------
 * Embedded in this single file: no separate horizon-control.js is required.
 * Reads the Starling config created by the Starling app and sends one command per TCP session.
 */
class HorizonControl {
  constructor(options) {
    options = options || {};
    this.configPath = options.configPath || process.env.HORIZON_CONFIG || '/storage/emulated/0/Starling/horizon-control.json';
    this.timeout = Math.max(1000, Number(options.timeout) || 8000);
  }
  readConfig() {
    const config = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
    const port = Number(config.port), token = String(config.token || '');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('منفذ Starling غير صحيح');
    if (!token) throw new Error('رمز مصادقة Starling غير موجود');
    return { host: config.host || '127.0.0.1', port, token };
  }
  request(command) {
    if (typeof command !== 'string' || !command.trim() || /[\r\n]/.test(command)) return Promise.reject(new Error('أمر Starling غير صالح'));
    let cfg;
    try { cfg = this.readConfig(); } catch (e) { return Promise.reject(e); }
    return new Promise((resolve, reject) => {
      const socket = require('net').createConnection({ host: cfg.host, port: cfg.port });
      let buffer = '', phase = 0, settled = false;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        socket.setTimeout(0);
        socket.destroy();
        if (err) reject(err); else resolve(value);
      };
      socket.setTimeout(this.timeout, () => finish(new Error('انتهت مهلة انتظار Starling')));
      socket.once('error', e => finish(new Error('تعذر الاتصال بـ Starling: ' + e.message)));
      socket.once('connect', () => socket.write('auth ' + cfg.token + '\n' + command.trim() + '\n'));
      socket.on('data', chunk => {
        buffer += chunk.toString('utf8');
        let at;
        while ((at = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, at).trim(); buffer = buffer.slice(at + 1);
          if (!line) continue;
          let data;
          try { data = JSON.parse(line); } catch (_) { finish(new Error('رد غير مفهوم من Starling')); return; }
          if (phase++ === 0) {
            if (!data || data.ok !== true) { finish(new Error('Starling رفض المصادقة')); return; }
            continue;
          }
          if (data && data.ok === false) { finish(new Error(data.error || data.message || 'فشل أمر Starling')); return; }
          finish(null, data); return;
        }
      });
    });
  }
  status() { return this.request('status'); }
  state() { return this.request('state'); }
  inventory() { return this.request('inventory'); }
  hello() { return this.request('hello'); }
  command(value) { return this.request('command ' + String(value).replace(/[\r\n]/g, ' ').slice(0, 256)); }
}
const horizonControl = new HorizonControl();

/* Read-only first migration adapter. Legacy Mineflayer tasks remain untouched until
 * each action has a tested Starling implementation. Starling controls one live game session.
 */
class StarlingBotAdapter {
  constructor(control) { this.control = control; }
  status() { return this.control.status(); }
  state() { return this.control.state(); }
  inventory() { return this.control.inventory(); }
  connect(address, username) {
    address = String(address || '').trim();
    username = String(username || '').trim();
    if (!/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i.test(address)) {
      throw new Error('عنوان السيرفر غير صالح؛ اكتب domain أو IP مع المنفذ اختياريًا');
    }
    const portMatch = address.match(/:(\d{1,5})$/);
    if (portMatch && (Number(portMatch[1]) < 1 || Number(portMatch[1]) > 65535)) throw new Error('منفذ السيرفر يجب أن يكون بين 1 و65535');
    if (username && !/^[a-z0-9_]{1,16}$/i.test(username)) throw new Error('اسم اللاعب غير صالح');
    return this.control.request('connect ' + address + (username ? ' ' + username : ''));
  }
  disconnect() { return this.control.request('disconnect'); }
  respawn() { return this.control.request('respawn'); }
  async snapshot() {
    const results = await Promise.allSettled([this.status(), this.state(), this.inventory()]);
    return {
      status: results[0].status === 'fulfilled' ? results[0].value : { error: results[0].reason.message },
      state: results[1].status === 'fulfilled' ? results[1].value : { error: results[1].reason.message },
      inventory: results[2].status === 'fulfilled' ? results[2].value : { error: results[2].reason.message }
    };
  }
  action(name, args) {
    args = args || {};
    const num = (v, label) => {
      const n = Number(v);
      if (!Number.isFinite(n)) throw new Error('قيمة غير صحيحة: ' + label);
      return n;
    };
    const integer = (v, label) => {
      const n = num(v, label);
      if (!Number.isInteger(n)) throw new Error('يجب أن تكون قيمة صحيحة: ' + label);
      return n;
    };
    switch (name) {
      case 'move': {
        const dir = String(args.direction || '');
        if (!['forward', 'back', 'left', 'right'].includes(dir)) throw new Error('اتجاه الحركة غير صالح');
        const seconds = num(args.seconds, 'seconds');
        if (seconds <= 0 || seconds > 10) throw new Error('مدة الحركة يجب أن تكون بين 0 و10 ثوانٍ');
        return this.control.request('move ' + dir + ' ' + seconds);
      }
      case 'goto': {
        const x = num(args.x, 'x'), y = num(args.y, 'y'), z = num(args.z, 'z');
        return this.control.request('goto ' + x + ' ' + y + ' ' + z + ' --timeout 30');
      }
      case 'look': {
        const yaw = num(args.yaw, 'yaw'), pitch = num(args.pitch, 'pitch');
        if (pitch < -90 || pitch > 90) throw new Error('زاوية النظر pitch يجب أن تكون بين -90 و90');
        return this.control.request('look ' + yaw + ' ' + pitch);
      }
      case 'break': {
        const x = integer(args.x, 'x'), y = integer(args.y, 'y'), z = integer(args.z, 'z');
        return this.control.request('break ' + x + ' ' + y + ' ' + z + ' --timeout 30');
      }
      case 'place': {
        const x = integer(args.x, 'x'), y = integer(args.y, 'y'), z = integer(args.z, 'z');
        const item = args.item ? ' --item ' + String(args.item).replace(/[^a-z0-9_]/gi, '') : '';
        return this.control.request('place ' + x + ' ' + y + ' ' + z + item);
      }
      case 'attack': {
        const id = args.id === undefined || args.id === null || args.id === '' ? '' : ' ' + integer(args.id, 'id');
        return this.control.request('attack' + id);
      }
      case 'chat': {
        const message = String(args.message || '').trim();
        if (!message || message.length > 200 || /[\r\n]/.test(message)) throw new Error('رسالة الشات غير صالحة');
        return this.control.request('chat ' + message);
      }
      case 'select': {
        const slot = String(args.slot || '');
        if (!/^(?:[1-9]|[a-z0-9_]+)$/i.test(slot)) throw new Error('حدد خانة 1-9 أو اسم غرض صالح');
        return this.control.request('select ' + slot);
      }
      case 'use-item': {
        const hold = args.hold === undefined ? '' : ' --hold ' + num(args.hold, 'hold');
        if (args.hold !== undefined && (Number(args.hold) <= 0 || Number(args.hold) > 10)) throw new Error('مدة استخدام الغرض يجب أن تكون بين 0 و10 ثوانٍ');
        return this.control.request('use-item' + hold);
      }
      case 'drop': {
        return this.control.request('drop' + (args.all ? ' all' : ''));
      }
      case 'interact': {
        const x = integer(args.x, 'x'), y = integer(args.y, 'y'), z = integer(args.z, 'z');
        const face = args.face ? String(args.face) : '';
        if (face && !['down', 'up', 'north', 'south', 'west', 'east'].includes(face)) throw new Error('اتجاه التفاعل غير صالح');
        return this.control.request('interact ' + x + ' ' + y + ' ' + z + (face ? ' ' + face : '') + (args.sneak ? ' --sneak' : ''));
      }
      case 'collect': {
        const radius = args.radius === undefined ? 8 : num(args.radius, 'radius');
        if (radius <= 0 || radius > 32) throw new Error('نطاق الجمع يجب أن يكون بين 0 و32');
        return this.control.request('collect ' + radius);
      }
      case 'entities': {
        const radius = args.radius === undefined ? 32 : num(args.radius, 'radius');
        if (radius <= 0 || radius > 128) throw new Error('نطاق الكيانات يجب أن يكون بين 0 و128');
        const type = args.type ? String(args.type).replace(/[^a-z0-9_:.]/gi, '') : '';
        return this.control.request('entities ' + radius + (type ? ' ' + type : ''));
      }
      case 'block': {
        const x = integer(args.x, 'x'), y = integer(args.y, 'y'), z = integer(args.z, 'z');
        return this.control.request('block ' + x + ' ' + y + ' ' + z);
      }
      case 'command': {
        const command = String(args.command || '').trim();
        if (!command || command.length > 200 || /[\r\n]/.test(command)) throw new Error('أمر السيرفر غير صالح');
        return this.control.request('command ' + command);
      }
      case 'stop': return this.control.request('stop');
      default: throw new Error('إجراء Starling غير مدعوم في هذه المرحلة');
    }
  }
}
const starlingAdapter = new StarlingBotAdapter(horizonControl);

// ---------------------------- تحميل الواجهة ----------------------------
function loadHtml() {
  const src = fs.readFileSync(__filename, 'utf8');
  const startMark = '/*HTML' + '_START';
  const endMark = 'HTML' + '_END*' + '/';
  const a = src.indexOf(startMark);
  if (a === -1) throw new Error('لم يتم العثور على بداية كود الواجهة');
  const b = src.indexOf(endMark, a);
  if (b === -1) throw new Error('لم يتم العثور على نهاية كود الواجهة');
  return src.slice(a + startMark.length, b).trim();
}
let HTML;
try { HTML = loadHtml(); } catch (e) { console.error('خطأ في تحميل الواجهة:', e.message); process.exit(1); }

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 20e6 }); // يسمح برفع مخططات كبيرة

// ---------------------------- المصادقة (كلمة سر) ----------------------------
// كلمة السر: متغير DASH_PASS أو الملف ~/.minebot_pass (تُولَّد عشوائياً أول مرة وتُطبع في الشاشة)
const crypto = require('crypto');
const PASS_FILE = path.join(os.homedir(), '.minebot_pass');
function loadPassword() {
  if (process.env.DASH_PASS) return String(process.env.DASH_PASS);
  try { const p = fs.readFileSync(PASS_FILE, 'utf8').trim(); if (p) return p; } catch (e) { /* لا يوجد ملف */ }
  const p = crypto.randomBytes(5).toString('hex');
  try { fs.writeFileSync(PASS_FILE, p, { mode: 0o600 }); } catch (e) { /* تجاهل */ }
  return p;
}
const DASH_PASS = loadPassword();
const sessions = new Set();
const loginFails = new Map();
function parseCookies(h) {
  const o = {};
  String(h || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) o[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  });
  return o;
}
const sha = (x) => crypto.createHash('sha256').update(String(x)).digest();
const passOk = (p) => crypto.timingSafeEqual(sha(p), sha(DASH_PASS));
function loginPage(err) {
  return '<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>تسجيل الدخول</title>' +
    '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0f14;color:#e9eef4;font-family:system-ui,Tahoma,sans-serif}' +
    'form{background:#151c25;border:1px solid #263241;border-radius:18px;padding:24px;width:min(340px,92vw);display:grid;gap:12px;text-align:center}' +
    'h1{margin:0;font-size:18px}input{padding:12px;border-radius:10px;border:1px solid #263241;background:#1c2530;color:#e9eef4;font-size:15px;text-align:center}' +
    'button{padding:12px;border:0;border-radius:10px;background:linear-gradient(135deg,#5aa2ff,#7c5cff);color:#fff;font-size:15px;font-weight:700;cursor:pointer}' +
    '.e{color:#ff5a5f;font-size:13px}</style></head><body>' +
    '<form method="POST" action="/login"><h1>🧭 Horizon Control</h1>' +
    (err ? '<div class="e">' + err + '</div>' : '') +
    '<input type="password" name="password" placeholder="كلمة السر" autofocus><button type="submit">دخول</button></form></body></html>';
}
function isAuthed(req) {
  const ck = parseCookies(req.headers.cookie);
  return !!ck.mb_sid && sessions.has(ck.mb_sid);
}
app.use(express.urlencoded({ extended: false }));
app.post('/login', (req, res) => {
  const ip = req.socket.remoteAddress || '?';
  const f = loginFails.get(ip) || { n: 0, t: 0 };
  if (f.n >= 5 && Date.now() - f.t < 600000) { res.status(429).send(loginPage('محاولات كثيرة، حاول بعد 10 دقائق')); return; }
  const pw = String((req.body && req.body.password) || '');
  if (passOk(pw)) {
    loginFails.delete(ip);
    const sid = crypto.randomBytes(24).toString('hex');
    sessions.add(sid);
    res.set('Set-Cookie', 'mb_sid=' + sid + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000');
    res.redirect('/');
    return;
  }
  f.n = (Date.now() - f.t > 600000 ? 0 : f.n) + 1;
  f.t = Date.now();
  loginFails.set(ip, f);
  res.status(401).send(loginPage('كلمة السر غير صحيحة'));
});
app.get('/logout', (req, res) => {
  const ck = parseCookies(req.headers.cookie);
  sessions.delete(ck.mb_sid);
  res.set('Set-Cookie', 'mb_sid=; HttpOnly; Path=/; Max-Age=0');
  res.redirect('/');
});
app.get('/', (req, res) => {
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send(isAuthed(req) ? HTML : loginPage(''));
});
io.use((socket, next) => {
  const ck = parseCookies(socket.request.headers.cookie);
  if (ck.mb_sid && sessions.has(ck.mb_sid)) return next();
  next(new Error('unauthorized'));
});

// ---------------------------- أدوات ----------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (t) => String(t == null ? '' : t).replace(/§[0-9a-fk-or]/gi, '');
const r1 = (n) => Math.round(n * 10) / 10;

function reasonText(r) {
  try {
    let o = r;
    if (typeof r === 'string') { try { o = JSON.parse(r); } catch (_) { return r; } }
    const out = [];
    (function walk(n) {
      if (n === null || n === undefined) return;
      if (typeof n === 'string') { out.push(n); return; }
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (typeof n === 'object') {
        if (n.text !== undefined) walk(n.text);
        if (n.translate !== undefined) walk(n.translate);
        if (n.value !== undefined) walk(n.value);
        if (n.extra !== undefined) walk(n.extra);
        if (n.with !== undefined) walk(n.with);
      }
    })(o);
    return out.join('') || JSON.stringify(r);
  } catch (e) { return String(r); }
}

// ---------------------------- الأسطول ----------------------------
const fleet = new Map();

// حماية المشرف: إذا البوت ما عنده مهمة، يضل جنب المشرف ويرجع له لو بعد عنه
// إرسال للشات مع تسجيل الأخطاء في السجل
function chatOut(c, text) {
  logC(c, 'me', text);
  // طابور: رسالة كل 1.1 ثانية عشان ما ينطرد البوت من السبام
  c.chatQ = (c.chatQ || Promise.resolve()).then(() => new Promise((r) => {
    const b = c.bot;
    try {
      if (b && typeof b.chat === 'function') b.chat(text);
      else logC(c, 'err', 'الشات غير جاهز بعد');
    } catch (e) { logC(c, 'err', 'تعذر إرسال الشات: ' + e.message); }
    setTimeout(r, 1100);
  }));
}

function guardTick(c) {
  const b = c.bot;
  if (!b || c.status !== 'connected' || !b.entity) return;
  if (c.settings && c.settings.guardOwner === false) return;
  if (c.mode !== 'idle' && c.mode !== 'follow') return;
  const ow = getOwnerEntity(c);
  try {
    if (!ow || !ow.position) {
      // المشرف بعيد عن الرؤية: نمشي لآخر مكان شفناه فيه
      if (c.guardLast && b.pathfinder.goal == null) b.pathfinder.setGoal(new goals.GoalNear(c.guardLast.x, c.guardLast.y, c.guardLast.z, 4), true);
      return;
    }
    c.guardLast = ow.position.clone();
    const d = ow.position.distanceTo(b.entity.position);
    const cur = b.pathfinder.goal;
    const following = !!(cur && cur.entity && cur.entity.id === ow.id);
    if (c.mode === 'follow') c.progressAt = Date.now(); // ما يطلع من المهمة بسبب الوقت
    if (d > 12 || (d > 5 && c.mode === 'idle')) {
      if (!following) b.pathfinder.setGoal(new goals.GoalFollow(ow, 3), true);
    } else if (c.mode === 'idle' && following && d <= 3) {
      b.pathfinder.setGoal(null); // قريب منه، نوقف عشان الراس ما يلف
    }
  } catch (_) { /* تجاهل */ }
}
setInterval(() => { for (const c of fleet.values()) { try { guardTick(c); } catch (_) { /* تجاهل */ } } }, 1500);
let idSeq = 0;

function createCtl(x) {
  x = x || {};
  const id = x.id || ('b' + (++idSeq));
  if (x.id) { const n = parseInt(String(x.id).slice(1), 10); if (n > idSeq) idSeq = n; }
  const k = fleet.size + 1;
  const c = {
    id: id,
    label: x.label || ('Bot_' + k),
    cfg: Object.assign({ host: 'localhost', port: 25565, username: 'MineBot' + k, version: '', owner: '' }, x.cfg || {}),
    settings: Object.assign({}, DEFAULTS, x.settings || {}),
    chest: x.chest || null,
    chests: x.chests || [],
    home: x.home || null,
    schedule: x.schedule || [],
    bot: null, status: 'disconnected', mode: 'idle', task: '',
    manualStop: true, reconnectTimer: null, attempts: 0, eating: false,
    token: 0, logs: [], path: [], shelter: null, fighting: false, fleeing: false,
    lastHit: 0, backUntil: 0, lastHurt: 0, bridging: false, mlgBusy: false,
    radarSeen: {}, ctlTimers: {}, ctlActive: {}, manualUntil: 0, mapCache: null,
    lastSort: 0, noFoodWarned: false, swordEquipped: false, lastEmergency: 0,
    gather: null, fightPrev: null, viewerPort: 0, viewerBot: null,
    escaping: false, unsticking: false, trappedTicks: 0, fwPos: null, fwStuck: 0, fwAttempt: 0, toolKind: '', protect: null,
    lite: null, dodgeIv: null, dodgeSide: false, trapEscaping: false, swordBusy: false, lastSwordCheck: 0, lavaFlee: false, lastSafe: null
  };
  if (x.gather) c.gather = Object.assign({ got: 0, found: 0, remaining: 0, skipped: 0, round: 0, nearest: [] }, x.gather, { status: 'stopped' });
  fleet.set(id, c);
  return c;
}

function saveData() {
  try {
    const d = {
      bots: Array.from(fleet.values()).map((c) => ({
        id: c.id, label: c.label, cfg: c.cfg, settings: c.settings, chest: c.chest, chests: c.chests, home: c.home, schedule: c.schedule,
        gather: c.gather ? { name: c.gather.name, qty: c.gather.qty, got: c.gather.got, chunks: c.gather.chunks, explore: c.gather.explore } : null
      }))
    };
    fs.writeFileSync(DATA_FILE, JSON.stringify(d));
  } catch (e) { console.error('تعذر حفظ الإعدادات:', e.message); }
}

function loadData() {
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    (d.bots || []).forEach((x) => createCtl(x));
  } catch (e) { /* لا يوجد ملف بعد */ }
}

function logC(c, type, text) {
  const e = { id: c.id, t: Date.now(), type: type, text: clean(text).slice(0, 400) };
  c.logs.push(e);
  if (c.logs.length > 200) c.logs.shift();
  io.emit('log', e);
  if (type === 'err') console.log('[' + c.label + '] ' + e.text);
}

function isFleetName(n) {
  for (const c of fleet.values()) if (c.cfg.username === n) return true;
  return false;
}

function setStatus(c, s) { c.status = s; }

// ---------------------------- دورة حياة البوت ----------------------------
function scheduleReconnect(c) {
  if (c.reconnectTimer || c.manualStop || !c.settings.autoReconnect) return;
  c.attempts++;
  const delay = Math.min(5000 * c.attempts, 30000);
  setStatus(c, 'reconnecting');
  logC(c, 'sys', 'إعادة اتصال تلقائي بعد ' + Math.round(delay / 1000) + ' ثانية (محاولة ' + c.attempts + ')');
  c.reconnectTimer = setTimeout(() => { c.reconnectTimer = null; queueStart(c); }, delay);
}

// إغلاق منفذ الكاميرا الحية حتى لا يتسرب
function closeViewer(c, bot) {
  try { if (bot && bot.viewer && typeof bot.viewer.close === 'function') bot.viewer.close(); } catch (_) { /* تجاهل */ }
  if (c.viewerBot === bot) c.viewerBot = null;
}

function discardBot(c) {
  if (!c.bot) return;
  const old = c.bot;
  c.bot = null;
  closeViewer(c, old);
  try { old.quit(); } catch (_) { /* تجاهل */ }
}

function stopBot(c) {
  c.manualStop = true;
  c.attempts = 0;
  if (c.reconnectTimer) { clearTimeout(c.reconnectTimer); c.reconnectTimer = null; }
  c.token++;
  discardBot(c);
  c.mode = 'idle'; c.task = ''; c.eating = false; c.shelter = null; c.fighting = false; c.fleeing = false;
  setStatus(c, 'disconnected');
  logC(c, 'sys', 'تم فصل البوت يدوياً');
}

function startBot(c) {
  if (c.reconnectTimer) { clearTimeout(c.reconnectTimer); c.reconnectTimer = null; }
  c.token++;
  discardBot(c);
  c.manualStop = false;
  c.mode = 'idle'; c.task = ''; c.eating = false; c.shelter = null; c.fighting = false; c.fleeing = false;
  c.noFoodWarned = false;
  setStatus(c, c.attempts > 0 ? 'reconnecting' : 'connecting');
  logC(c, 'sys', 'جاري الاتصال بـ ' + c.cfg.host + ':' + c.cfg.port + ' باسم ' + c.cfg.username + ' ...');

  let b;
  try {
    const opts = { host: c.cfg.host, port: c.cfg.port, username: c.cfg.username, auth: AUTH, viewDistance: 'far' };
    if (c.cfg.version) opts.version = c.cfg.version;
    b = mineflayer.createBot(opts);
  } catch (e) {
    logC(c, 'err', 'فشل إنشاء البوت: ' + e.message);
    setStatus(c, 'disconnected');
    scheduleReconnect(c);
    return;
  }
  c.bot = b;

  try {
    b.loadPlugin(pathfinder);
    b.loadPlugin(armorManager);
    if (collectPlugin) b.loadPlugin(collectPlugin);
  } catch (e) { logC(c, 'err', 'خطأ في تحميل الإضافات: ' + e.message); }

  b.on('login', () => { if (c.bot === b) logC(c, 'sys', 'تم تسجيل الدخول إلى السيرفر'); });

  b.on('spawn', () => {
    if (c.bot !== b) return;
    c.attempts = 0;
    try {
      const mv = new Movements(b);
      mv.allowSprinting = true;
      mv.allowParkour = true;
      mv.canDig = true;
      if (typeof mv.digCost === 'number') mv.digCost = 8; // الحفر آخر خيار
      mv.maxDropDown = 3;
      mv.canOpenDoors = true;
      mv.allow1by1towers = true;
      // لا يحاول pathfinder كسر البيدروك وما شابهه أبداً
      try {
        ['bedrock', 'barrier', 'end_portal_frame', 'command_block', 'reinforced_deepslate'].forEach((n) => {
          const bb = b.registry.blocksByName[n];
          if (bb && mv.blocksCantBreak) mv.blocksCantBreak.add(bb.id);
        });
      } catch (_) { /* تجاهل */ }
      b.pathfinder.thinkTimeout = 6000;
      b.pathfinder.setMovements(mv);
    } catch (e) { logC(c, 'err', 'تعذر ضبط الحركة: ' + e.message); }
    c.mode = 'idle'; c.task = ''; c.shelter = null; c.fighting = false; c.fleeing = false;
    setStatus(c, 'connected');
    logC(c, 'sys', 'البوت متصل وجاهز');
    if (!c.cfg.owner) logC(c, 'err', 'تنبيه: لم يتم تحديد اسم المشرف، أوامر الشات وتنبيهات الرادار معطلة');
  });

  b.on('messagestr', (msg) => { if (c.bot === b && msg) logC(c, 'chat', msg); });

  b.on('chat', (username, message) => {
    if (c.bot !== b || username === b.username) return;
    if (!isOwnerName(c, username)) return;
    if (typeof message !== 'string' || message.charAt(0) !== '!') return;
    const parts = message.slice(1).trim().split(/\s+/);
    if (parts[0]) runCmd(c, parts[0].toLowerCase(), parts.slice(1), 'chat');
  });

  b.on('playerJoined', (p) => {
    if (c.bot !== b || !p || !p.username || p.username === b.username) return;
    if (isFleetName(p.username)) return;
    const first = Array.from(fleet.values()).find((x) => x.status === 'connected' && x.bot);
    if (first !== c) return;
    c.welcomed = c.welcomed || {};
    if (c.welcomed[p.username]) return;
    c.welcomed[p.username] = Date.now();
    setTimeout(() => { if (c.bot === b) { chatOut(c, 'مرحباً ' + p.username + ' 👋 أهلاً فيك في السيرفر'); } }, 2000);
  });

  b.on('death', () => { if (c.bot === b) { c.mode = 'idle'; c.task = ''; c.shelter = null; c.token++; logC(c, 'err', 'مات البوت'); } });
  b.on('health', () => { if (c.bot === b) autoEat(c); });
  b.on('forcedMove', () => { if (c.bot === b) c.teleportedAt = Date.now(); });
  b.on('diggingCompleted', () => { if (c.bot === b) c.progressAt = Date.now(); });
  b.on('move', () => { if (c.bot === b && c.task) c.progressAt = Date.now(); });
  b.on('entityHurt', (entity) => { if (c.bot === b && entity === b.entity) c.lastHurt = Date.now(); });
  b.on('physicsTick', () => { if (c.bot === b) mlgCheck(c); });

  b.on('kicked', (reason) => { logC(c, 'err', 'تم طرد البوت: ' + reasonText(reason)); });
  b.on('error', (e) => { errorReport(c, 'اتصال', e); });

  b.on('error', (err) => {
    logC(c, 'err', 'خطأ: ' + (err && err.message ? err.message : err));
    setTimeout(() => {
      if (c.bot === b && c.status !== 'connected') {
        discardBot(c);
        setStatus(c, 'disconnected');
        scheduleReconnect(c);
      }
    }, 3000);
  });

  b.on('end', (reason) => {
    if (c.bot !== b) return;
    closeViewer(c, b);
    c.bot = null;
    c.token++;
    c.mode = 'idle'; c.task = ''; c.eating = false; c.shelter = null; c.fighting = false; c.fleeing = false;
    setStatus(c, 'disconnected');
    logC(c, 'sys', 'انقطع الاتصال' + (reason ? ': ' + reason : ''));
    scheduleReconnect(c);
  });
}

// ---------------------------- مهام عامة ----------------------------
function clearControls(b) {
  try { b.clearControlStates(); } catch (_) { /* تجاهل */ }
}

function stopAll(c) {
  c.token++;
  const b = c.bot;
  if (b) {
    try { b.pathfinder.setGoal(null); } catch (_) { /* تجاهل */ }
    clearControls(b);
    try { b.stopDigging(); } catch (_) { /* تجاهل */ }
  }
  c.mode = 'idle'; c.task = ''; c.bridging = false; c.fighting = false; c.fleeing = false;
}

function startTask(c, mode, label) {
  if (c.task && c.mode !== 'idle' && c.mode !== 'follow') logC(c, 'err', 'أوقفت "' + c.task + '" بسبب: ' + (label || mode));
  stopAll(c);
  c.mode = mode;
  c.task = label;
  return c.token;
}

function endTask(c, my) {
  if (c.token === my) {
    c.fightPrev = null;
    c.mode = 'idle'; c.task = '';
    if (c.bot) clearControls(c.bot);
  }
}

async function calm(c, my) {
  while (c.token === my && c.bot && (c.fighting || c.shelter || c.fleeing)) await sleep(300);
  return c.token === my && !!c.bot;
}

// الانتقال بالـ pathfinder مع كشف التعليق (عدم التحرك لمدة طويلة بدون حفر) وإنهاء المحاولة
function goTo(c, my, goal, timeout, opts) {
  return new Promise((resolve) => {
    const b = c.bot;
    if (!b || !b.entity) { resolve(false); return; }
    let done = false;
    let tm = null;
    let iv = null;
    let lastPos = b.entity.position.clone();
    let lastMove = Date.now();
    const stuckMs = (opts && opts.stuckMs) || 5000;
    const fin = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(tm);
      clearInterval(iv);
      b.removeListener('goal_reached', onReached);
      b.removeListener('path_update', onPath);
      resolve(ok);
    };
    const onReached = () => fin(true);
    const onPath = (r) => { if (r && (r.status === 'noPath' || r.status === 'timeout')) fin(false); };
    b.on('goal_reached', onReached);
    b.on('path_update', onPath);
    tm = setTimeout(() => fin(false), timeout || 30000);
    iv = setInterval(() => {
      if (c.token !== my || c.bot !== b || !b.entity) { fin(false); return; }
      const pos = b.entity.position;
      try { if (goal.isEnd && goal.isEnd(pos.floored())) { fin(true); return; } } catch (_) { /* تجاهل */ }
      if (pos.distanceTo(lastPos) > 0.4) { lastPos = pos.clone(); lastMove = Date.now(); }
      else if (Date.now() - lastMove > stuckMs && !b.targetDigBlock && !c.fighting && !c.shelter) { fin(false); }
    }, 250);
    try { b.pathfinder.setGoal(goal, !!(opts && opts.dynamic)); } catch (e) { fin(false); }
  });
}

async function walkStep(c, my, tx, tz) {
  const b = c.bot;
  const t0 = Date.now();
  b.setControlState('forward', true);
  try {
    while (Date.now() - t0 < 1800 && c.token === my && b.entity) {
      const p = b.entity.position;
      if (Math.hypot(p.x - tx, p.z - tz) < 0.3) break;
      await softLook(c, new Vec3(tx, p.y + 1.6, tz));
      await sleep(60);
    }
  } finally {
    try { b.setControlState('forward', false); } catch (_) { /* تجاهل */ }
  }
}

function snapDir(b) {
  const yaw = b.entity.yaw;
  const sx = -Math.sin(yaw);
  const sz = -Math.cos(yaw);
  if (Math.abs(sx) > Math.abs(sz)) return { dx: sx > 0 ? 1 : -1, dz: 0 };
  return { dx: 0, dz: sz > 0 ? 1 : -1 };
}

const isSolid = (bl) => !!bl && bl.boundingBox === 'block';

// ---------------------------- الأكل التلقائي ----------------------------
const BAD_FOODS = [
  'rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish',
  'golden_apple', 'enchanted_golden_apple', 'chorus_fruit', 'suspicious_stew'
];

async function autoEat(c) {
  const b = c.bot;
  if (!b || c.eating || !c.settings.autoEat || c.status !== 'connected') return;
  if (typeof b.food !== 'number' || b.food > 14 || c.fighting) return;
  const foods = (b.registry && b.registry.foodsByName) || {};
  const cand = b.inventory.items().filter((i) => foods[i.name] && BAD_FOODS.indexOf(i.name) === -1);
  if (!cand.length) {
    if (!c.noFoodWarned) { c.noFoodWarned = true; logC(c, 'err', 'الجوع منخفض ولا يوجد طعام في الحقيبة'); }
    return;
  }
  c.noFoodWarned = false;
  cand.sort((x, y) => foods[y.name].foodPoints - foods[x.name].foodPoints);
  c.eating = true;
  try {
    await b.equip(cand[0], 'hand');
    await b.consume();
    logC(c, 'sys', 'أكل تلقائي: ' + cand[0].name);
  } catch (e) { logC(c, 'err', 'تعذر الأكل: ' + e.message); } finally { c.eating = false; }
}

// ---------------------------- الأسلحة والأدوات ----------------------------
const SWORD_BASE = { netherite_sword: 8, diamond_sword: 7, iron_sword: 6, stone_sword: 5, golden_sword: 4, wooden_sword: 4 };

function enchList(it) {
  try {
    if (Array.isArray(it.enchants) && it.enchants.length) {
      return it.enchants.map((e) => ({ name: String(e.name || '').replace('minecraft:', ''), lvl: e.lvl || 0 }));
    }
    const list = it.nbt && it.nbt.value && it.nbt.value.Enchantments && it.nbt.value.Enchantments.value
      && it.nbt.value.Enchantments.value.value;
    if (Array.isArray(list)) {
      return list.map((e) => ({ name: String(e.id.value).replace('minecraft:', ''), lvl: Number(e.lvl.value) || 0 }));
    }
  } catch (_) { /* تجاهل */ }
  return [];
}

function enchLevel(it, name) {
  for (const e of enchList(it)) if (e.name === name) return e.lvl || 0;
  return 0;
}

function swordScore(it) {
  const base = SWORD_BASE[it.name];
  if (!base) return -1;
  const sharp = enchLevel(it, 'sharpness');
  return base + (sharp > 0 ? 0.5 * sharp + 0.5 : 0) + enchLevel(it, 'fire_aspect') * 0.3 +
    enchLevel(it, 'knockback') * 0.1 + enchLevel(it, 'unbreaking') * 0.1 + enchLevel(it, 'mending') * 0.1;
}

async function equipBestSword(c) {
  const b = c.bot;
  let best = null;
  let bs = -1;
  for (const it of b.inventory.items()) {
    const s = swordScore(it);
    if (s > bs) { bs = s; best = it; }
  }
  if (best && (!b.heldItem || b.heldItem.name !== best.name || swordScore(b.heldItem) < bs)) {
    try {
      await b.equip(best, 'hand');
      logC(c, 'sys', 'أمسك أقوى سيف: ' + best.name + (enchList(best).length ? ' (مسحور)' : ''));
    } catch (_) { /* تجاهل */ }
  }
  return !!best;
}

const PICKS = ['netherite_pickaxe', 'diamond_pickaxe', 'iron_pickaxe', 'stone_pickaxe', 'golden_pickaxe', 'wooden_pickaxe'];

function remaining(b, it) {
  try {
    const max = b.registry.items[it.type].maxDurability;
    let used = 0;
    if (it.durabilityUsed !== undefined) used = it.durabilityUsed;
    else if (it.nbt && it.nbt.value && it.nbt.value.Damage) used = it.nbt.value.Damage.value;
    return max ? max - used : 999;
  } catch (e) { return 999; }
}

async function ensurePickaxe(c) {
  const b = c.bot;
  for (const n of PICKS) {
    const list = b.inventory.items().filter((i) => i.name === n);
    for (const it of list) {
      if (remaining(b, it) > 4) {
        if (b.heldItem && b.heldItem.type === it.type && remaining(b, b.heldItem) > 4) return true;
        const wasPick = b.heldItem && PICKS.indexOf(b.heldItem.name) !== -1;
        try { await b.equip(it, 'hand'); } catch (_) { return false; }
        if (wasPick) logC(c, 'sys', 'تبديل البيكاكس تلقائياً: ' + it.name);
        return true;
      }
    }
  }
  return false;
}

function lavaNear(b, pos) {
  const offs = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  for (const o of offs) {
    const bl = b.blockAt(pos.offset(o[0], o[1], o[2]));
    if (bl && bl.name === 'lava') return true;
  }
  return false;
}

async function digIfSolid(c, my, pos) {
  const b = c.bot;
  for (let k = 0; k < 4; k++) {
    const bl = b.blockAt(pos);
    if (!isSolid(bl)) return true;
    if (/^(bedrock|barrier|end_portal_frame|reinforced_deepslate)$/.test(bl.name)) { logC(c, 'err', 'بيدروك أو بلوك غير قابل للكسر، تم تجنبه'); return false; }
    if (lavaNear(b, pos)) { logC(c, 'err', 'لافا بجانب الكتلة، توقف للسلامة'); return false; }
    if (!(await ensurePickaxe(c))) { logC(c, 'err', 'لا يوجد بيكاكس صالح في الحقيبة'); return false; }
    if (!b.canDigBlock(bl)) return false;
    try { await b.dig(bl); } catch (e) { return false; }
    await sleep(60);
    if (c.token !== my) return false;
  }
  return true;
}

const BRIDGE_BLOCKS = ['cobblestone', 'dirt', 'cobbled_deepslate', 'stone', 'netherrack', 'andesite', 'diorite', 'granite', 'oak_planks', 'spruce_planks'];

function pickBlockItem(b) {
  for (const n of BRIDGE_BLOCKS) {
    const it = b.inventory.items().find((i) => i.name === n);
    if (it) return it;
  }
  return null;
}

// حفظ المهمة الحالية قبل القتال/الاحتماء لاستعادتها بعدها (بدون إلغائها)
function rememberTask(c) {
  if (c.mode !== 'fighting' && c.mode !== 'retreat' && c.mode !== 'shelter') c.fightPrev = { mode: c.mode, task: c.task };
}
function restoreTask(c) {
  const p = c.fightPrev;
  c.fightPrev = null;
  if (p) { c.mode = p.mode; c.task = p.task; } else { c.mode = 'idle'; c.task = ''; }
}

// ---------------------------- القتال والمراوغة ----------------------------
function isHostile(c, e) {
  if (!e || e === c.bot.entity || !e.position) return false;
  if (e.type === 'hostile') return true;
  if (e.type === 'mob' && /hostile/i.test(e.kind || '')) return true;
  return false;
}

function threatsNear(c, range) {
  const b = c.bot;
  const me = b.entity.position;
  const out = [];
  const hurtRecently = Date.now() - c.lastHurt < 3000;
  for (const id of Object.keys(b.entities)) {
    const e = b.entities[id];
    if (!e || e === b.entity || !e.position) continue;
    let ok = isHostile(c, e);
    if (!ok && hurtRecently && e.type === 'player' && e.username && e.username !== b.username) {
      const isOwner = isOwnerName(c, e.username);
      ok = !isOwner && !isFleetName(e.username) && e.position.distanceTo(me) <= (holdsRanged(e) ? 16 : 6);
    }
    if (!ok) continue;
    const d = e.position.distanceTo(me);
    if (d <= range) out.push({ e: e, d: d });
  }
  out.sort((x, y) => x.d - y.d);
  return out;
}

function awayYaw(from, to) {
  return Math.atan2(-(to.x - from.x), -(to.z - from.z));
}

function runAway(c, fromPos) {
  const b = c.bot;
  const me = b.entity.position;
  const yaw = awayYaw(fromPos, me);
  b.look(yaw, 0, true);
  b.setControlState('back', false);
  b.setControlState('forward', true);
  b.setControlState('sprint', true);
  b.setControlState('jump', !!b.entity.isCollidedHorizontally);
}

// ---------------------------- الهروب والمراوغة ----------------------------
// المراوغة: يتبادل يمين ويسار أثناء الهروب عشان الأعداء ما يلحقونه بسهولة
function ensureDodge(c) {
  if (c.dodgeIv) return;
  c.dodgeIv = setInterval(() => {
    const b = c.bot;
    const fleeing = c.mode === 'retreat' || c.fleeing;
    if (!b || !fleeing) {
      clearInterval(c.dodgeIv);
      c.dodgeIv = null;
      if (b) { try { b.setControlState('left', false); b.setControlState('right', false); } catch (_) { /* تجاهل */ } }
      return;
    }
    c.dodgeSide = !c.dodgeSide;
    try {
      b.setControlState('left', c.dodgeSide);
      b.setControlState('right', !c.dodgeSide);
    } catch (_) { /* تجاهل */ }
  }, 650);
}

// الاتجاهات المفتوحة حوالين البوت (الرجلين والراس فاضيين)
function openDirs(b) {
  const p = b.entity.position.floored();
  return [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => {
    const f = b.blockAt(p.offset(dx, 0, dz));
    const h = b.blockAt(p.offset(dx, 1, dz));
    return !isSolid(f) && !isSolid(h);
  });
}

// محصور: يكسر الجدار اللي يبعد عن العدو (الرجل والراس)
async function escapeTrap(c, threatPos) {
  const b = c.bot;
  if (!b || !b.entity) return false;
  const p = b.entity.position.floored();
  const cands = [[1, 0], [-1, 0], [0, 1], [0, -1]]
    .map(([dx, dz]) => ({ pos: p.offset(dx, 0, dz), score: Math.hypot(p.x + dx - threatPos.x, p.z + dz - threatPos.z) }))
    .sort((a, b2) => b2.score - a.score);
  for (const cd of cands) {
    const bl = b.blockAt(cd.pos);
    if (!bl || !isSolid(bl) || bl.name === 'bedrock' || lavaNear(b, cd.pos)) continue;
    logC(c, 'err', 'محصور! أكسر الجدار للهروب');
    const my = c.token;
    const ok1 = await digIfSolid(c, my, cd.pos);
    const ok2 = ok1 && await digIfSolid(c, my, cd.pos.offset(0, 1, 0));
    if (ok2) return true;
  }
  return false;
}

// ---------------------------- قتال متقدم: تقييم الخطر والرماة والشخصيات ----------------------------
const RANGED_MOBS = new Set(['skeleton', 'stray', 'pillager', 'blaze', 'ghast', 'witch']);
const THREAT_W = { zombie: 2, husk: 2, drowned: 2, zombie_villager: 2, spider: 2, cave_spider: 2, slime: 2, magma_cube: 2,
  skeleton: 3, stray: 3, creeper: 4, witch: 4, blaze: 4, pillager: 4, vindicator: 4, enderman: 6, ghast: 6,
  iron_golem: 8, ravager: 10, warden: 30, player: 3 };

function mobDanger(list) {
  let sum = 0;
  for (const t of list) sum += THREAT_W[t.e.name] || 2;
  return sum;
}

// قوتي: الدم + السيف + الدروع
function combatPower(c) {
  const b = c.bot;
  const hp = b.health || 0;
  const hand = b.heldItem && /sword/.test(b.heldItem.name || '') ? 3 : 1;
  let armor = 0;
  for (let i = 5; i <= 8; i++) if (b.inventory.slots[i]) armor++;
  return hp / 2 + hand + armor * 0.5;
}

// يتحرك يمين ويسار أثناء الاقتراب من الرامي (ما يمشي بخط مستقيم)
function strafeStep(c) {
  const b = c.bot;
  if (!b) return;
  c.strafeSide = !c.strafeSide;
  try { b.setControlState('left', c.strafeSide); b.setControlState('right', !c.strafeSide); } catch (_) { /* تجاهل */ }
}

function holdsRanged(e) {
  const hi = e.heldItem;
  return !!(hi && /bow|crossbow/.test(hi.name || ''));
}

async function combatTick(c) {
  const b = c.bot;
  if (!b || c.status !== 'connected' || !b.entity || b.health <= 0) return;
  if (c.shelter) { shelterTick(c); return; }
  if (Date.now() < c.manualUntil) return;
  if (!c.settings.autoDefense && !c.settings.creeper) return;

  const near = threatsNear(c, 16);
  const hp = b.health;

  // رادار الكريبر
  if (c.settings.creeper) {
    const cr = near.find((t) => t.e.name === 'creeper' && t.d < 7);
    if (cr) {
      if (!c.fleeing) logC(c, 'err', 'كريبر قريب! الابتعاد فوراً');
      c.fleeing = true;
      try { b.pathfinder.setGoal(null); } catch (_) { /* تجاهل */ }
      runAway(c, cr.e.position);
      return;
    }
  }
  if (c.fleeing) {
    c.fleeing = false;
    clearControls(b);
  }
  if (!c.settings.autoDefense) return;

  const mobs = near.filter((t) => t.e.name !== 'creeper' && t.d <= 8);

  // طوارئ: دم منخفض
  if (hp < 8 && mobs.length && Date.now() - c.lastEmergency > 15000) {
    emergency(c, mobs[0].e);
    return;
  }

  if (!mobs.length) {
    if (c.fighting) {
      c.fighting = false;
      c.swordEquipped = false;
      clearControls(b);
      try { b.pathfinder.setGoal(null); } catch (_) { /* تجاهل */ }
      if (c.mode === 'fighting' || c.mode === 'retreat') restoreTask(c);
    }
    return;
  }

  const n = mobs.length;
  // كل ما زاد عدد الأعداء، يبكّر بالانسحاب
  const retreatAt = n >= 4 ? 16 : n >= 2 ? 13 : 10;
  const danger = mobDanger(mobs);
  const tooStrong = danger > combatPower(c) * 1.5;
  if (tooStrong && Date.now() - (c.lastDangerLog || 0) > 10000) {
    c.lastDangerLog = Date.now();
    logC(c, 'err', 'عدو أقوى من قدرتي (خطر ' + danger + ')، أنسحب');
  }
  if (hp < retreatAt || tooStrong) {
    rememberTask(c);
    c.fighting = true;
    c.mode = 'retreat';
    c.task = 'انسحاب (' + n + ' أعداء، دم ' + Math.round(hp) + ')';
    try { b.pathfinder.setGoal(null); } catch (_) { /* تجاهل */ }
    let cx = 0, cy = 0, cz = 0;
    for (const t of mobs) { cx += t.e.position.x; cy += t.e.position.y; cz += t.e.position.z; }
    const center = new Vec3(cx / n, cy / n, cz / n);
    if (openDirs(b).length === 0) {
      if (!c.trapEscaping) {
        c.trapEscaping = true;
        escapeTrap(c, center).finally(() => { c.trapEscaping = false; });
      }
      return;
    }
    const ow = getOwnerEntity(c);
    if (ow && ow.position.distanceTo(b.entity.position) > 3) {
      try { b.pathfinder.setGoal(new goals.GoalFollow(ow, 2), true); } catch (_) { /* تجاهل */ }
      return;
    }
    ensureDodge(c);
    runAway(c, center);
    return;
  }

  rememberTask(c);
  c.fighting = true;
  if (c.mode !== 'fighting') { c.mode = 'fighting'; c.task = 'قتال ضد ' + n + ' هدف'; clearControls(b); }
  if (!c.swordEquipped) { c.swordEquipped = true; try { b.armorManager.equipAll(); } catch (_) { /* تجاهل */ } }
  if (!c.swordBusy && Date.now() - (c.lastSwordCheck || 0) > 1500) {
    c.lastSwordCheck = Date.now();
    c.swordBusy = true;
    equipBestSword(c).catch(() => { /* تجاهل */ }).finally(() => { c.swordBusy = false; });
  }

  // الرماة: نقترب منهم بسرعة مع مراوغة يمين ويسار
  const shooters = near.filter((t) => RANGED_MOBS.has(t.e.name) && t.d <= 16);
  if (shooters.length && !mobs.some((t) => t.d <= 3.3)) {
    try {
      b.setControlState('sprint', true);
      b.pathfinder.setGoal(new goals.GoalFollow(shooters[0].e, 2), true);
    } catch (_) { /* تجاهل */ }
    strafeStep(c);
    return;
  }

  // اختيار الهدف: اللي في مدى الضرب، والأضعف دماً أولاً، وإلا الأقرب
  const inReach = mobs.filter((t) => t.d <= 3.3);
  if (!inReach.length) {
    try { b.pathfinder.setGoal(new goals.GoalFollow(mobs[0].e, 2), true); } catch (_) { /* تجاهل */ }
    return;
  }
  const t = inReach.reduce((best, cur) => {
    const hb = best.e.health ?? 20, hc = cur.e.health ?? 20;
    if (hc !== hb) return hc < hb ? cur : best;
    return cur.d < best.d ? cur : best;
  });

  try { b.pathfinder.setGoal(null); } catch (_) { /* تجاهل */ }
  await softLook(c, t.e.position.offset(0, t.e.height ? t.e.height * 0.8 : 1, 0));
  const now = Date.now();
  // المراوغة للخلف فقط ضد عدو واحد، مع أكثر من واحد ممكن يتحاصر
  const kite = c.settings.kiting && n === 1;
  if (kite && now < c.backUntil) {
    b.setControlState('back', true);
  } else {
    b.setControlState('back', false);
    const shield = b.inventory.items().find((i) => i.name === 'shield');
    const offShield = b.inventory.slots[45] && b.inventory.slots[45].name === 'shield';
    if (shield && !offShield && Date.now() - (c.shieldTry || 0) > 3000) {
      c.shieldTry = Date.now();
      try { await b.equip(shield, 'off-hand'); } catch (_) { /* تجاهل */ }
    }
    const tgtPlayer = t.e.type === 'player';
    const falling = !b.entity.onGround && b.entity.velocity && b.entity.velocity.y < 0;
    if (tgtPlayer && b.entity.onGround && now - (c.lastJump || 0) > 1200) {
      c.lastJump = now;
      b.setControlState('jump', true);
      setTimeout(() => { try { b.setControlState('jump', false); } catch (_) { /* تجاهل */ } }, 150);
    }
    if (now - c.lastHit >= (tgtPlayer && falling ? 350 : 650)) {
      if (c.blocking) { try { b.deactivateItem(); } catch (_) { /* تجاهل */ } c.blocking = false; }
      try { b.attack(t.e); } catch (_) { /* تجاهل */ }
      c.lastHit = now;
      if (kite) c.backUntil = now + 380;
      if (c.settings.wtap !== false && !kite) {
        // W-tap: نوقف الحركة للأمام لحظة ونرجعها، وهذا يخلي الضربة الجاية أقوى
        try {
          b.setControlState('forward', false);
          setTimeout(() => { if (c.bot === b && c.fighting) b.setControlState('forward', true); }, 100);
        } catch (_) { /* تجاهل */ }
      }
    } else if (shield && !c.blocking) {
      try { b.activateItem(true); c.blocking = true; } catch (_) { /* تجاهل */ }
    }
  }
}

// ---------------------------- الاحتماء بالبلوكات ----------------------------
async function emergency(c, threat) {
  const b = c.bot;
  c.lastEmergency = Date.now();
  c.shelter = { start: Date.now(), building: true };
  rememberTask(c);
  c.mode = 'shelter'; c.task = 'طوارئ: الاحتماء';
  logC(c, 'err', 'الصحة منخفضة جداً (' + Math.round(b.health) + ')! الهرب والاحتماء ببلوكات');
  try { b.pathfinder.setGoal(null); } catch (_) { /* تجاهل */ }
  const t0 = Date.now();
  while (Date.now() - t0 < 1500 && c.bot === b && b.entity) {
    runAway(c, threat.position);
    await sleep(100);
  }
  clearControls(b);
  await buildShelter(c);
  if (c.shelter) c.shelter.building = false;
}

async function buildShelter(c) {
  const b = c.bot;
  if (!b || !b.entity) return;
  const place = async (ref, face) => {
    const it = pickBlockItem(b);
    if (!it) return false;
    try {
      if (!b.heldItem || b.heldItem.name !== it.name) await b.equip(it, 'hand');
      await b.placeBlock(ref, face);
    } catch (_) { /* تجاهل */ }
    await sleep(120);
    return true;
  };
  if (!pickBlockItem(b)) {
    logC(c, 'err', 'لا توجد بلوكات للاحتماء');
    c.shelter = null; c.mode = 'idle'; c.task = '';
    return;
  }
  const base = b.entity.position.floored();
  const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (let lvl = 0; lvl < 2; lvl++) {
    for (const s of sides) {
      const pos = base.offset(s[0], lvl, s[1]);
      if (isSolid(b.blockAt(pos))) continue;
      const ref = b.blockAt(pos.offset(0, -1, 0));
      if (isSolid(ref)) await place(ref, new Vec3(0, 1, 0));
    }
  }
  const eastHead = b.blockAt(base.offset(1, 1, 0));
  if (isSolid(eastHead)) {
    await place(eastHead, new Vec3(0, 1, 0));
    const roofE = b.blockAt(base.offset(1, 2, 0));
    if (isSolid(roofE)) await place(roofE, new Vec3(-1, 0, 0));
  }
  logC(c, 'sys', 'تم إغلاق المكان، انتظار تعافي الصحة');
}

function shelterTick(c) {
  const b = c.bot;
  const s = c.shelter;
  if (!b || !s || s.building) return;
  const waited = Date.now() - s.start;
  const healed = b.health >= 18;
  if ((healed && waited > 5000) || waited > 120000) {
    c.shelter = null;
    restoreTask(c);
    logC(c, 'sys', 'تعافى البوت، فتح الحماية');
    const base = b.entity.position.floored();
    const blk = b.blockAt(base.offset(0, 2, 0));
    (async () => {
      try {
        if (isSolid(blk)) await b.dig(blk);
        const side = b.blockAt(base.offset(1, 1, 0));
        if (isSolid(side)) await b.dig(side);
      } catch (_) { /* تجاهل */ }
    })();
  }
}

// ---------------------------- الهبوط الآمن MLG ----------------------------
function groundGap(b) {
  const p = b.entity.position;
  for (let i = 0; i <= 12; i++) {
    const bl = b.blockAt(p.offset(0, -i, 0));
    if (!bl) return null;
    if (bl.name === 'water') return -1;
    if (isSolid(bl) || bl.name === 'lava') return p.y - (bl.position.y + 1);
  }
  return null;
}

function mlgCheck(c) {
  const b = c.bot;
  if (!c.settings.mlg || c.mlgBusy || !b || !b.entity || b.entity.onGround) return;
  if (b.entity.velocity.y > -0.6) return;
  const bucket = b.inventory.items().find((i) => i.name === 'water_bucket');
  if (!bucket) return;
  const g = groundGap(b);
  if (g === null || g < 0) return;
  if (g <= 5.5) { c.mlgBusy = true; mlgDrop(c, bucket); }
}

async function mlgDrop(c, bucket) {
  const b = c.bot;
  try {
    await b.equip(bucket, 'hand');
    let placed = false;
    for (let t = 0; t < 40 && b.entity && !b.entity.onGround; t++) {
      b.look(b.entity.yaw, -Math.PI / 2, true);
      const g = groundGap(b);
      if (!placed && g !== null && g >= 0 && g <= 3.8) {
        b.activateItem();
        placed = true;
        logC(c, 'sys', 'MLG: تم وضع الماء تحت البوت');
      }
      if (b.entity.isInWater) break;
      await sleep(50);
    }
    if (placed) {
      await sleep(350);
      b.look(b.entity.yaw, -Math.PI / 2, true);
      await sleep(100);
      const empty = b.inventory.items().find((i) => i.name === 'bucket');
      if (empty) await b.equip(empty, 'hand');
      b.activateItem();
    }
  } catch (e) { logC(c, 'err', 'MLG: ' + e.message); } finally { c.mlgBusy = false; }
}

// ---------------------------- بناء الجسور ----------------------------
function holeAhead(c) {
  const b = c.bot;
  const d = snapDir(b);
  const feet = b.entity.position.floored();
  const a = b.blockAt(feet.offset(d.dx, -1, d.dz));
  const a2 = b.blockAt(feet.offset(d.dx, -2, d.dz));
  if (a && (a.name === 'lava')) return true;
  return !isSolid(a) && !isSolid(a2) && !!a;
}

async function bridgeTask(c, len, silent) {
  const b = c.bot;
  const my = silent ? c.token : startTask(c, 'bridge', 'بناء جسر');
  c.bridging = true;
  const d = snapDir(b);
  let placedAny = false;
  let solidRun = 0;
  try {
    for (let i = 0; i < len; i++) {
      if (c.token !== my || !b.entity) break;
      const feet = b.entity.position.floored();
      const body = b.blockAt(feet.offset(d.dx, 0, d.dz));
      if (isSolid(body)) { logC(c, 'sys', 'عائق أمام الجسر'); break; }
      const floorAhead = b.blockAt(feet.offset(d.dx, -1, d.dz));
      if (!isSolid(floorAhead)) {
        solidRun = 0;
        const ref = b.blockAt(feet.offset(0, -1, 0));
        if (!isSolid(ref)) break;
        const it = pickBlockItem(b);
        if (!it) { logC(c, 'err', 'لا توجد بلوكات لبناء الجسر'); break; }
        await b.equip(it, 'hand');
        b.setControlState('sneak', true);
        try { await b.placeBlock(ref, new Vec3(d.dx, 0, d.dz)); placedAny = true; } catch (e) { logC(c, 'err', 'تعذر وضع البلوك: ' + e.message); break; }
      } else {
        solidRun++;
        if (placedAny && solidRun >= 3) break;
      }
      b.setControlState('sneak', true);
      await walkStep(c, c.token, feet.x + d.dx + 0.5, feet.z + d.dz + 0.5);
    }
  } finally {
    try { b.setControlState('sneak', false); } catch (_) { /* تجاهل */ }
    c.bridging = false;
    if (!silent) endTask(c, my);
  }
  logC(c, 'sys', 'انتهى بناء الجسر');
}

// ---------------------------- الحقيبة ----------------------------
const JUNK = ['dirt', 'gravel', 'cobblestone', 'granite', 'diorite', 'andesite', 'netherrack', 'cobbled_deepslate', 'tuff', 'cobbled_deepslate', 'rotten_flesh', 'spider_eye', 'poisonous_potato'];
const KEEP = { cobblestone: 64, dirt: 64, cobbled_deepslate: 0 };
const DEPOSIT_AR = { 'حجر': 'stone', 'كوبل': 'cobblestone', 'تراب': 'dirt', 'رمل': 'sand', 'ماس': 'diamond', 'حديد': 'raw_iron' };

function isEssential(it) {
  const n = it.name;
  if (/_(pickaxe|sword|axe|shovel|hoe|helmet|chestplate|leggings|boots)$/.test(n)) return true;
  if (n === 'torch' || n === 'water_bucket' || n === 'shield' || n === 'bucket') return true;
  return false;
}

async function tossJunk(c) {
  const b = c.bot;
  let n = 0;
  const names = Array.from(new Set(JUNK));
  for (const name of names) {
    if (c.protect && c.protect.has(name)) continue; // لا نرمي المورد الذي نجمعه
    const items = b.inventory.items().filter((i) => i.name === name);
    if (!items.length) continue;
    const total = items.reduce((s, i) => s + i.count, 0);
    const keep = KEEP[name] || 0;
    const extra = total - keep;
    if (extra > 0) {
      try { await b.toss(items[0].type, null, extra); n += extra; } catch (_) { /* تجاهل */ }
      await sleep(150);
    }
  }
  return n;
}

function allChests(c) {
  const list = (c.chests || []).slice();
  if (c.chest && !list.some((h) => h.x === c.chest.x && h.y === c.chest.y && h.z === c.chest.z)) {
    list.push({ name: 'افتراضي', x: c.chest.x, y: c.chest.y, z: c.chest.z });
  }
  return list;
}

function nearestChest(c) {
  const list = allChests(c);
  if (!list.length || !c.bot || !c.bot.entity) return null;
  const here = c.bot.entity.position;
  list.sort((a, b) => new Vec3(a.x, a.y, a.z).distanceTo(here) - new Vec3(b.x, b.y, b.z).distanceTo(here));
  return list[0];
}

function titleText(t) {
  try {
    if (typeof t === 'string' && t.trim().startsWith('{')) {
      const walk = (o) => (typeof o === 'string' ? o : (o && typeof o === 'object'
        ? (o.text || '') + (Array.isArray(o.extra) ? o.extra.map(walk).join('') : '') : ''));
      return walk(JSON.parse(t)).trim();
    }
  } catch (_) { /* تجاهل */ }
  return String(t || '').trim();
}

function hasDepositable(c) {
  const b = c.bot;
  return b.inventory.items().some((it) => {
    if (isEssential(it)) return false;
    if (c.settings.eatKeep !== false && b.registry.foodsByName && b.registry.foodsByName[it.name]) return false;
    return true;
  });
}

async function chestDump(c, my, opts = {}) {
  const b = c.bot;
  const tgt = nearestChest(c);
  if (!tgt) return false;
  const pos = new Vec3(tgt.x, tgt.y, tgt.z);
  const ok = await goTo(c, my, new goals.GoalNear(pos.x, pos.y, pos.z, 2), 30000);
  if (!ok) { logC(c, 'err', 'تعذر الوصول إلى الصندوق'); return false; }
  const blk = b.blockAt(pos);
  if (!blk || !/chest|barrel/.test(blk.name)) { logC(c, 'err', 'لا يوجد صندوق في الموقع المحدد'); return false; }
  let moved = 0;
  try {
    const ch = await b.openContainer(blk);
    for (const it of b.inventory.items()) {
      if (isEssential(it)) continue;
      if (c.settings.eatKeep !== false && b.registry.foodsByName && b.registry.foodsByName[it.name]) continue;
      let cnt = it.count;
      const forced = (c.settings.depositList || []).indexOf(it.name) !== -1;
      if (!opts.all && !forced && KEEP[it.name]) cnt = Math.max(0, it.count - KEEP[it.name]);
      if (cnt <= 0) continue;
      try { await ch.deposit(it.type, null, cnt); moved += cnt; } catch (_) { break; }
    }
    ch.close();
  } catch (e) { logC(c, 'err', 'تعذر فتح الصندوق: ' + e.message); return false; }
  logC(c, 'sys', 'تم إيداع ' + moved + ' عنصر في الصندوق');
  return true;
}

// بعد التعدين: يفرّغ كل المواد (حتى الحجر والتراب) في أقرب صندوق ويرجع لمكانه
async function depositAfterMining(c, my) {
  const b = c.bot;
  if (!b || !b.entity) return false;
  if (!allChests(c).length) { logC(c, 'err', 'ما فيه صندوق محفوظ لتفريغ المواد بعد التعدين'); return false; }
  if (!hasDepositable(c)) return false;
  const home = b.entity.position.clone();
  const ok = await chestDump(c, my, { all: true });
  if (ok && c.token === my) {
    await goTo(c, my, new goals.GoalNear(home.x, home.y, home.z, 2), 20000);
  }
  return ok;
}

async function manageInventory(c, my, force) {
  const b = c.bot;
  if (!b || !b.inventory) return;
  const free = b.inventory.emptySlotCount();
  if (!force && free > 3) return;
  c.lastSort = Date.now();
  const home = b.entity.position.clone();
  if (nearestChest(c)) {
    const ok = await chestDump(c, my);
    if (ok) {
      if (c.token === my && c.mode !== 'idle') await goTo(c, my, new goals.GoalNear(home.x, home.y, home.z, 2), 20000);
      return;
    }
  }
  const n = await tossJunk(c);
  if (n > 0) logC(c, 'sys', 'تم رمي ' + n + ' من العناصر الزائدة');
}

// ---------------------------- التعدين الآمن ----------------------------
function torchSpacing(b) {
  try { if (b.registry.isNewerOrEqualTo('1.18')) return 24; } catch (_) { /* تجاهل */ }
  return 12;
}

async function placeTorchAt(c, pos) {
  const b = c.bot;
  const t = b.inventory.items().find((i) => i.name === 'torch' || i.name === 'soul_torch');
  if (!t) return false;
  const ref = b.blockAt(pos.offset(0, -1, 0));
  const at = b.blockAt(pos);
  if (!isSolid(ref) || !at || at.name !== 'air') return false;
  try {
    await b.equip(t, 'hand');
    await b.placeBlock(ref, new Vec3(0, 1, 0));
    return true;
  } catch (_) { return false; }
}

// يطابق الأور: إذا اخترت أور معين يعدن بس هذا، وإلا أي أور
function oreMatch(c, bl) {
  if (!bl) return false;
  const flt = (c.settings && c.settings.oreFilter) || [];
  if (flt.length) return flt.includes(bl.name) || flt.includes(bl.name.replace(/^deepslate_/, ''));
  return /_ore$/.test(bl.name) || bl.name === 'ancient_debris';
}

async function mineNearbyOres(c, my) {
  const b = c.bot;
  for (let k = 0; k < 3; k++) {
    if (c.token !== my) return;
    const ore = b.findBlock({
      matching: (bl) => oreMatch(c, bl),
      maxDistance: 4
    });
    if (!ore || lavaNear(b, ore.position)) return;
    await goTo(c, my, new goals.GoalNear(ore.position.x, ore.position.y, ore.position.z, 2), 8000);
    const okDig = await digIfSolid(c, my, ore.position);
    if (!okDig) return;
    logC(c, 'sys', 'تم تعدين: ' + ore.name);
    await sleep(300);
  }
}

async function stripMine(c, targetY, len) {
  const b = c.bot;
  const my = startTask(c, 'mining', 'تعدين Y=' + targetY);
  const d = snapDir(b);
  const spacing = torchSpacing(b);
  let sinceTorch = 0;
  try {
    const p0 = b.entity.position.floored();
    if (Math.abs(p0.y - targetY) > 1) {
      logC(c, 'sys', 'النزول إلى الطبقة Y=' + targetY);
      const ok = await goTo(c, my, new goals.GoalBlock(p0.x + d.dx * 2, targetY, p0.z + d.dz * 2), 180000);
      if (!ok) { logC(c, 'err', 'تعذر الوصول إلى الطبقة المطلوبة'); return; }
    }
    logC(c, 'sys', 'بدء حفر النفق (' + len + ' بلوك)');
    for (let i = 0; i < len; i++) {
      if (!(await calm(c, my))) return;
      const cur = b.entity.position.floored();
      const next = cur.offset(d.dx, 0, d.dz);
      const nf = b.blockAt(next);
      if (nf && (nf.name === 'lava' || nf.name === 'water')) { logC(c, 'err', 'سائل أمام النفق، توقف للسلامة'); break; }
      if (!(await digIfSolid(c, my, next))) break;
      if (!(await digIfSolid(c, my, next.offset(0, 1, 0)))) break;
      const fl = b.blockAt(next.offset(0, -1, 0));
      if (fl && fl.name === 'lava') { logC(c, 'err', 'لافا تحت النفق، توقف للسلامة'); break; }
      if (!isSolid(fl)) {
        const ref = b.blockAt(cur.offset(0, -1, 0));
        const it = pickBlockItem(b);
        if (isSolid(ref) && it) {
          try { await b.equip(it, 'hand'); await b.placeBlock(ref, new Vec3(d.dx, 0, d.dz)); } catch (_) { /* تجاهل */ }
        } else { logC(c, 'err', 'فجوة أمام النفق ولا توجد بلوكات'); break; }
      }
      await walkStep(c, my, next.x + 0.5, next.z + 0.5);
      await mineNearbyOres(c, my);
      const back = b.entity.position.floored();
      if (back.x !== next.x || back.z !== next.z) {
        await goTo(c, my, new goals.GoalBlock(next.x, next.y, next.z), 10000);
      }
      sinceTorch++;
      if (sinceTorch >= spacing) {
        if (await placeTorchAt(c, cur)) sinceTorch = 0;
        else sinceTorch = spacing - 3;
      }
      if (i % 8 === 7) await manageInventory(c, my, false);
    }
    logC(c, 'sys', 'انتهى التعدين');
  } finally {
    if (c.token === my && c.settings.depositMine !== false) await depositAfterMining(c, my).catch((e) => errorReport(c, 'فشل التفريغ: ', e));
    endTask(c, my);
  }
}

// ---------------------------- جمع الخشب ----------------------------
async function woodTask(c, count) {
  const b = c.bot;
  const my = startTask(c, 'wood', 'جمع خشب');
  const isLog = (bl) => !!bl && /(_log|_wood|_stem|_hyphae|bamboo_block)$/.test(bl.name) && !/planks/.test(bl.name);
  let got = 0;
  try {
    if (b.collectBlock) {
      const spots = b.findBlocks({ matching: isLog, maxDistance: 48, count: count });
      if (!spots.length) { logC(c, 'err', 'لا توجد أشجار قريبة'); return; }
      for (const sp of spots) {
        if (!(await calm(c, my))) return;
        const bl = b.blockAt(sp);
        if (!isLog(bl)) continue;
        try { await b.collectBlock.collect(bl); got++; } catch (e) { logC(c, 'err', 'تعذر جمع الجذع: ' + e.message); }
        if (b.inventory.emptySlotCount() <= 2) await manageInventory(c, my, false);
      }
      logC(c, 'sys', 'انتهى جمع الخشب (' + got + ' جذع)');
      return;
    }
    for (let n = 0; n < count; n++) {
      if (!(await calm(c, my))) return;
      const lg = b.findBlock({ matching: isLog, maxDistance: 48 });
      if (!lg) { logC(c, 'err', 'لا توجد أشجار قريبة'); break; }
      await goTo(c, my, new goals.GoalNear(lg.position.x, lg.position.y, lg.position.z, 2), 20000);
      let pos = lg.position.clone();
      for (let k = 0; k < 8; k++) {
        const bl = b.blockAt(pos);
        if (!isLog(bl)) break;
        try { await b.dig(bl); got++; } catch (_) { break; }
        pos = pos.offset(0, 1, 0);
      }
      await sleep(500);
      await goTo(c, my, new goals.GoalNear(lg.position.x, lg.position.y, lg.position.z, 1), 4000);
      if (b.inventory.emptySlotCount() <= 2) await manageInventory(c, my, false);
    }
    logC(c, 'sys', 'انتهى جمع الخشب (' + got + ' قطعة)');
  } finally { endTask(c, my); }
}

// ---------------------------- الأوامر ----------------------------
// ---------------------------- كتالوج البلوكات ----------------------------
const CAT_ORDER = ['خامات', 'أخشاب', 'نباتات', 'تراب ورمل', 'أحجار', 'النذر والإند', 'بناء وزينة', 'أخرى'];
const EXCLUDE = /^(air|cave_air|void_air|bedrock|barrier|light|structure_|command_block|chain_command_block|repeating_command_block|jigsaw|moving_piston|piston_head|water|lava|fire|soul_fire|end_portal|end_portal_frame|end_gateway|nether_portal|test_|debug|reinforced_deepslate|budding_amethyst|spawner|trial_spawner|vault|frosted_ice|bubble_column|tall_seagrass|.*_wall_(sign|banner|head|torch|skull)|.*_wall_hanging_sign|.*potted.*|attached_.*|.*cauldron.*|.*_piston)/;

function catOf(n) {
  if (/_ore$|^ancient_debris$|^raw_.*_block$|^(coal|iron|copper|gold|diamond|emerald|lapis|redstone)_block$|^obsidian$|^crying_obsidian$|amethyst/.test(n)) return 'خامات';
  if (/_(log|wood|planks)$|^(crimson|warped)_(stem|hyphae)$|^stripped_.*(stem|hyphae)$|^bamboo_block$/.test(n)) return 'أخشاب';
  if (/leaves$|sapling$|flower|tulip|grass$|fern|vine|cactus|sugar_cane|^bamboo$|kelp|seagrass|mushroom$|^pumpkin$|^melon$|wheat|carrots|potatoes|beetroots|sweet_berry|cocoa|^moss|azalea|dandelion|poppy|orchid|allium|bluet|daisy|cornflower|lily|rose_bush|peony|lilac|sunflower|dripleaf|spore_blossom|hanging_roots|glow_lichen|nether_wart$|torchflower|pitcher/.test(n)) return 'نباتات';
  if (/^(dirt|grass_block|coarse_dirt|rooted_dirt|podzol|mycelium|mud|clay|sand|red_sand|gravel|snow|snow_block|powder_snow|soul_sand|soul_soil|farmland|dirt_path|packed_mud|suspicious_sand|suspicious_gravel)$/.test(n)) return 'تراب ورمل';
  if (/^(stone|cobblestone|deepslate|cobbled_deepslate|granite|diorite|andesite|tuff|calcite|dripstone_block|sandstone|red_sandstone|mossy_cobblestone|terracotta|smooth_stone)$/.test(n)) return 'أحجار';
  if (/netherrack|nether_brick|glowstone|magma|^soul_|end_stone|purpur|shroomlight|basalt|blackstone|warped|crimson/.test(n)) return 'النذر والإند';
  if (/stairs|slab|_wall$|fence|door|glass|bricks|concrete|wool|carpet|lantern|torch|chest|barrel|furnace|crafting_table|bookshelf|ladder|sign|_bed$|banner|copper|polished|cut_|chiseled|smooth_|terracotta|prismarine|quartz/.test(n)) return 'بناء وزينة';
  return 'أخرى';
}

function buildCatalog(b) {
  const out = [];
  for (const bl of b.registry.blocksArray) {
    if (!bl || EXCLUDE.test(bl.name) || bl.diggable === false) continue;
    out.push({ n: bl.name, d: bl.displayName, c: catOf(bl.name) });
  }
  out.sort((x, y) => {
    const a = CAT_ORDER.indexOf(x.c);
    const z = CAT_ORDER.indexOf(y.c);
    return a !== z ? a - z : x.n < y.n ? -1 : 1;
  });
  return out;
}

// ---------------------------- أدوات التعدين الذكية ----------------------------
const TOOLS = {
  pickaxe: PICKS,
  axe: ['netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'golden_axe', 'wooden_axe'],
  shovel: ['netherite_shovel', 'diamond_shovel', 'iron_shovel', 'stone_shovel', 'golden_shovel', 'wooden_shovel']
};

function toolKindFor(name) {
  if (/(log|wood|planks|stem|hyphae|^bamboo|pumpkin|melon|chest|barrel|crafting|bookshelf|fence|door|sign|ladder|mushroom_block)/.test(name)) return 'axe';
  if (/(dirt|grass_block|sand|gravel|clay|mud|snow|soul_s|podzol|mycelium|farmland|dirt_path|concrete_powder)/.test(name)) return 'shovel';
  if (/(leaves|vine|flower|sapling|grass$|fern|sugar_cane|kelp|seagrass|wart_block|hay_block|moss)/.test(name)) return 'none';
  return 'pickaxe';
}

async function ensureTool(c, kind) {
  const b = c.bot;
  const list = TOOLS[kind] || [];
  for (const n of list) {
    for (const it of b.inventory.items().filter((i) => i.name === n)) {
      if (remaining(b, it) > 4) {
        if (b.heldItem && b.heldItem.type === it.type && remaining(b, b.heldItem) > 4) return true;
        try { await b.equip(it, 'hand'); } catch (_) { return false; }
        return true;
      }
    }
  }
  return false;
}

async function ensureToolFor(c, bl) {
  const b = c.bot;
  const kind = toolKindFor(bl.name);
  if (kind === 'none') return true;
  const h = b.heldItem;
  // كاش قصير: إذا الأداة المجهزة كافية وتحققنا منها قبل ثواني، لا نفحص المخزون مرة ثانية
  if (h && c.toolCache && c.toolCache.kind === kind && c.toolCache.name === h.name && Date.now() - c.toolCache.at < 5000 && pickEnough(b, bl.name) && remaining(b, h) > 4) return true;
  // الأداة المناسبة مجهزة مسبقاً: لا نعيد التجهيز
  // ملاحظة: ما نكتفي بأن الأداة من نفس النوع؛ ensureTool يختار الأفضل دائماً
  if (b.tool && b.tool.equipForBlock) {
    try { await b.tool.equipForBlock(bl, { requireHarvest: false }); c.toolKind = kind; return true; } catch (_) { /* نكمل بالطريقة اليدوية */ }
  }
  const ok = await ensureTool(c, kind);
  if (ok) { c.toolKind = kind; c.toolCache = { kind: kind, name: b.heldItem ? b.heldItem.name : '', at: Date.now() }; }
  if (kind !== 'pickaxe') return true;
  if (!ok) { logC(c, 'err', 'ما عندي معول صالح، ما أكسر ' + bl.name + ' بالإيد'); return false; }
  if (!pickEnough(b, bl.name)) {
    logC(c, 'err', 'معولي ما يكفي لـ ' + bl.name + '، أحتاج معول أقوى');
    return false;
  }
  return true;
}

// أقل مستوى معول يكسر البلوك (PICKS: الأقوى أولاً)
function pickEnough(b, name) {
  const h = b.heldItem;
  const idx = h ? PICKS.indexOf(h.name) : -1;
  if (idx < 0) return false;
  let maxIdx = 5; // خشب يكفي
  if (/debris|obsidian/.test(name)) maxIdx = 1;            // ألماس أو نيذرايت
  else if (/diamond|emerald|redstone|gold_ore/.test(name)) maxIdx = 2; // حديد أو أحسن
  else if (/iron_ore|lapis|copper/.test(name)) maxIdx = 3; // حجر أو أحسن
  return idx <= maxIdx;
}

// كسر بلوك مع مهلة زمنية حتى لا يعلق: يعيد ok | err | timeout | tool | unbreakable
async function safeDig(c, bl, force) {
  const b = c.bot;
  if (UNBREAKABLE.test(bl.name)) return 'unbreakable';
  const okTool = await ensureToolFor(c, bl);
  if (!okTool) return 'tool';
  if (!force && bl.harvestTools && Object.keys(bl.harvestTools).length) {
    const h = b.heldItem;
    if (!h || !bl.harvestTools[h.type]) return 'tool';
  }
  let t = 3000;
  try { t = b.digTime(bl) + 1200; } catch (_) { /* تجاهل */ }
  // نظر ثابت نحو البلوك وفاصل قصير قبل بدء التكسير، عشان السيرفر يستقبل تسلسل طبيعي
  await softLook(c, new Vec3(bl.position.x + 0.5, bl.position.y + 0.5, bl.position.z + 0.5));
  await sleep(150);
  if (!b.entity) return 'err';
  const dig = b.dig(bl, true).then(() => 'ok').catch(() => 'err');
  const to = new Promise((r) => setTimeout(() => r('timeout'), Math.min(t, 25000)));
  const res = await Promise.race([dig, to]);
  if (res === 'timeout') { try { b.stopDigging(); } catch (_) { /* تجاهل */ } }
  return res;
}

function matchNames(b, name) {
  const names = [name];
  if (/_ore$/.test(name) && b.registry.blocksByName['deepslate_' + name]) names.push('deepslate_' + name);
  return names;
}

// مسح الشانكات المحمّلة وإرجاع مواقع البلوك مرتبة من الأقرب للأبعد
function scanBlocks(c, ids, chunks, limit) {
  const b = c.bot;
  const me = b.entity.position;
  let pts = [];
  try {
    pts = b.findBlocks({ matching: ids, maxDistance: Math.min(chunks * 16, 1024), count: limit || 400 });
  } catch (e) { logC(c, 'err', 'فشل المسح: ' + e.message); }
  return pts.map((p) => ({ x: p.x, y: p.y, z: p.z, d: Math.hypot(p.x - me.x, p.y - me.y, p.z - me.z) })).sort((a, z) => a.d - z.d);
}

// ---------------------------- الذكاء المكاني: كشف الحفرة والخروج منها ----------------------------
const DIRS4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const UNBREAKABLE = /^(bedrock|barrier|end_portal_frame|end_portal|command_block|chain_command_block|repeating_command_block|reinforced_deepslate|structure_block|jigsaw)$/;
const BUILD_DROPS = /^(dirt|grass_block|stone|cobblestone|deepslate|netherrack|andesite|diorite|granite|coarse_dirt|podzol|mud|tuff)$/;
const DROPS = { stone: 'cobblestone', deepslate: 'cobbled_deepslate', grass_block: 'dirt' };

function countBuildBlocks(b) {
  let n = 0;
  for (const it of b.inventory.items()) if (BRIDGE_BLOCKS.indexOf(it.name) !== -1) n += it.count;
  return n;
}

// هل البوت محبوس؟ exits = عدد الاتجاهات التي يستطيع المشي (أو الصعود/النزول بلوكاً واحداً) خلالها
function holeInfo(b) {
  const feet = b.entity.position.floored();
  let exits = 0;
  for (const d of DIRS4) {
    const dx = d[0];
    const dz = d[1];
    const f = b.blockAt(feet.offset(dx, 0, dz));
    const h = b.blockAt(feet.offset(dx, 1, dz));
    const g = b.blockAt(feet.offset(dx, -1, dz));
    if (!f || !h) continue;
    if (!isSolid(f) && !isSolid(h)) {
      if (isSolid(g) || (g && g.name === 'water')) exits++;
      else if (isSolid(b.blockAt(feet.offset(dx, -2, dz)))) exits++; // نزول بلوك واحد
    } else if (isSolid(f) && !isSolid(h) && !isSolid(b.blockAt(feet.offset(dx, 2, dz))) && !isSolid(b.blockAt(feet.offset(0, 2, 0)))) {
      exits++; // صعود بلوك واحد بالقفز
    }
  }
  let ceiling = null;
  for (let i = 2; i <= 10; i++) {
    const x = b.blockAt(feet.offset(0, i, 0));
    if (isSolid(x)) { ceiling = { y: feet.y + i, name: x.name }; break; }
  }
  return { exits: exits, ceiling: ceiling, floorSolid: isSolid(b.blockAt(feet.offset(0, -1, 0))), trapped: exits === 0 };
}

// كسر خلية (مع تجاوز نقص الأداة) وإرجاع true إن أصبحت ممرّاً
async function digCell(c, my, pos) {
  const b = c.bot;
  for (let k = 0; k < 4; k++) {
    const bl = b.blockAt(pos);
    if (!bl) return false;
    if (!isSolid(bl)) return true;
    if (UNBREAKABLE.test(bl.name) || lavaNear(b, pos)) return false;
    const r = await safeDig(c, bl, true);
    if (r === 'unbreakable' || c.token !== my) return false;
    await sleep(40);
  }
  return !isSolid(b.blockAt(pos));
}

// أقصر مخرج جانبي: أول خلية مفتوحة (قدم + رأس) مع تجنب البيدروك واللافا
function bestSideExit(b) {
  const feet = b.entity.position.floored();
  let best = null;
  for (const d of DIRS4) {
    const dx = d[0];
    const dz = d[1];
    let ok = true;
    let k = 1;
    let cost = 0;
    for (; k <= 6; k++) {
      const f = b.blockAt(feet.offset(dx * k, 0, dz * k));
      const h = b.blockAt(feet.offset(dx * k, 1, dz * k));
      if (!f || !h) { ok = false; break; }
      if (f.name === 'lava' || h.name === 'lava' || UNBREAKABLE.test(f.name) || UNBREAKABLE.test(h.name)) { ok = false; break; }
      if (!isSolid(f) && !isSolid(h)) break;
      cost++;
    }
    if (!ok || k > 6) continue;
    if (!best || cost < best.cost) best = { dx: dx, dz: dz, cost: cost, k: k };
  }
  return best;
}

async function digThrough(c, my, dir) {
  const b = c.bot;
  const feet = b.entity.position.floored();
  for (let j = 1; j <= dir.k && c.token === my; j++) {
    const f = feet.offset(dir.dx * j, 0, dir.dz * j);
    if (!(await digCell(c, my, f.offset(0, 1, 0)))) return false;
    if (!(await digCell(c, my, f))) return false;
    await walkStep(c, my, f.x + 0.5, f.z + 0.5);
  }
  return true;
}

// تحصيل بلوكات بناء من الجدران المحيطة (للبناء تحت النفس)
async function mineSideForBlocks(c, my, n) {
  const b = c.bot;
  const feet = b.entity.position.floored();
  for (const lvl of [0, 1]) {
    for (const d of DIRS4) {
      if (countBuildBlocks(b) >= n || c.token !== my) return true;
      const pos = feet.offset(d[0], lvl, d[1]);
      const bl = b.blockAt(pos);
      if (!isSolid(bl) || UNBREAKABLE.test(bl.name) || lavaNear(b, pos) || !BUILD_DROPS.test(bl.name)) continue;
      await safeDig(c, bl, true);
    }
  }
  return countBuildBlocks(b) >= n;
}

// Pillar Up: البناء تحت النفس مع القفز، مع فتح السقف عند الحاجة
async function pillarUp(c, my, steps) {
  const b = c.bot;
  let done = 0;
  for (let i = 0; i < steps && c.token === my && b.entity; i++) {
    const it = pickBlockItem(b);
    if (!it) break;
    const feet = b.entity.position.floored();
    const l2 = b.blockAt(feet.offset(0, 2, 0));
    const l3 = b.blockAt(feet.offset(0, 3, 0));
    if ((l2 && l2.name === 'lava') || (l3 && l3.name === 'lava')) { logC(c, 'err', 'لافا فوق البوت، إيقاف البناء للأعلى'); break; }
    if (!(await digCell(c, my, feet.offset(0, 2, 0)))) break;
    const ref = b.blockAt(feet.offset(0, -1, 0));
    if (!isSolid(ref)) { await sleep(200); continue; }
    try { await b.equip(it, 'hand'); } catch (_) { break; }
    b.look(b.entity.yaw, -Math.PI / 2, true);
    b.setControlState('jump', true);
    const t0 = Date.now();
    while (Date.now() - t0 < 800 && b.entity.position.y < feet.y + 1.05) await sleep(30);
    try {
      await b.placeBlock(ref, new Vec3(0, 1, 0));
      done++;
      c.scaffold = c.scaffold || [];
      c.scaffold.push(ref.position.offset(0, 1, 0).clone());
    } catch (_) { /* تجاهل */ }
    b.setControlState('jump', false);
    await sleep(150);
  }
  try { b.setControlState('jump', false); } catch (_) { /* تجاهل */ }
  return done;
}

// الخروج من الحفرة: (1) مخرج جانبي قصير (2) بلوكات + Pillar Up (3) أي مخرج جانبي (4) قفز
async function escapeHole(c, my) {
  const b = c.bot;
  if (!b || !b.entity || c.escaping) return false;
  if (!holeInfo(b).trapped) return true;
  c.escaping = true;
  const prevTask = c.task;
  c.task = 'خروج من الحفرة';
  try {
    logC(c, 'err', 'البوت محبوس، بدء الخروج من الحفرة');
    for (let round = 0; round < 6 && c.token === my; round++) {
      if (holeInfo(b).exits > 0) { logC(c, 'sys', 'تم الخروج من الحفرة'); return true; }
      if (countBuildBlocks(b) < 4) await mineSideForBlocks(c, my, 6);
      const dir = bestSideExit(b);
      if (dir && dir.cost <= 2) { if (await digThrough(c, my, dir)) continue; }
      if (pickBlockItem(b)) { const n = await pillarUp(c, my, 12); if (n > 0) continue; }
      if (dir) { if (await digThrough(c, my, dir)) continue; }
      b.setControlState('jump', true);
      await sleep(500);
      clearControls(b);
    }
    const ok = holeInfo(b).exits > 0;
    if (ok) logC(c, 'sys', 'تم الخروج من الحفرة');
    else {
      const blocks = countBuildBlocks(b);
      logC(c, 'err', 'تعذر الخروج من الحفرة. بلوكات للصعود: ' + blocks + (blocks < 1 ? ' (ما عندي بلوكات، أضف حجر أو تراب للحقيبة)' : ' (ما لقيت جدار أكسره، ارفع البوت أو احفر يدوياً)'));
    }
    return ok;
  } finally {
    c.escaping = false;
    if (c.token === my) c.task = prevTask;
  }
}

function startEscape(c) {
  const was = c.mode;
  const my = startTask(c, 'escape', 'خروج من الحفرة');
  escapeHole(c, my)
    .catch((e) => errorReport(c, 'خطأ في الخروج: ', e))
    .finally(() => {
      endTask(c, my);
      if (was === 'follow' && c.bot) runCmd(c, 'follow', [], 'web');
    });
}

async function freeFromWall(c, my) {
  const b = c.bot;
  if (!b || !b.entity) return;
  const pos = b.entity.position.floored();
  for (const p of [pos.offset(0, 1, 0), pos]) {
    const bl = b.blockAt(p);
    if (isSolid(bl) && !UNBREAKABLE.test(bl.name)) {
      logC(c, 'err', 'البوت داخل كتلة، حفر للخروج');
      await safeDig(c, bl, true);
    }
  }
}

// حفر مسار مباشر باتجاه الهدف (خطوة بخطوة) عند انسداد الطريق
async function digToward(c, my, target, n) {
  const b = c.bot;
  for (let i = 0; i < n && c.token === my; i++) {
    const me = b.entity.position;
    const feet = me.floored();
    const dx0 = target.x - me.x;
    const dz0 = target.z - me.z;
    let dx = 0;
    let dz = 0;
    if (Math.abs(dx0) > Math.abs(dz0)) dx = dx0 > 0 ? 1 : -1; else dz = dz0 > 0 ? 1 : -1;
    if (Math.abs(dx0) < 1 && Math.abs(dz0) < 1) return;
    const f = feet.offset(dx, 0, dz);
    if (!(await digCell(c, my, f.offset(0, 1, 0))) || !(await digCell(c, my, f))) return;
    await walkStep(c, my, f.x + 0.5, f.z + 0.5);
  }
}

// فك التعليق: كل محاولة تجرب أسلوباً مختلفاً
async function unstick(c, my, attempt, target) {
  const b = c.bot;
  if (!b || !b.entity) return;
  logC(c, 'sys', 'تعليق: محاولة فك رقم ' + (attempt + 1));
  try { b.pathfinder.setGoal(null); } catch (_) { /* تجاهل */ }
  clearControls(b);
  await freeFromWall(c, my);
  if (holeInfo(b).trapped && (await escapeHole(c, my))) return;
  if (attempt === 0) {
    if (target) await softLook(c, new Vec3(target.x, b.entity.position.y + 1.6, target.z));
    b.setControlState('forward', true);
    b.setControlState('jump', true);
    await sleep(700);
    clearControls(b);
  } else if (attempt === 1 && target && !c.noDigMove) {
    await digToward(c, my, target, 4);
  } else if (attempt === 2 && target && target.y > b.entity.position.y + 1.5 && pickBlockItem(b)) {
    await pillarUp(c, my, Math.min(6, Math.floor(target.y - b.entity.position.y)));
  } else {
    // رجوع للخلف قليلاً ثم انحراف جانبي لتغيير المسار
    b.setControlState('back', true);
    await sleep(900);
    b.setControlState('back', false);
    b.setControlState(Math.random() < 0.5 ? 'left' : 'right', true);
    b.setControlState('jump', true);
    await sleep(800);
    clearControls(b);
  }
}

// انتقال موثوق: عند الفشل يفكّ التعليق ويعيد المحاولة حتى 3 مرات
async function goToSmart(c, my, goal, timeout, opts) {
  opts = opts || {};
  for (let a = 0; a < 3; a++) {
    const ok = await goTo(c, my, goal, timeout, opts);
    if (ok) return true;
    if (c.token !== my || !c.bot) return false;
    if (c.fighting || c.shelter) { await calm(c, my); continue; }
    await unstick(c, my, a, opts.target);
  }
  return false;
}

// مراقبة كل ثانية: داخل جدار؟ محبوس وخامل؟ المتابعة عالقة؟
// خطر اللافا: خروج فوري إلى آخر مكان آمن
function lavaHazard(c) {
  const b = c.bot;
  if (!b || !b.entity) return false;
  if (b.entity.isInLava) {
    if (!c.lavaFlee) {
      c.lavaFlee = true;
      logC(c, 'err', 'البوت في اللافا! خروج فوري');
      try { if (c.lastSafe) b.pathfinder.setGoal(new goals.GoalNear(c.lastSafe.x, c.lastSafe.y, c.lastSafe.z, 1)); } catch (_) { /* تجاهل */ }
      b.setControlState('jump', true);
      b.setControlState('forward', true);
      setTimeout(() => {
        c.lavaFlee = false;
        if (c.bot === b) { try { b.setControlState('jump', false); b.setControlState('forward', false); } catch (_) { /* تجاهل */ } }
      }, 3500);
    }
    return true;
  }
  if (b.entity.onGround && !lavaNear(b, b.entity.position.floored())) c.lastSafe = b.entity.position.clone();
  return false;
}

function watchSpatial(c) {
  if (lavaHazard(c)) return;
  const b = c.bot;
  if (!b || !b.entity || c.escaping || c.unsticking || c.fighting || c.shelter || c.mode === 'manual' || c.mode === 'bridge') return;
  if (c.mode !== 'idle' && c.mode !== 'follow') return;
  if (Date.now() - (c.teleportedAt || 0) < 4000) return;
  const pos = b.entity.position.floored();
  if (isSolid(b.blockAt(pos)) || isSolid(b.blockAt(pos.offset(0, 1, 0)))) {
    c.unsticking = true;
    freeFromWall(c, c.token).finally(() => { c.unsticking = false; });
    return;
  }
  if (c.mode === 'idle' || c.mode === 'follow') {
    c.trappedTicks = holeInfo(b).trapped ? c.trappedTicks + 1 : 0;
    if (c.trappedTicks >= 4) { c.trappedTicks = 0; startEscape(c); return; }
  } else c.trappedTicks = 0;
  if (c.mode === 'follow') {
    const e = getOwnerEntity(c);
    if (!e) return;
    const p = b.entity.position;
    const far = p.distanceTo(e.position) > 4;
    if (far && c.fwPos && p.distanceTo(c.fwPos) < 0.3 && !b.targetDigBlock) c.fwStuck++; else c.fwStuck = 0;
    c.fwPos = p.clone();
    if (c.fwStuck >= 4) {
      c.fwStuck = 0;
      c.unsticking = true;
      const my = c.token;
      unstick(c, my, c.fwAttempt++ % 4, e.position)
        .then(() => { if (c.token === my && c.mode === 'follow' && c.bot) b.pathfinder.setGoal(new goals.GoalFollow(e, 2), true); })
        .catch(() => { /* تجاهل */ })
        .finally(() => { c.unsticking = false; });
    }
  }
}

// ---------------------------- أمر تعال (موثوق) ----------------------------
async function comeTask(c, my) {
  const b = c.bot;
  const t0 = Date.now();
  let fails = 0;
  c.noDigMove = true; // لا نحفر نحو المشرف: نصعد أو نلتف
  try {
    while (c.token === my && Date.now() - t0 < 120000) {
      const e = getOwnerEntity(c);
      if (!e) { logC(c, 'err', 'لا أرى المشرف (بعيد أو غير متصل)'); break; }
      if (b.entity.position.distanceTo(e.position) <= 2.8) { logC(c, 'sys', 'وصلت إلى المشرف'); break; }
      const ok = await goToSmart(c, my, new goals.GoalFollow(e, 2), 20000, { target: e.position, dynamic: true });
      if (!ok) { fails++; if (fails >= 4) { logC(c, 'err', 'تعذر الوصول إلى المشرف'); break; } }
    }
  } finally { c.noDigMove = false; endTask(c, my); }
}

// ---------------------------- التقاط الأغراض (دفعة واحدة) ----------------------------
async function collectNearbyItems(c, my, radius) {
  const b = c.bot;
  for (let k = 0; k < 8; k++) {
    if (c.token !== my || !b.entity) return;
    const me = b.entity.position;
    let near = null;
    for (const id of Object.keys(b.entities)) {
      const e = b.entities[id];
      if (!e || !e.position || e.name !== 'item') continue;
      const d = e.position.distanceTo(me);
      if (d < radius && (!near || d < near.d)) near = { e: e, d: d };
    }
    if (!near || near.d < 0.9) return;
    const q = near.e.position;
    const ok = await goTo(c, my, new goals.GoalNear(q.x, q.y, q.z, 0), 3500, { stuckMs: 1500 });
    if (!ok) return;
  }
}

// وضع مشعل عند الظلام أثناء التعدين الطويل
async function maybeTorch(c, st) {
  const b = c.bot;
  if (!b.inventory.items().find((i) => i.name === 'torch')) return;
  const feet = b.entity.position.floored();
  const bl = b.blockAt(feet);
  if (!bl) return;
  let dark;
  if (typeof bl.light === 'number' && typeof bl.skyLight === 'number') dark = bl.light <= 3 && bl.skyLight <= 3;
  else dark = feet.y < 45;
  if (!dark) return;
  if (st.lastTorch && st.lastTorch.distanceTo(feet) < 7) return;
  if (await placeTorchAt(c, feet)) st.lastTorch = feet;
}

async function exploreNew(c, my) {
  const b = c.bot;
  const p = b.entity.position;
  const a = Math.random() * Math.PI * 2;
  const chunks = (c.gather && c.gather.chunks) || 40;
  const dist = Math.min(120, chunks * 16);
  const tx = Math.floor(p.x + Math.cos(a) * dist);
  const tz = Math.floor(p.z + Math.sin(a) * dist);
  await goToSmart(c, my, new goals.GoalXZ(tx, tz), 90000, { stuckMs: 12000, target: new Vec3(tx, p.y, tz) });
}

// ---------------------------- جمع الموارد (X-Ray بالتشانكات) ----------------------------
// تحريك الرأس بهدوء: يحدّث النظر كل 350ms بدل كل حركة (كان يهتز)
async function softLook(c, pos) {
  const now = Date.now();
  if (now - (c.lastLook || 0) < 350) return;
  c.lastLook = now;
  try { await c.bot.lookAt(pos, false); } catch (_) { /* تجاهل */ }
}

async function gatherTask(c, name, qty, chunks, explore, startGot) {
  const b = c.bot;
  // الألواح (planks) ما تتولد في العالم، فالبوت كان يستكشف بلا فايدة. نجمع اللوغ ونحوّله ألواح بالكرافت
  let wantPlanks = null;
  if (/_planks$/.test(name)) {
    wantPlanks = name;
    name = name.replace(/_planks$/, '_log');
    qty = Math.ceil(qty / 4);
    if (startGot) startGot = Math.ceil(startGot / 4);
    logC(c, 'sys', 'الألواح ما تنجمع من العالم، أجمع اللوغ ' + name + ' وأحوله ألواح');
  }
  // لو نفس المهمة شغالة الحين، ما نبدأها من جديد (كان يسبب إعادة بدء متكررة تقطع الجمع)
  if (c.gather && c.gather.name === name && c.task === 'جمع ' + name && c.mode === 'mining' && c.gather.got < c.gather.qty && c.token) {
    logC(c, 'err', 'مهمة جمع ' + name + ' شغالة بالفعل، تجاهلت الطلب المكرر');
    return;
  }
  const names = matchNames(b, name);
  const ids = names.map((n) => b.registry.blocksByName[n] && b.registry.blocksByName[n].id).filter((x) => x !== undefined);
  if (!ids.length) { logC(c, 'err', 'بلوك غير معروف: ' + name); return; }
  if (UNBREAKABLE.test(name)) { logC(c, 'err', 'هذا البلوك لا يمكن كسره: ' + name); return; }
  const nameSet = new Set(names);
  logC(c, 'sys', '[تشخيص] بدأت مهمة جمع ' + name + ' (الحالة: ' + c.status + ')');
  const my = startTask(c, 'mining', 'جمع ' + name);
  logC(c, 'sys', '[تشخيص] تم إيقاف المهام السابقة، أبحث عن الأهداف');
  const g = { name: name, qty: qty, got: startGot || 0, found: 0, remaining: 0, skipped: 0, round: 0, chunks: chunks, explore: explore, status: 'scanning', nearest: [], start: Date.now() };
  c.gather = g;
  c.protect = new Set(names.concat(DROPS[name] ? [DROPS[name]] : []));
  const blacklist = new Set();
  const key = (p) => p.x + ',' + p.y + ',' + p.z;
  const st = { lastTorch: null };
  let steps = 0;
  let sinceCollect = 0;
  const isTarget = (bl) => !!bl && nameSet.has(bl.name);
  try {
    logC(c, 'sys', 'بدء جمع ' + (qty - g.got) + ' × ' + name + ' ضمن ' + chunks + ' تشانك (الشانكات المحمّلة فقط)');
    while (g.got < qty && c.token === my) {
      g.status = 'scanning';
      const list = (await queueScan(() => scanBlocks(c, ids, chunks))).filter((p) => !blacklist.has(key(p)));
      g.found = list.length;
      g.nearest = list.slice(0, 6);
      if (!list.length) {
        if (explore && g.round < 3) {
          g.round++;
          g.status = 'exploring';
          logC(c, 'sys', 'لا توجد مواقع، استكشاف منطقة جديدة (جولة ' + g.round + ')');
          await exploreNew(c, my);
          continue;
        }
        break;
      }
      logC(c, 'sys', 'تم اكتشاف ' + list.length + ' بلوك، أقربها على بعد ' + Math.round(list[0].d) + ' بلوك');
      logC(c, 'sys', '[تشخيص] أول هدف: x=' + list[0].x + ' y=' + list[0].y + ' z=' + list[0].z);
      let lastSort = null;
      while (g.got < qty && c.token === my && list.length) {
        if (!(await calm(c, my))) return;
        const me = b.entity.position;
        // ما نعيد الترتيب إلا إذا تحركنا أكثر من 6 بلوكات من آخر ترتيب
        if (!lastSort || Math.hypot(lastSort.x - me.x, lastSort.y - me.y, lastSort.z - me.z) > 6) {
          list.sort((a, z) => (Math.hypot(a.x - me.x, a.y - me.y, a.z - me.z)) - (Math.hypot(z.x - me.x, z.y - me.y, z.z - me.z)));
          lastSort = me.clone();
        }
        const t = list.shift();
        g.remaining = list.length + 1;
        g.nearest = [t].concat(list.slice(0, 5)).map((p) => ({ x: p.x, y: p.y, z: p.z, d: Math.hypot(p.x - me.x, p.y - me.y, p.z - me.z) }));
        const tpos = new Vec3(t.x, t.y, t.z);
        const bl0 = b.blockAt(tpos);
        if (!isTarget(bl0)) continue;
        if (lavaNear(b, tpos)) { blacklist.add(key(t)); g.skipped++; continue; }
        // حفر عميق: نتأكد أن لديه بلوكات للطلوع لاحقاً
        if (t.y < me.y - 3 && countBuildBlocks(b) < 8) await mineSideForBlocks(c, my, 8);
        let ok = false;
        for (let attempt = 0; attempt < 3 && !ok && c.token === my; attempt++) {
          g.status = 'moving';
          const reached = await goToSmart(c, my, new goals.GoalGetToBlock(t.x, t.y, t.z), 45000, { target: tpos });
          if (c.token !== my) return;
          const cur = b.blockAt(tpos);
          if (!isTarget(cur)) { ok = true; break; }
          if (!reached) {
            g.status = 'retry';
            if (holeInfo(b).trapped) await escapeHole(c, my);
            await sleep(600 + attempt * 500);
            continue;
          }
          g.status = 'digging';
          logC(c, 'sys', '[تشخيص] بدأت تكسير ' + cur.name);
          const r = await safeDig(c, cur);
          logC(c, 'sys', '[تشخيص] نتيجة التكسير: ' + r);
          if (r === 'ok') { ok = true; g.got++; sinceCollect++; }
          else if (r === 'tool') { logC(c, 'err', 'تحتاج أداة أفضل لتعدين ' + name); return; }
          else if (r === 'unbreakable') { break; }
          else await sleep(400);
        }
        if (!ok) { blacklist.add(key(t)); g.skipped++; }
        // جمع الأغراض كل 4 بلوكات أو عند انتهاء القائمة
        if (sinceCollect >= 4 || (sinceCollect > 0 && !list.length)) { await collectNearbyItems(c, my, 10); sinceCollect = 0; }
        await maybeTorch(c, st);
        steps++;
        if (steps % 6 === 0) await manageInventory(c, my, false);
      }
    }
  } finally {
    const normal = c.token === my;
    if (g.got >= qty) g.status = 'done';
    else if (!normal) g.status = 'stopped';
    else g.status = 'exhausted';
    g.remaining = 0;
    logC(c, 'sys', 'انتهت المهمة: ' + g.got + ' من ' + qty + ' (' + g.status + ')');
    if (normal && c.bot) {
      try {
        await collectNearbyItems(c, my, 10);
        if (holeInfo(c.bot).trapped) await escapeHole(c, my);
      } catch (_) { /* تجاهل */ }
    }
    if (wantPlanks && normal && c.bot) {
      try { await craftPlanksFromLogs(c, wantPlanks, qty); }
      catch (e) { logC(c, 'err', 'فشل تحويل اللوغ لألواح: ' + e.message); }
    }
    c.protect = null;
    saveData();
    endTask(c, my);
  }
}

// يحوّل اللوغ لألواح بالكرافت العادي (2×2 بدون طاولة). كل لوغ = 4 ألواح
async function craftPlanksFromLogs(c, plankName, logCount) {
  const b = c.bot;
  const item = b.registry.itemsByName[plankName];
  if (!item) return;
  const logName = plankName.replace(/_planks$/, '_log');
  const have = b.inventory.items().filter((it) => it.name === logName).reduce((s, it) => s + it.count, 0);
  const crafts = Math.min(have, Math.max(0, logCount));
  if (crafts < 1) return;
  const recs = b.recipesFor(item.id, null, 1, null) || [];
  const rec = recs[0];
  if (!rec) { logC(c, 'err', 'ما لقيت وصفة تحويل ' + plankName); return; }
  await b.craft(rec, crafts, null);
  logC(c, 'sys', 'حوّلت ' + crafts + ' لوغ إلى ألواح ' + plankName);
}

const ORE_AR = { 'الماس': 'diamond', 'ذهب': 'gold', 'حديد': 'iron', 'فحم': 'coal', 'نحاس': 'copper', 'ريدستون': 'redstone', 'ليبس': 'lapis', 'لازورد': 'lapis', 'زمرد': 'emerald', 'قديم': 'ancient_debris' };
function oreName(word) {
  const w = String(word || '').trim();
  const base = (ORE_AR[w] || w.toLowerCase()).replace(/[^a-z_]/g, '');
  if (!base) return '';
  return base === 'ancient_debris' || /_ore$/.test(base) ? base : base + '_ore';
}

const ALIASES = {
  'اتبعني': 'follow', 'توقف': 'stop', 'قف': 'stop', 'تعال': 'come', 'القي': 'drop',
  'ألقِ': 'drop', 'احداثيات': 'coords', 'احفر': 'dig', 'مساعدة': 'help',
  'عدن': 'mine', 'خشب': 'wood', 'جسر': 'bridge', 'رتب': 'sort', 'اطلع': 'escape', 'اخرج': 'escape',
  'كل': 'eat', 'حالة': 'status', 'حقيبة': 'inv', 'بيت': 'home', 'ارجع': 'return', 'مشرف': 'owner', 'تكسير': 'demolish'
};

function ownerList(c) {
  const list = [];
  if (c.cfg.owner) list.push(c.cfg.owner);
  for (const n of (c.cfg.owners || [])) {
    if (n && list.every((x) => x.toLowerCase() !== n.toLowerCase())) list.push(n);
  }
  return list;
}

function isOwnerName(c, name) {
  const n = String(name || '').toLowerCase();
  return !!n && ownerList(c).some((x) => x.toLowerCase() === n);
}

function parseOwners(str) {
  return String(str || '').split(/[,،]/).map((x) => x.trim()).filter(Boolean).slice(0, 20);
}

// تشخيص: ليش ما نقدر نشوف المشرف (يطبع الأسماء المسجلة والظاهرة)
function ownerMissing(c) {
  const b = c.bot;
  const names = ownerList(c);
  const seen = b && b.players ? Object.keys(b.players) : [];
  logC(c, 'err', 'ما أشوف المشرف. المسجل كمشرف: [' + (names.join(', ') || 'لا يوجد') + ']، اللاعبين اللي أشوفهم: [' + (seen.join(', ') || 'لا أحد') + ']');
  if (!names.length) logC(c, 'err', 'ضيف اسم المشرف في الإعدادات أو من حقل المشرفين');
  else if (!seen.some((n) => names.some((o) => o.toLowerCase() === n.toLowerCase()))) logC(c, 'err', 'اسم المشرف ما يطابق اسم اللاعب في اللعبة');
  else logC(c, 'err', 'المشرف متصل لكنه خارج مدى الرؤية. اقترب منه قليلاً وأعد الأمر');
}

function getOwnerEntity(c) {
  const b = c.bot;
  for (const name of ownerList(c)) {
    const key = Object.keys(b.players).find((n) => n.toLowerCase() === name.toLowerCase());
    const p = key ? b.players[key] : null;
    if (p && p.entity) return p.entity;
  }
  return null;
}

const HELP_LINES = [
  'أوامر البوت (اكتبها بالشات بعد !):',
  '!follow / !اتبعني: يتبعك | !come / !تعال: يجيك | !stop / !توقف: يوقف كل شي',
  '!mine ي طول: حفر نفق بمستوى Y | !xray خامة [عدد] [نصف_القطر]: فحص خامات',
  '!wood [عدد]: يقطع أشجار | !bridge [طول]: يبني جسر | !dig: يحفر اللي قدامه',
  '!drop / !القي: يرمي الأغراض | !sort: يرتب الحقيبة | !armor: يلبس الدروع',
  '!coords / !احداثيات: مكاني | !eat / !كل: يأكل | !status / !حالة: الدم والجوع',
  '!inv / !حقيبة: محتويات الحقيبة | !home / !بيت: يحفظ البيت | !return / !ارجع: يرجع للبيت',
  '!chest [اسم]: يحفظ صندوق | !chest قائمة / حذف / اختر | !chest فلتر اضف/احذف',
  '!escape / !اطلع: يطلع من الحفرة | !owner add/remove/list اسم: إدارة المشرفين',
  '!demolish x1 y1 z1 x2 y2 z2: يكسر كل البلوكات داخل المربع من الأعلى للأسفل',
  '!help / !مساعدة: هذي القائمة'
];

// ---------------------------- تكسير المباني (مربع بين نقطتين) ----------------------------
// يكسر كل البلوكات داخل المربع من الأعلى للأسفل، طبقة طبقة، ويتجنب البيدروك والسوائل وموقعه
async function demolishArea(c, my, a, b2, opts) {
  opts = opts || {};
  const b = c.bot;
  const x1 = Math.min(a.x, b2.x), x2 = Math.max(a.x, b2.x);
  const y1 = Math.min(a.y, b2.y), y2 = Math.max(a.y, b2.y);
  const z1 = Math.min(a.z, b2.z), z2 = Math.max(a.z, b2.z);
  const total = (x2 - x1 + 1) * (y2 - y1 + 1) * (z2 - z1 + 1);
  let done = opts.base || 0, skipped = 0;
  const startTop = opts.startY !== undefined ? Math.min(opts.startY, y2) : y2;
  for (let y = startTop; y >= y1; y--) {
    if (c.token !== my || !b.entity) return;
    let layer = 0;
    const cells = [];
    for (let z = z1; z <= z2; z++) for (let x = x1; x <= x2; x++) cells.push(new Vec3(x, y, z));
    // مسار زجزاج لتقليل المشي
    cells.sort((p, q) => (p.z - q.z) || ((p.z - z1) % 2 === 0 ? p.x - q.x : q.x - p.x));
    for (const p of cells) {
      if (c.token !== my || !b.entity) return;
      const bl = b.blockAt(p);
      if (!bl || bl.name === 'air' || bl.name === 'cave_air' || bl.name === 'void_air') continue;
      if (/bedrock|lava|water|barrier|end_portal/.test(bl.name)) { skipped++; continue; }
      const me = b.entity.position.floored();
      if (p.x === me.x && p.z === me.z && (p.y === me.y || p.y === me.y + 1 || p.y === me.y - 1)) { skipped++; continue; }
      if (b.entity.position.distanceTo(p) > 4.5) {
        const ok = await goToSmart(c, my, new goals.GoalNear(p.x, p.y, p.z, 3), 20000, { target: p });
        if (c.token !== my) return;
        if (!ok) { skipped++; continue; }
      }
      if (b.inventory.emptySlotCount() <= 3) await manageInventory(c, my, true);
      if (await digIfSolid(c, my, p)) { done++; layer++; if (opts.onProgress) opts.onProgress(done, total, y); }
      else skipped++;
    }
    if (c.token === my) logC(c, 'sys', 'طبقة Y=' + y + ' انهدمت: ' + layer + ' | الإجمالي ' + done + ' / ' + total);
  }
  if (c.token === my) logC(c, 'sys', 'خلص التكسير: ' + done + ' بلوك، تخطى ' + skipped);
}

// ---------------------------- Area Mining + Quick Commands + Task Recovery ----------------------------
const TASKS_FILE = require('path').join(__dirname, 'مهام_محفوظة.json');
const AREA_MAX = 200000;
const BOT_HOME_LABEL = '🏠 البيت (!home)';
const QTPL_DEFAULT = { tpa: '/tpa {player}', sethome: '/sethome {name}', homes: '/homes', home: '/home {name}', tpaccept: '/tpaccept', tpdeny: '/tpdeny', back: '/back' };
let savedTasks = {};

function validBox(bx) {
  return !!bx && ['x1', 'y1', 'z1', 'x2', 'y2', 'z2'].every((k) => Number.isInteger(bx[k]));
}

function loadTasks() {
  try {
    const d = JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8'));
    savedTasks = (d && typeof d === 'object' && !Array.isArray(d)) ? d : {};
  } catch (e) {
    if (fs.existsSync(TASKS_FILE)) { try { fs.renameSync(TASKS_FILE, TASKS_FILE + '.bad'); } catch (_) { /* تجاهل */ } }
    savedTasks = {};
  }
  for (const k of Object.keys(savedTasks)) {
    const t = savedTasks[k];
    if (!t || t.type !== 'area' || !validBox(t.box) || typeof t.done !== 'number' || typeof t.total !== 'number') delete savedTasks[k];
  }
}

function saveTasks() {
  try { fs.writeFileSync(TASKS_FILE, JSON.stringify(savedTasks, null, 2), 'utf8'); }
  catch (e) { console.error('[tasks] فشل الحفظ:', e.message); }
}

function countAir(b, box) {
  let n = 0;
  for (let y = box.y1; y <= box.y2; y++) for (let z = box.z1; z <= box.z2; z++) for (let x = box.x1; x <= box.x2; x++) {
    const bl = b.blockAt(new Vec3(x, y, z));
    if (bl && (bl.name === 'air' || bl.name === 'cave_air' || bl.name === 'void_air')) n++;
  }
  return n;
}

function areaPayload(c, state, done, total) {
  const pct = total ? Math.min(100, Math.round(done / total * 100)) : 100;
  return { id: c.id, state: state, done: done, total: total, pct: pct };
}

async function runArea(c, box, resume) {
  const b = c.bot;
  const total = (box.x2 - box.x1 + 1) * (box.y2 - box.y1 + 1) * (box.z2 - box.z1 + 1);
  const my = startTask(c, 'area', 'تكسير منطقة ' + total + ' بلوك');
  let base = 0, startY;
  if (resume) {
    startY = resume.y;
    base = countAir(b, box);
    logC(c, 'sys', 'استئناف المنطقة من Y=' + startY + ' (منجز ' + base + ')');
  }
  let lastSave = 0;
  io.emit('area', areaPayload(c, 'running', base, total));
  savedTasks[c.id] = { type: 'area', box: box, total: total, done: base, y: startY !== undefined ? startY : box.y2, savedAt: Date.now() };
  saveTasks();
  try {
    await demolishArea(c, my, { x: box.x1, y: box.y1, z: box.z1 }, { x: box.x2, y: box.y2, z: box.z2 }, {
      base: base, startY: startY,
      onProgress: (done, tot, y) => {
        io.emit('area', areaPayload(c, 'running', done, tot));
        if (Date.now() - lastSave > 4000) {
          lastSave = Date.now();
          savedTasks[c.id] = { type: 'area', box: box, total: tot, done: done, y: y, savedAt: Date.now() };
          saveTasks();
        }
      }
    });
    if (c.token === my) {
      delete savedTasks[c.id];
      saveTasks();
      io.emit('area', areaPayload(c, 'done', total, total));
    } else {
      io.emit('area', areaPayload(c, 'stopped', c.areaDone || 0, total));
    }
  } catch (e) {
    logC(c, 'err', 'توقفت المنطقة: ' + e.message);
    io.emit('area', areaPayload(c, 'error', 0, total));
  } finally {
    endTask(c, my);
  }
}

function recoverList() {
  return Object.keys(savedTasks).map((id) => {
    const t = savedTasks[id];
    return { id: id, total: t.total, done: t.done, savedAt: t.savedAt, pct: t.total ? Math.round(t.done / t.total * 100) : 0 };
  });
}

function emitQres(c, ok, text, err) {
  io.emit('qres', { id: c.id, ok: ok, text: text, err: err || '' });
}

async function runCmd(c, raw, args, src) {
  const name = ALIASES[raw] || raw;
  const b = c.bot;
  args = args || [];
  const say = (m) => {
    logC(c, 'sys', m);
    if (src === 'chat' && b) { try { b.chat(m); } catch (_) { /* تجاهل */ } }
  };
  if (!b || c.status !== 'connected' || !b.entity) { logC(c, 'err', 'البوت غير متصل'); return; }
  try {
    switch (name) {
      case 'follow': {
        const e = getOwnerEntity(c);
        if (!e) { ownerMissing(c); return; }
        const my = startTask(c, 'follow', 'يتبع المشرف');
        b.pathfinder.setGoal(new goals.GoalFollow(e, 2), true);
        say('سأتبعك');
        void my;
        break;
      }
      case 'come': {
        const e = getOwnerEntity(c);
        if (!e) { ownerMissing(c); return; }
        const my = startTask(c, 'come', 'يتجه للمشرف');
        say('قادم إليك');
        comeTask(c, my).catch((er) => logC(c, 'err', 'خطأ: ' + er.message));
        break;
      }
      case 'escape': {
        if (!holeInfo(b).trapped && holeInfo(b).exits > 0) { say('أنا طالع، الطريق مفتوح'); return; }
        startEscape(c);
        break;
      }
      case 'stop': { stopAll(c); say('تم التوقف'); break; }
      case 'forward': {
        startTask(c, 'forward', 'تحرك للأمام');
        b.setControlState('forward', true);
        const tk = c.token;
        setTimeout(() => { if (c.token === tk && c.bot === b) { clearControls(b); c.mode = 'idle'; c.task = ''; } }, 1500);
        break;
      }
      case 'dig': {
        const blk = b.blockAtCursor(5);
        if (!blk || blk.name === 'air') { say('لا توجد كتلة أمامي لأحفرها'); return; }
        const my = startTask(c, 'digging', 'يحفر');
        say('أحفر: ' + blk.name);
        try { await digIfSolid(c, my, blk.position); } finally { endTask(c, my); }
        break;
      }
      case 'drop': {
        const items = b.inventory.items();
        if (!items.length) { say('الحقيبة فارغة'); return; }
        say('ألقي ' + items.length + ' صنف');
        for (const it of items) {
          if (c.bot !== b) return;
          try { await b.tossStack(it); } catch (_) { /* تجاهل */ }
          await sleep(200);
        }
        break;
      }
      case 'coords': {
        const p = b.entity.position;
        say('الإحداثيات: X=' + Math.floor(p.x) + ' Y=' + Math.floor(p.y) + ' Z=' + Math.floor(p.z));
        break;
      }
      case 'armor': { await b.armorManager.equipAll(); say('تم ارتداء أفضل درع متوفر'); break; }
      case 'mine': {
        const y = parseInt(args[0], 10);
        const len = Math.max(1, Math.min(200, parseInt(args[1], 10) || 40));
        const ty = isNaN(y) ? -58 : y;
        stripMine(c, ty, len);
        break;
      }
      case 'wood': { woodTask(c, Math.max(1, Math.min(64, parseInt(args[0], 10) || 8))); break; }
      case 'bridge': { bridgeTask(c, Math.max(1, Math.min(60, parseInt(args[0], 10) || 20)), false); break; }
      case 'sort': {
        const my = c.token;
        await manageInventory(c, my, true);
        say('تم ترتيب الحقيبة');
        break;
      }
      case 'chest': {
        const sub = args[0] || '';
        if (sub === 'فلتر') {
          const act = args[1] || '';
          const list = c.settings.depositList || [];
          if (act === 'اضف' || act === 'احذف') {
            const raw = args.slice(2).join(' ').trim().toLowerCase().replace(/\s+/g, '_');
            const name = DEPOSIT_AR[raw] || raw;
            if (!name) { logC(c, 'err', 'الصيغة: !chest فلتر اضف stone'); break; }
            c.settings.depositList = act === 'اضف'
              ? Array.from(new Set(list.concat([name])))
              : list.filter((x) => x !== name);
            saveData();
            logC(c, 'sys', (act === 'اضف' ? 'أضفت ' : 'حذفت ') + name + ' من فلتر التفريغ');
            break;
          }
          logC(c, 'sys', 'فلتر التفريغ (يتفرّغ دايماً): ' + (list.length ? list.join(', ') : 'فاضي'));
          break;
        }
        if (sub === 'قائمة') {
          const L = allChests(c);
          logC(c, 'sys', L.length ? 'الصناديق: ' + L.map((h) => h.name + ' (' + h.x + ' ' + h.y + ' ' + h.z + ')').join(' | ') : 'ما فيه صناديق محفوظة');
          break;
        }
        if (sub === 'حذف') {
          const nm = args.slice(1).join(' ');
          c.chests = (c.chests || []).filter((h) => h.name !== nm);
          saveData();
          logC(c, 'sys', 'تم حذف الصندوق: ' + nm);
          break;
        }
        if (sub === 'اختر') {
          const nm = args.slice(1).join(' ');
          const h = allChests(c).find((x) => x.name === nm);
          if (!h) { logC(c, 'err', 'ما فيه صندوق بهذا الاسم'); break; }
          c.chest = { x: h.x, y: h.y, z: h.z };
          saveData();
          logC(c, 'sys', 'الصندوق الافتراضي الآن: ' + nm);
          break;
        }
        const ch = b.findBlock({ matching: (bl) => !!bl && /(^|_)chest$|barrel/.test(bl.name), maxDistance: 8 });
        if (!ch) { logC(c, 'err', 'لا يوجد صندوق قريب (8 بلوك)'); break; }
        const pos = { x: ch.position.x, y: ch.position.y, z: ch.position.z };
        // نقرأ الاسم اللي على الصندوق في اللعبة إذا سميته بالأنفل
        let ingame = '';
        try {
          const w = await b.openContainer(ch);
          ingame = titleText(w.title);
          w.close();
        } catch (_) { /* تجاهل */ }
        if (/^(chest|large chest|barrel|صندوق|برميل|صندوق كبير)$/i.test(ingame)) ingame = '';
        const typed = args.join(' ').trim().replace(/\s+/g, ' ');
        if (typed) {
          const real = String(ingame || '').trim().replace(/\s+/g, ' ');
          if (!real) { logC(c, 'err', 'سمّي الصندوق بالأنفل باسم "' + typed + '" أول، وبعدين اكتب نفس الاسم بالأمر'); break; }
          if (real !== typed) { logC(c, 'err', 'الاسم اللي على الصندوق ("' + real + '") ما يطابق الأمر ("' + typed + '")'); break; }
        }
        const name = typed || ingame;
        if (!name) {
          c.chest = pos;
          saveData();
          logC(c, 'sys', 'تم تحديد الصندوق الافتراضي: ' + pos.x + ' ' + pos.y + ' ' + pos.z);
          break;
        }
        c.chests = (c.chests || []).filter((h) => h.name !== name);
        c.chests.push(Object.assign({ name: name }, pos));
        c.chest = pos;
        saveData();
        logC(c, 'sys', 'تم حفظ الصندوق باسم: ' + name + ' عند ' + pos.x + ' ' + pos.y + ' ' + pos.z);
        break;
      }
      case 'xray': {
        const nm = oreName(args[0] || '');
        if (!nm || !b.registry.blocksByName[nm]) { say('الصيغة: !xray الماس [عدد] [نصف_القطر]'); return; }
        const q = Math.max(1, parseInt(args[1], 10) || 16);
        const ch = Math.max(2, Math.min(64, Math.ceil((parseInt(args[2], 10) || 32) / 16)));
        gatherTask(c, nm, q, ch, false).catch((er) => logC(c, 'err', 'خطأ في المهمة: ' + er.message));
        break;
      }
      case 'help': {
        for (const l of HELP_LINES) {
          if (c.bot !== b) break;
          chatOut(c, l);
          await new Promise((r) => setTimeout(r, 1200));
        }
        break;
      }
      case 'demolish': {
        const n = args.slice(0, 6).map((v) => parseInt(v, 10));
        if (n.length < 6 || n.some(isNaN)) { logC(c, 'err', 'الصيغة: !demolish x1 y1 z1 x2 y2 z2'); break; }
        const vol = (Math.abs(n[3] - n[0]) + 1) * (Math.abs(n[4] - n[1]) + 1) * (Math.abs(n[5] - n[2]) + 1);
        if (vol > 20000) { logC(c, 'err', 'المساحة كبيرة (' + vol + ')، الحد 20000 بلوك'); break; }
        const my = startTask(c, 'demolish', 'تكسير ' + vol + ' بلوك');
        demolishArea(c, my, { x: n[0], y: n[1], z: n[2] }, { x: n[3], y: n[4], z: n[5] })
          .catch((e) => errorReport(c, 'فشل التكسير: ', e))
          .finally(() => endTask(c, my));
        break;
      }
      case 'eat': {
        const food = b.inventory.items().find((i) => b.registry.foodsByName && b.registry.foodsByName[i.name]);
        if (!food) { say('ما عندي أكل'); break; }
        try { await b.equip(food, 'hand'); await b.consume(); say('أكلت 🍗'); }
        catch (e) { say('ما قدرت آكل: ' + e.message); }
        break;
      }
      case 'status': {
        const t = c.task ? ' - ' + c.task : '';
        say('❤️ ' + Math.round(b.health) + '/20 🍗 ' + Math.round(b.food) + '/20 | ' + c.mode + t);
        break;
      }
      case 'inv': {
        const map = {};
        for (const i of b.inventory.items()) map[i.name] = (map[i.name] || 0) + i.count;
        const list = Object.entries(map).sort((x, y) => y[1] - x[1]).slice(0, 8).map(([n, k]) => n + ' ×' + k);
        say(list.length ? 'الحقيبة: ' + list.join(' | ') : 'الحقيبة فاضية');
        break;
      }
      case 'home': {
        const p = b.entity.position;
        c.home = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
        saveData();
        say('حفظت البيت: ' + c.home.x + ' ' + c.home.y + ' ' + c.home.z);
        break;
      }
      case 'return': {
        if (!c.home) { say('ما حفظت بيت، اكتب !home أول'); break; }
        const my = startTask(c, 'return', 'رجوع للبيت');
        say('أرجع للبيت');
        try {
          const ok = await goTo(c, my, new goals.GoalNear(c.home.x, c.home.y, c.home.z, 2), 90000);
          if (ok) say('وصلت البيت');
        } finally {
          endTask(c, my);
        }
        break;
      }
      case 'owner': {
        const sub = (args[0] || '').toLowerCase();
        const who = args.slice(1).join(' ').trim();
        if (sub === 'add' || sub === 'اضف') {
          if (!who) { say('الصيغة: !owner add اسم'); break; }
          if (!isOwnerName(c, who)) c.cfg.owners = (c.cfg.owners || []).concat([who]);
          saveData();
          say('أضفت المشرف: ' + who);
          break;
        }
        if (sub === 'remove' || sub === 'احذف') {
          if (!who) { say('الصيغة: !owner remove اسم'); break; }
          if (c.cfg.owner && who.toLowerCase() === c.cfg.owner.toLowerCase()) { say('ما أقدر أحذف المشرف الأساسي من الشات'); break; }
          c.cfg.owners = (c.cfg.owners || []).filter((x) => x.toLowerCase() !== who.toLowerCase());
          saveData();
          say('حذفت المشرف: ' + who);
          break;
        }
        say('المشرفين: ' + ownerList(c).join(', '));
        break;
      }
      default:
        logC(c, 'err', 'أمر غير معروف: ' + raw);
    }
  } catch (e) { logC(c, 'err', 'فشل تنفيذ الأمر ' + name + ': ' + e.message); }
}

// ---------------------------- التحكم اليدوي (جويستيك) ----------------------------
const CTL_DIRS = ['forward', 'back', 'left', 'right', 'jump'];

function ctlInput(c, dir, on) {
  const b = c.bot;
  if (!b || c.status !== 'connected' || CTL_DIRS.indexOf(dir) === -1) return;
  if (on) {
    if (c.mode !== 'manual') { stopAll(c); c.mode = 'manual'; c.task = 'تحكم يدوي'; }
    c.manualUntil = Date.now() + 1200;
    c.ctlActive[dir] = true;
    b.setControlState(dir, true);
    if (dir === 'forward') b.setControlState('sprint', true);
    clearTimeout(c.ctlTimers[dir]);
    c.ctlTimers[dir] = setTimeout(() => releaseCtl(c, dir), 900);
  } else {
    releaseCtl(c, dir);
  }
}

function releaseCtl(c, dir) {
  const b = c.bot;
  clearTimeout(c.ctlTimers[dir]);
  c.ctlActive[dir] = false;
  if (b) {
    try { b.setControlState(dir, false); if (dir === 'forward') b.setControlState('sprint', false); } catch (_) { /* تجاهل */ }
  }
  const any = CTL_DIRS.some((k) => c.ctlActive[k]);
  if (!any && c.mode === 'manual') { c.mode = 'idle'; c.task = ''; }
}

function manualBridgeCheck(c) {
  const b = c.bot;
  if (!b || !b.entity || c.mode !== 'manual' || !c.ctlActive.forward || c.bridging || !c.settings.autoBridge) return;
  if (holeAhead(c) && pickBlockItem(b)) {
    logC(c, 'sys', 'فجوة/لافا أمام البوت: بناء جسر تلقائي');
    CTL_DIRS.forEach((k) => releaseCtl(c, k));
    bridgeTask(c, 20, false);
  }
}

// ---------------------------- الرادار ----------------------------
function radarTick(c) {
  const b = c.bot;
  if (!c.settings.radar || !b || !b.entity) return;
  const me = b.entity.position;
  for (const n of Object.keys(b.players)) {
    const pl = b.players[n];
    if (!pl || !pl.entity || n === b.username) continue;
    if (isOwnerName(c, n)) continue;
    if (isFleetName(n)) continue;
    const d = pl.entity.position.distanceTo(me);
    if (d > RADAR_DIST) continue;
    const last = c.radarSeen[n] || 0;
    if (Date.now() - last < 60000) continue;
    c.radarSeen[n] = Date.now();
    const msg = '⚠️ انتبه، اللاعب ' + n + ' يقترب مني ويراقبني! (' + Math.round(d) + ' بلوك)';
    logC(c, 'alert', msg);
    io.emit('alert', { id: c.id, text: '[' + c.label + '] ' + msg });
    for (const o of ownerList(c)) { try { b.chat('/msg ' + o + ' ' + msg); } catch (_) { /* تجاهل */ } }
  }
}

// ---------------------------- الخريطة ثنائية الأبعاد ----------------------------
function baseColor(name) {
  if (name === 'water') return [58, 111, 216];
  if (name === 'lava') return [232, 96, 10];
  if (/grass|moss|fern/.test(name)) return [95, 168, 74];
  if (/leaves|azalea/.test(name)) return [47, 122, 58];
  if (/log|wood|stem/.test(name)) return [122, 90, 52];
  if (/planks|door|fence|slab|stair/.test(name)) return [176, 141, 87];
  if (/sand/.test(name)) return [220, 207, 143];
  if (/snow/.test(name)) return [242, 246, 250];
  if (/ice/.test(name)) return [165, 200, 240];
  if (/dirt|mud|podzol|farmland|path/.test(name)) return [138, 98, 64];
  if (/gravel/.test(name)) return [141, 138, 137];
  if (/ore|debris/.test(name)) return [214, 178, 90];
  if (/deepslate/.test(name)) return [70, 70, 78];
  if (/stone|cobble|andesite|diorite|granite|tuff|basalt|blackstone/.test(name)) return [125, 125, 125];
  if (/netherrack|nether_brick/.test(name)) return [122, 48, 48];
  if (/torch|lantern|glowstone/.test(name)) return [255, 210, 74];
  if (/bedrock/.test(name)) return [40, 40, 40];
  if (/chest|barrel|crafting|furnace/.test(name)) return [166, 110, 50];
  return [107, 114, 128];
}

function shade(col, f) {
  const cl = (v) => Math.max(0, Math.min(255, Math.round(v * f)));
  const h = (v) => ('0' + cl(v).toString(16)).slice(-2);
  return '#' + h(col[0]) + h(col[1]) + h(col[2]);
}

function buildMap(c, R) {
  const b = c.bot;
  const p = b.entity.position.floored();
  const pal = [];
  const idx = {};
  const cells = [];
  for (let dz = -R; dz <= R; dz++) {
    for (let dx = -R; dx <= R; dx++) {
      let color = '#0b0f13';
      for (let dy = 4; dy >= -14; dy--) {
        const bl = b.blockAt(new Vec3(p.x + dx, p.y + dy, p.z + dz));
        if (bl && bl.name !== 'air' && bl.name !== 'cave_air' && bl.name !== 'void_air') {
          const key = bl.name + '|' + dy;
          if (idx[key] === undefined) {
            idx[key] = pal.length;
            pal.push(shade(baseColor(bl.name), 1 + dy * 0.035));
          }
          color = idx[key];
          break;
        }
      }
      if (typeof color === 'string') {
        if (idx[color] === undefined) { idx[color] = pal.length; pal.push(color); }
        color = idx[color];
      }
      cells.push(color);
    }
  }
  return { r: R, cells: cells, pal: pal, cx: p.x, cy: p.y, cz: p.z };
}

function getMap(c, R) {
  const now = Date.now();
  if (c.mapCache && now - c.mapCache.t < 4000 && c.mapCache.r === R) return null;
  const data = buildMap(c, R);
  c.mapCache = { t: now, r: R };
  return data;
}

function entitiesRel(b) {
  const me = b.entity.position;
  const out = [];
  for (const id of Object.keys(b.entities)) {
    const e = b.entities[id];
    if (!e || e === b.entity || !e.position) continue;
    const dx = e.position.x - me.x;
    const dz = e.position.z - me.z;
    if (Math.abs(dx) > 40 || Math.abs(dz) > 40) continue;
    let t = 'm';
    if (e.type === 'player') t = 'p';
    else if (e.type === 'hostile' || (e.type === 'mob' && /hostile/i.test(e.kind || ''))) t = 'h';
    else if (e.type === 'object' || e.name === 'item') t = 'i';
    out.push({ x: r1(dx), z: r1(dz), t: t, n: e.username || e.name || '' });
    if (out.length > 80) break;
  }
  return out;
}

// ---------------------------- ملخصات وإرسال الحالة ----------------------------
function summary(c) {
  const s = {
    id: c.id, label: c.label, status: c.status, mode: c.mode, task: c.task,
    attempts: c.attempts, cfg: c.cfg, settings: c.settings, chest: c.chest, chests: c.chests || [],
    gather: c.gather || null, viewer: !!c.viewerBot
  };
  const b = c.bot;
  if (b && b.entity && c.status === 'connected') {
    try {
      const p = b.entity.position;
      s.health = b.health; s.food = b.food;
      s.pos = { x: r1(p.x), y: r1(p.y), z: r1(p.z) };
      s.dim = b.game ? b.game.dimension : '';
      s.players = Object.keys(b.players || {}).length;
    } catch (_) { /* تجاهل */ }
  }
  return s;
}

function detail(c, withMap) {
  const d = { id: c.id, sched: c.schedule };
  const b = c.bot;
  if (b && b.entity && c.status === 'connected') {
    try {
      d.inv = b.inventory.items().map((i) => ({ n: i.name, d: i.displayName, c: i.count }));
      d.held = b.heldItem ? b.heldItem.name : null;
      d.armor = [5, 6, 7, 8].map((s) => { const it = b.inventory.slots[s]; return it ? it.name : null; });
      d.free = b.inventory.emptySlotCount();
      d.yaw = b.entity.yaw;
      d.ents = entitiesRel(b);
      try {
        const blk = b.blockAt(b.entity.position);
        if (blk && blk.biome && blk.biome.name) d.biome = blk.biome.name;
      } catch (_) { /* تجاهل */ }
      const m = null;
      if (m) d.map = m;
    } catch (_) { /* تجاهل */ }
  }
  return d;
}

function recordPath(c) {
  const b = c.bot;
  if (!b || !b.entity) return;
  const p = b.entity.position;
  const now = Date.now();
  const last = c.path[c.path.length - 1];
  if (!last || now - last.t >= 2000) {
    c.path.push({ t: now, x: r1(p.x), y: r1(p.y), z: r1(p.z) });
    const cut = now - 3600000;
    while (c.path.length && c.path[0].t < cut) c.path.shift();
  }
}

function schedTick(c) {
  if (c.status !== 'connected' || !c.schedule.length) return;
  const now = Date.now();
  for (const s of c.schedule) {
    if (now >= s.next) {
      s.next = now + s.every * 60000;
      if (c.mode === 'idle') {
        logC(c, 'sys', 'تشغيل مجدول: ' + s.cmd + ' ' + (s.args || []).join(' '));
        runCmd(c, s.cmd, s.args || [], 'web');
      } else {
        logC(c, 'sys', 'تم تأجيل المهمة المجدولة لأن البوت مشغول');
      }
    }
  }
}

// ---------------------------- حلقات التشغيل ----------------------------
let combatRound = 0;
setInterval(() => {
  combatRound++;
  for (const c of fleet.values()) {
    if (c.status !== 'connected' || !c.bot) continue;
    const calmBot = !c.fighting && !c.task;
    if (calmBot && combatRound % 4 !== 0) continue;
    combatTick(c).catch(() => { /* تجاهل */ });
    manualBridgeCheck(c);
  }
}, 250);

// ---------------------------- مراقب الحالة (Watchdog) ----------------------------
// أي مهمة ما فيها تقدم لمدة طويلة تنوقف بشكل نظيف، والسبب يتسجل في السجل
process.on('unhandledRejection', (e) => console.error('[unhandled]', e && e.message ? e.message : e));
process.on('uncaughtException', (e) => console.error('[uncaught]', e && e.message ? e.message : e));

const STALL_MS = 90000;
const NO_WATCH = ['follow', 'come', 'guard', 'idle', 'fight', 'retreat', 'shelter', 'build'];
setInterval(() => {
  const now = Date.now();
  for (const c of fleet.values()) {
    if (c.blocking && !c.fighting && c.bot) { try { c.bot.deactivateItem(); } catch (_) { /* تجاهل */ } c.blocking = false; }
    if (c.status !== 'connected' || !c.bot || !c.task) continue;
    if (NO_WATCH.indexOf(c.mode) !== -1 || c.fighting || c.shelter) continue;
    if (!c.progressAt) { c.progressAt = now; continue; }
    if (now - c.progressAt < STALL_MS) continue;
    logC(c, 'err', 'مهمة "' + c.task + '" ما فيها تقدم من ' + Math.round(STALL_MS / 1000) + ' ثانية، أوقفتها تلقائياً');
    try { stopAll(c); } catch (_) { /* تجاهل */ }
    c.mode = 'idle';
    c.task = '';
    c.progressAt = now;
    if (c.gather) c.gather = null;
  }
}, 5000);

try {
  require('child_process').exec('termux-wake-lock', (err) => {
    if (!err) console.log('✅ Termux: منع النوم مفعّل');
  });
} catch (_) { /* تجاهل */ }

let slowCount = 0;
setInterval(() => {
  slowCount++;
  for (const c of fleet.values()) {
    if (c.status === 'connected' && c.bot && c.bot.entity) {
      try {
        recordPath(c);
        autoEat(c);
        radarTick(c);
        schedTick(c);
        watchSpatial(c);
        if (c.settings.autoArmor && slowCount % 5 === 0 && !c.fighting) { try { c.bot.armorManager.equipAll(); } catch (_) { /* تجاهل */ } }
        if (c.settings.autoSort && c.mode === 'idle' && !c.fighting && Date.now() - c.lastSort > 30000 && c.bot.inventory.emptySlotCount() <= 2) {
          manageInventory(c, c.token, false).catch(() => { /* تجاهل */ });
        }
      } catch (_) { /* تجاهل */ }
    }
  }
  if (slowCount % 2 === 0) io.emit('fleet', Array.from(fleet.values()).map(summary));
  for (const s of io.sockets.sockets.values()) {
    const c = s._sel ? fleet.get(s._sel) : null;
    if (c && slowCount % 2 === 0) s.emit('detail', detail(c, slowCount % 3 === 0));
  }
}, 1000);

// ---------------------------- جدولة الاتصال والمسح ----------------------------
// قائمة انتظار للاتصال: البوتات تدخل واحد ورا الثاني بفاصل، فما تضغط السيرفر ولا المعالج
const startQueue = [];
let startBusy = false;
function queueStart(c) {
  if (!startQueue.includes(c)) startQueue.push(c);
  pumpStart();
}
function pumpStart() {
  if (startBusy || !startQueue.length) return;
  startBusy = true;
  const c = startQueue.shift();
  if (!c.manualStop && !c.bot) startBot(c);
  setTimeout(() => { startBusy = false; pumpStart(); }, 2500);
}

// قائمة انتظار للمسح (findBlocks ثقيل)، مسح واحد في كل مرة
let scanChain = Promise.resolve();
// ---------------------------- Enchant Manager ----------------------------
const ENCH_CHEST_WANTED = 'تطويرات مطلوبه';
const ENCH_CHEST_OTHER = 'تطويرات غير معينه';
const ENCH_MAX_TARGETS = 20;
const ENCH_COMMON = ['unbreaking', 'mending'];
// الأغراض المدعومة وتعويذاتها المعروفة (الباقي يُكتشف من سجل السيرفر/الإصدار)
const ENCH_KINDS = {
  sword: { re: /_sword$/, names: ['sharpness', 'smite', 'bane_of_arthropods', 'knockback', 'fire_aspect', 'looting', 'sweeping_edge'] },
  pickaxe: { re: /_pickaxe$/, names: ['efficiency', 'silk_touch', 'fortune'] },
  axe: { re: /^(wooden|stone|iron|golden|diamond|netherite)_axe$/, names: ['efficiency', 'silk_touch', 'sharpness', 'smite', 'bane_of_arthropods'] },
  shovel: { re: /_shovel$/, names: ['efficiency', 'silk_touch', 'fortune'] },
  helmet: { re: /_helmet$/, names: ['protection', 'fire_protection', 'blast_protection', 'projectile_protection', 'thorns', 'respiration', 'aqua_affinity'] },
  chestplate: { re: /_chestplate$/, names: ['protection', 'fire_protection', 'blast_protection', 'projectile_protection', 'thorns'] },
  leggings: { re: /_leggings$/, names: ['protection', 'fire_protection', 'blast_protection', 'projectile_protection', 'thorns', 'swift_sneak'] },
  boots: { re: /_boots$/, names: ['protection', 'fire_protection', 'blast_protection', 'projectile_protection', 'thorns', 'feather_falling', 'depth_strider', 'frost_walker', 'soul_speed'] },
  bow: { re: /^bow$/, names: ['power', 'punch', 'flame', 'infinity'] },
  crossbow: { re: /^crossbow$/, names: ['multishot', 'quick_charge', 'piercing'] },
  shield: { re: /^shield$/, names: [] },
  fishing_rod: { re: /^fishing_rod$/, names: ['luck_of_the_sea', 'lure'] },
  trident: { re: /^trident$/, names: ['loyalty', 'riptide', 'channeling', 'impaling'] },
};
const ENCH_ALL_KNOWN = new Set(ENCH_COMMON.concat(...Object.keys(ENCH_KINDS).map((k) => ENCH_KINDS[k].names)));

function kindMatch(kind, itemName) {
  return !!ENCH_KINDS[kind] && ENCH_KINDS[kind].re.test(itemName || '');
}

// تعويذات الإصدار الحالي: من سجل البوت، وإلا من القائمة الافتراضية
function enchRegistry(b) {
  try {
    const reg = b && b.registry && b.registry.enchantments;
    if (!reg) return [];
    return (Array.isArray(reg) ? reg : Object.values(reg))
      .filter((e) => e && e.name)
      .map((e) => ({ name: String(e.name), max: Number(e.maxLevel) || 1 }));
  } catch (_) { return []; }
}

// التعويذات المتاحة فعلاً لغرض معين. التعويذات الجديدة (غير المعروفة) تظهر لكل الأغراض
function enchAllowed(b, kind) {
  if (!ENCH_KINDS[kind]) return [];
  const reg = enchRegistry(b);
  const known = new Set(ENCH_KINDS[kind].names.concat(ENCH_COMMON));
  if (!reg.length) return Array.from(known).map((n) => ({ name: n, max: 5 }));
  const out = reg.filter((e) => known.has(e.name));
  for (const e of reg) if (!ENCH_ALL_KNOWN.has(e.name)) out.push(e);
  return out;
}

// تنظيف الإعدادات القادمة من الواجهة: أغراض صحيحة وتعويذات مسموحة ومستويات ضمن الحد
function enchSanitize(b, list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const t of list.slice(0, ENCH_MAX_TARGETS)) {
    if (!t || !ENCH_KINDS[t.kind]) continue;
    const allowed = new Map(enchAllowed(b, t.kind).map((e) => [e.name, e.max]));
    const enchants = {};
    for (const k of Object.keys(t.enchants || {})) {
      const max = allowed.get(k);
      if (max === undefined) continue;
      enchants[k] = Math.min(max, Math.max(1, parseInt(t.enchants[k], 10) || 1));
    }
    out.push({ id: String(t.id || ('t' + out.length)).slice(0, 40), kind: t.kind, enchants: enchants });
  }
  return out;
}

// التعويذات الناقصة على الغرض (المستوى الحالي أقل من المطلوب)
function enchMissing(it, desired) {
  const out = [];
  for (const k of Object.keys(desired || {})) {
    if (enchLevel(it, k) < desired[k]) out.push({ name: k, lvl: desired[k] });
  }
  return out;
}

// كتاب "مطلوب" = كل تعويذاته مطلوبة لغرض واحد على الأقل
function bookWanted(targets, it) {
  if (!it || it.name !== 'enchanted_book') return false;
  const ench = enchList(it);
  if (!ench.length) return false;
  return ench.every((e) => targets.some((t) => t.enchants && t.enchants[e.name] !== undefined));
}

// كتاب مسحور غير مطلوب (يشمل المختلط، ما يُحذف أبداً)
function bookUnwanted(targets, it) {
  return !!it && it.name === 'enchanted_book' && enchList(it).length > 0 && !bookWanted(targets, it);
}

// مفتاح لتذكر عمليات فشلت حتى ما تتكرر
function enchKey(a, b) {
  return JSON.stringify([a.type, enchList(a), b.type, enchList(b)]);
}

// أفضل خطوة: كتاب يضيف تعويذة ناقصة على غرض، وكل تعويذات الكتاب مطلوبة لنفس الغرض
function enchPlan(targets, inv, skip) {
  const books = inv.filter((it) => bookWanted(targets, it));
  for (const t of targets) {
    if (!t.enchants || !Object.keys(t.enchants).length) continue;
    for (const tool of inv) {
      if (!kindMatch(t.kind, tool.name)) continue;
      const missing = enchMissing(tool, t.enchants);
      if (!missing.length) continue;
      for (const bk of books) {
        const bEnch = enchList(bk);
        if (!bEnch.every((e) => t.enchants[e.name] !== undefined)) continue;
        if (skip && skip.has(enchKey(tool, bk))) continue;
        const helps = bEnch.some((e) => missing.some((m) => m.name === e.name) && e.lvl > enchLevel(tool, e.name));
        if (helps) return { tool: tool, book: bk, target: t };
      }
    }
  }
  return null;
}

// دمج كتابين مطابقين (نفس التعويذة ونفس المستوى) لرفع المستوى، إذا احتاجه غرض
function enchMergePlan(targets, inv, skip) {
  const books = inv.filter((it) => bookWanted(targets, it));
  for (let i = 0; i < books.length; i++) {
    for (let j = i + 1; j < books.length; j++) {
      for (const e of enchList(books[i])) {
        const same = enchList(books[j]).some((x) => x.name === e.name && x.lvl === e.lvl);
        const needed = targets.some((t) => t.enchants && t.enchants[e.name] > e.lvl);
        if (same && needed && !(skip && skip.has(enchKey(books[i], books[j])))) return { tool: books[i], book: books[j], merge: true };
      }
    }
  }
  return null;
}

// حالة كل غرض في الحقيبة
function enchEvaluate(c) {
  const ts = (c.settings && c.settings.enchTargets) || [];
  const inv = c.bot && c.bot.inventory ? c.bot.inventory.items() : [];
  let allDone = ts.length > 0;
  const targets = ts.map((t) => {
    const items = inv.filter((it) => kindMatch(t.kind, it.name)).map((it) => {
      const missing = enchMissing(it, t.enchants);
      if (missing.length) allDone = false;
      return { name: it.name, done: missing.length === 0, missing: missing, have: enchList(it) };
    });
    if (!items.length && Object.keys(t.enchants || {}).length) allDone = false;
    return { id: t.id, kind: t.kind, enchants: t.enchants, items: items };
  });
  return { targets: targets, allDone: allDone };
}

function enchStatus(c) {
  const b = c.bot;
  const ts = (c.settings && c.settings.enchTargets) || [];
  const inv = b && b.inventory ? b.inventory.items() : [];
  const ev = enchEvaluate(c);
  return {
    xp: b && b.experience ? b.experience.level : 0,
    books: { wanted: inv.filter((it) => bookWanted(ts, it)).length, other: inv.filter((it) => bookUnwanted(ts, it)).length },
    targets: ev.targets,
    allDone: ev.allDone,
    running: c.mode === 'enchant',
  };
}

// ---- ENCH-ASYNC ----
function enchChestRec(c, name) {
  return allChests(c).find((h) => h.name === name) || null;
}

// يفتح الصندوق ويمرره للدالة ثم يغلقه
async function enchWithChest(c, my, rec, fn) {
  const b = c.bot;
  const pos = new Vec3(rec.x, rec.y, rec.z);
  const ok = await goTo(c, my, new goals.GoalNear(pos.x, pos.y, pos.z, 2), 30000);
  if (!ok || c.token !== my) { logC(c, 'err', 'تعذر الوصول إلى صندوق "' + rec.name + '"'); return false; }
  const blk = b.blockAt(pos);
  if (!blk || !/chest|barrel/.test(blk.name)) { logC(c, 'err', 'لا يوجد صندوق في موقع "' + rec.name + '"'); return false; }
  let ch = null;
  try {
    ch = await b.openContainer(blk);
    await fn(ch);
    ch.close();
    return true;
  } catch (e) {
    try { if (ch) ch.close(); } catch (_) { /* تجاهل */ }
    logC(c, 'err', 'خطأ مع صندوق "' + rec.name + '": ' + e.message);
    return false;
  }
}

async function enchDepositTo(c, my, rec, items) {
  return enchWithChest(c, my, rec, async (ch) => {
    let n = 0;
    for (const it of items) {
      try { await ch.deposit(it.type, null, it.count, it.nbt); n++; } catch (_) { /* تجاهل */ }
    }
    if (n) logC(c, 'sys', 'نقلت ' + n + ' كتاب إلى "' + rec.name + '"');
  });
}

// ترتيب الكتب في الحقيبة: المطلوبة للصندوق المطلوب، وغير المعينة للصندوق الآخر. لا يرمي شي
async function enchSortBooks(c, my) {
  const b = c.bot;
  const ts = (c.settings && c.settings.enchTargets) || [];
  const inv = b.inventory.items();
  const wanted = inv.filter((it) => bookWanted(ts, it));
  const other = inv.filter((it) => bookUnwanted(ts, it));
  const wRec = enchChestRec(c, ENCH_CHEST_WANTED);
  const oRec = enchChestRec(c, ENCH_CHEST_OTHER);
  if (wanted.length) {
    if (wRec) await enchDepositTo(c, my, wRec, wanted);
    else logC(c, 'err', 'ما فيه صندوق "' + ENCH_CHEST_WANTED + '"، اكتب !chest ' + ENCH_CHEST_WANTED + ' وأنت واقف عنده');
  }
  if (other.length) {
    if (oRec) await enchDepositTo(c, my, oRec, other);
    else logC(c, 'err', 'ما فيه صندوق "' + ENCH_CHEST_OTHER + '"، الكتب غير المعينة تبقى في الحقيبة');
  }
}

// يسحب الكتب المطلوبة من الصندوق إلى الحقيبة للتطوير
async function enchFetchWanted(c, my) {
  const rec = enchChestRec(c, ENCH_CHEST_WANTED);
  if (!rec) return false;
  const ts = (c.settings && c.settings.enchTargets) || [];
  let got = 0;
  await enchWithChest(c, my, rec, async (ch) => {
    for (const it of ch.containerItems()) {
      if (!bookWanted(ts, it)) continue;
      try { await ch.withdraw(it.type, null, it.count, it.nbt); got++; } catch (_) { /* تجاهل */ }
    }
  });
  if (got) logC(c, 'sys', 'جبت ' + got + ' كتاب مطلوب من الصندوق');
  return got > 0;
}

// يلقى العنصر الذي يطابق التعويذات في خانات الحقيبة داخل نافذة السندان
function enchFindSlot(win, it) {
  const want = JSON.stringify(enchList(it));
  const start = win.inventoryStart != null ? win.inventoryStart : 3;
  const end = win.inventoryEnd != null ? win.inventoryEnd : win.slots.length;
  for (let i = start; i < end; i++) {
    const s = win.slots[i];
    if (s && s.type === it.type && JSON.stringify(enchList(s)) === want) return i;
  }
  return -1;
}

async function enchReturnInputs(b, win) {
  for (const s of [0, 1]) {
    if (win.slots[s]) { try { await b.clickWindow(s, 0, 1); } catch (_) { /* تجاهل */ } }
  }
  await sleep(200);
}

// يدمج عنصرين في السندان: 'ok' نجح، 'xp' ينقصه XP، 'fail' تعارض أو خطأ
async function anvilCombine(b, win, a, bk) {
  const ia = enchFindSlot(win, a);
  const ib = enchFindSlot(win, bk);
  if (ia < 0 || ib < 0) return 'fail';
  await b.clickWindow(ia, 0, 0);
  await b.clickWindow(0, 0, 0);
  await b.clickWindow(ib, 0, 0);
  await b.clickWindow(1, 0, 0);
  await sleep(300);
  if (!win.slots[2]) { await enchReturnInputs(b, win); return 'fail'; }
  await b.clickWindow(2, 0, 1);
  await sleep(300);
  if (win.slots[2]) { await enchReturnInputs(b, win); return 'xp'; }
  return 'ok';
}

async function enchApplyPlan(c, my, plan) {
  const b = c.bot;
  const anvil = b.findBlock({ matching: (bl) => !!bl && /anvil/.test(bl.name), maxDistance: 32 });
  if (!anvil) { logC(c, 'err', 'ما فيه سندان قريب. حطه قريب من الصناديق وأعد التشغيل'); return 'noanvil'; }
  const ok = await goTo(c, my, new goals.GoalNear(anvil.position.x, anvil.position.y, anvil.position.z, 2), 30000);
  if (!ok || c.token !== my) return 'fail';
  let win = null;
  let res = 'fail';
  try {
    win = await b.openAnvil(anvil);
    res = await anvilCombine(b, win, plan.tool, plan.book);
  } catch (e) {
    logC(c, 'err', 'خطأ السندان: ' + e.message);
  } finally {
    try { if (win) b.closeWindow(win); } catch (_) { /* تجاهل */ }
  }
  await sleep(200);
  return res;
}

async function enchWait(c, my, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end && c.token === my && c.bot) {
    c.progressAt = Date.now();
    await sleep(500);
  }
}

async function runEnchant(c) {
  const b = c.bot;
  const targets = (c.settings && c.settings.enchTargets) || [];
  if (!targets.length) { logC(c, 'err', 'ما فيه أغراض محفوظة. اختر تطويرات واضغط حفظ'); return; }
  if (!b || c.status !== 'connected') { logC(c, 'err', 'البوت غير متصل'); return; }
  const my = startTask(c, 'enchant', 'Enchant Manager (' + targets.length + ' أغراض)');
  c.progressAt = Date.now();
  logC(c, 'sys', 'بدأ Enchant Manager');
  const skip = new Set();
  let xpWaits = 0;
  try {
    await enchSortBooks(c, my);
    for (let round = 0; round < 80 && c.token === my && c.bot; round++) {
      c.progressAt = Date.now();
      if (enchEvaluate(c).allDone) { logC(c, 'sys', 'اكتمل كل التطوير المطلوب ✅'); break; }
      let plan = enchPlan(targets, b.inventory.items(), skip);
      if (!plan) {
        const fetched = await enchFetchWanted(c, my);
        if (c.token !== my) break;
        if (fetched) plan = enchPlan(targets, b.inventory.items(), skip);
      }
      if (!plan) plan = enchMergePlan(targets, b.inventory.items(), skip);
      if (!plan) { logC(c, 'sys', 'ما فيه كتب مناسبة لإكمال الباقي، أنتظر كتب جديدة'); break; }

      if (!b.experience || b.experience.level < 1) {
        logC(c, 'sys', 'XP غير كافي، أنتظر...');
        await enchWait(c, my, 5000);
        continue;
      }
      const res = await enchApplyPlan(c, my, plan);
      if (res === 'noanvil') break;
      if (c.token !== my) break;
      if (res === 'ok') {
        xpWaits = 0;
        logC(c, 'sys', plan.merge ? 'دمجت كتابين مطابقين ✅' : 'طوّرت ' + plan.tool.name + ' بكتاب ✅');
      } else if (res === 'xp') {
        xpWaits++;
        if (xpWaits > 12) { logC(c, 'err', 'XP ما كفى لمدة طويلة، أوقفت'); break; }
        logC(c, 'sys', 'XP ما يكفي للتطوير (مستوى ' + b.experience.level + ')، أنتظر...');
        await enchWait(c, my, 10000);
      } else {
        skip.add(enchKey(plan.tool, plan.book));
        logC(c, 'err', 'ما انطبق الكتاب على ' + plan.tool.name + ' (تعارض تعويذات؟)، أتخطاه');
      }
    }
    await enchSortBooks(c, my);
  } catch (e) {
    logC(c, 'err', 'خطأ Enchant Manager: ' + e.message);
  } finally {
    endTask(c, my);
    if (c.mode === 'idle') logC(c, 'sys', 'توقف Enchant Manager');
  }
}

function queueScan(fn) {
  const p = scanChain.then(() => sleep(120)).then(fn);
  scanChain = p.catch(() => {});
  return p;
}


// ---------------------------- Litematica / المخططات ----------------------------
// ترتيب البناء: طبقة طبقة من الأسفل، وداخل كل طبقة صفوف متعرجة (أقل مشياً)
function orderEntries(arr) {
  arr.sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
  let i = 0;
  while (i < arr.length) {
    let j = i;
    while (j < arr.length && arr[j].y === arr[i].y && arr[j].z === arr[i].z) j++;
    if (arr[i].z % 2 !== 0) {
      const seg = arr.slice(i, j).reverse();
      for (let k = i; k < j; k++) arr[k] = seg[k - i];
    }
    i = j;
  }
  return arr;
}

const AIR_RE = /^(air|cave_air|void_air|structure_void)$/;

function finishEntries(entries, name) {
  if (!entries.length) throw new Error('ما فيه بلوكات في الملف');
  let mx = Infinity, my = Infinity, mz = Infinity;
  for (const e of entries) { if (e.x < mx) mx = e.x; if (e.y < my) my = e.y; if (e.z < mz) mz = e.z; }
  for (const e of entries) { e.x -= mx; e.y -= my; e.z -= mz; }
  orderEntries(entries);
  return { name: name, entries: entries };
}

// "minecraft:oak_stairs[facing=north,half=bottom]" -> { name, props }
function parseStateString(str) {
  const m = /^([^\[]+)(?:\[(.*)\])?$/.exec(String(str));
  const name = m[1].replace('minecraft:', '');
  let props = null;
  if (m[2]) { props = {}; m[2].split(',').forEach((kv) => { const p = kv.split('='); props[p[0]] = p[1]; }); }
  return { name: name, props: props };
}

// ملفات structure الأصلية (.nbt)
function parseStructureNbt(r) {
  const pal = r.palette || (r.palettes && r.palettes[0]);
  if (!pal || !r.blocks) throw new Error('ملف structure غير مكتمل');
  const entries = [];
  for (const bl of r.blocks) {
    const st = pal[bl.state];
    if (!st) continue;
    const name = String(st.Name).replace('minecraft:', '');
    if (AIR_RE.test(name)) continue;
    entries.push({ x: bl.pos[0], y: bl.pos[1], z: bl.pos[2], name: name, props: st.Properties || null });
  }
  return finishEntries(entries, 'structure');
}

// ملفات Sponge (.schem) النسخة 2 و3
function parseSponge(r) {
  let W = r.Width, H = r.Height, L = r.Length, palObj = r.Palette, data = r.BlockData;
  if (r.Blocks && r.Blocks.Palette) { palObj = r.Blocks.Palette; data = r.Blocks.Data; }
  if (!palObj || !data || !W || !H || !L) throw new Error('ملف schem غير مكتمل');
  const inv = [];
  for (const k of Object.keys(palObj)) inv[palObj[k]] = parseStateString(k);
  const vals = [];
  let p = 0;
  while (p < data.length) {
    let v = 0, sh = 0, bt;
    do { bt = data[p++] & 0xff; v |= (bt & 0x7f) << sh; sh += 7; } while (bt & 0x80);
    vals.push(v);
  }
  const entries = [];
  for (let y = 0; y < H; y++) for (let z = 0; z < L; z++) for (let x = 0; x < W; x++) {
    const st = inv[vals[(y * L + z) * W + x]];
    if (!st || AIR_RE.test(st.name)) continue;
    entries.push({ x: x, y: y, z: z, name: st.name, props: st.props });
  }
  return finishEntries(entries, 'schem');
}

// يحدد الصيغة تلقائياً: litematic / structure nbt / sponge schem
function parseSchematic(buf) {
  let raw = buf;
  try { raw = zlib.gunzipSync(buf); } catch (_) { /* قد يكون غير مضغوط */ }
  const root = readNBT(raw);
  const r = root.Schematic || root;
  if (root.Regions) return parseLitematicRoot(root);
  if (r.blocks && (r.palette || r.palettes)) return parseStructureNbt(r);
  if ((r.Palette && r.BlockData) || (r.Blocks && r.Blocks.Palette)) return parseSponge(r);
  throw new Error('صيغة غير مدعومة. المدعوم: .litematic و .nbt (structure) و .schem (Sponge). ملفات .schematic القديمة غير مدعومة');
}

// ---------- من البلوك إلى العنصر المطلوب في الحقيبة ----------
const NO_ITEM = /^(air|cave_air|void_air|water|lava|fire|soul_fire|piston_head|moving_piston|bubble_column|nether_portal|end_portal|end_gateway|frosted_ice|tall_seagrass|kelp_plant|structure_void|light|barrier)$/;
const BLOCK_ITEM = { redstone_wire: 'redstone', wheat: 'wheat_seeds', carrots: 'carrot', potatoes: 'potato', beetroots: 'beetroot_seeds', sweet_berry_bush: 'sweet_berries', cocoa: 'cocoa_beans', bamboo_sapling: 'bamboo', tripwire: 'string', pumpkin_stem: 'pumpkin_seeds', melon_stem: 'melon_seeds', water_cauldron: 'cauldron', lava_cauldron: 'cauldron', powder_snow_cauldron: 'cauldron', kelp_plant: 'kelp', wall_torch: 'torch', cave_vines: 'glow_berries', cave_vines_plant: 'glow_berries' };

// يرجع { item, count } أو null إن كان البلوك لا يُبنى (جزء ثانٍ من باب/سرير...)
function itemFor(e) {
  let n = e.name;
  const p = e.props || {};
  if (NO_ITEM.test(n)) return null;
  if (p.half === 'upper' && /door|tall_grass|large_fern|lilac|rose_bush|peony|sunflower|tall_seagrass/.test(n)) return null;
  if (p.part === 'head' && /_bed$/.test(n)) return null;
  if (/^potted_/.test(n)) return { item: 'flower_pot', count: 1 };
  if (BLOCK_ITEM[n]) n = BLOCK_ITEM[n];
  n = n.replace(/^(.*)_wall_(torch|sign|hanging_sign|banner|head|skull|fan)$/, '$1_$2');
  if (p.type === 'double' && /_slab$/.test(n)) return { item: n, count: 2 };
  return { item: n, count: 1 };
}

function inventoryCount(b, name) {
  return b.inventory.items().filter((i) => i.name === name).reduce((a, i) => a + i.count, 0);
}

// المواد المطلوبة للمخطط. إن مُرّر c.bot يتجاهل البلوكات الموجودة فعلاً في العالم
function computeNeed(c, fromIdx, checkWorld) {
  const L = c.lite;
  const need = {};
  for (let i = fromIdx; i < L.view.length; i++) {
    const e = L.view[i];
    const info = itemFor(e);
    if (!info) continue;
    if (checkWorld && c.bot && L.origin) {
      const cur = c.bot.blockAt(new Vec3(L.origin.x + e.x, L.origin.y + e.y, L.origin.z + e.z));
      if (cur && cur.name === e.name) continue;
    }
    need[info.item] = (need[info.item] || 0) + info.count;
  }
  L.mats = need;
  return need;
}

function liteMaterials(c) {
  const L = c.lite;
  const b = c.bot;
  const out = Object.keys(L.mats || {}).filter((n) => L.mats[n] > 0).map((n) => ({
    name: n, need: L.mats[n], have: b && b.inventory ? inventoryCount(b, n) : 0
  }));
  out.sort((x, y) => y.need - x.need);
  return out.slice(0, 250);
}

function readNBT(buf) {
  let p = 0;
  const u8 = () => buf[p++];
  const i16 = () => { const v = buf.readInt16BE(p); p += 2; return v; };
  const u16 = () => { const v = buf.readUInt16BE(p); p += 2; return v; };
  const i32 = () => { const v = buf.readInt32BE(p); p += 4; return v; };
  const i64 = () => { const v = buf.readBigInt64BE(p); p += 8; return v; };
  const f32 = () => { const v = buf.readFloatBE(p); p += 4; return v; };
  const f64 = () => { const v = buf.readDoubleBE(p); p += 8; return v; };
  const str = () => { const n = u16(); const s = buf.toString('utf8', p, p + n); p += n; return s; };
  function payload(t) {
    switch (t) {
      case 1: return buf.readInt8(p++);
      case 2: return i16();
      case 3: return i32();
      case 4: return i64();
      case 5: return f32();
      case 6: return f64();
      case 7: { const n = i32(); const a = []; for (let k = 0; k < n; k++) a.push(buf.readInt8(p++)); return a; }
      case 8: return str();
      case 9: { const et = u8(); const n = i32(); const a = []; for (let k = 0; k < n; k++) a.push(payload(et)); return a; }
      case 10: {
        const o = {};
        for (;;) { const tt = u8(); if (tt === 0) break; const name = str(); o[name] = payload(tt); }
        return o;
      }
      case 11: { const n = i32(); const a = []; for (let k = 0; k < n; k++) a.push(i32()); return a; }
      case 12: { const n = i32(); const a = []; for (let k = 0; k < n; k++) a.push(i64()); return a; }
      default: throw new Error('نوع NBT غير معروف: ' + t);
    }
  }
  const rootType = u8();
  str();
  return payload(rootType);
}

// يحوّل ملف Litematica إلى قائمة بلوكات مرتبة من الأسفل للأعلى
function parseLitematicRoot(root) {
  const regions = root.Regions || {};
  const names = Object.keys(regions);
  if (!names.length) throw new Error('الملف ما فيه مناطق بناء');

  const entries = [];
  for (const rn of names) {
    const R = regions[rn];
    const sx = Math.abs(R.Size.x), sy = Math.abs(R.Size.y), sz = Math.abs(R.Size.z);
    const gx = Math.sign(R.Size.x) || 1, gy = Math.sign(R.Size.y) || 1, gz = Math.sign(R.Size.z) || 1;
    const pal = R.BlockStatePalette || [];
    if (!pal.length) throw new Error('جدول البلوكات فاضي');
    const bits = Math.max(2, Math.ceil(Math.log2(Math.max(2, pal.length))));
    const perLong = Math.floor(64 / bits);
    const vol = sx * sy * sz;
    const longs = R.BlockStates;
    if (!longs) throw new Error('بيانات البلوكات ناقصة');
    // Litematica الحديثة تكتب القيم متلاصقة عبر الـ long (spanning)، والقديمة بحشو لكل long
    const spanning = longs.length === Math.ceil((vol * bits) / 64);
    const padded = longs.length === Math.ceil(vol / perLong);
    if (!spanning && !padded) throw new Error('بيانات البلوكات ناقصة أو صيغة غير مدعومة');
    const mask = (1n << BigInt(bits)) - 1n;
    const B = BigInt(bits);
    const bx = R.Position.x, by = R.Position.y, bz = R.Position.z;

    for (let y = 0; y < sy; y++) {
      for (let z = 0; z < sz; z++) {
        for (let x = 0; x < sx; x++) {
          const i = (y * sz + z) * sx + x;
          let raw;
          if (spanning) {
            const o = BigInt(i) * B;
            const li = Number(o >> 6n);
            const sh = o & 63n;
            let v = BigInt.asUintN(64, longs[li]) >> sh;
            if (sh + B > 64n) v |= BigInt.asUintN(64, longs[li + 1]) << (64n - sh);
            raw = v;
          } else {
            const li = Math.floor(i / perLong);
            raw = BigInt.asUintN(64, longs[li]) >> BigInt((i % perLong) * bits);
          }
          const idx = Number(raw & mask);
          if (idx >= pal.length) throw new Error('فهرس بلوك خارج الجدول، صيغة غير مدعومة');
          const name = String(pal[idx].Name).replace('minecraft:', '');
          if (name === 'air' || name === 'cave_air' || name === 'void_air') continue;
          entries.push({ x: bx + x * gx, y: by + y * gy, z: bz + z * gz, name: name, props: pal[idx].Properties || null });
        }
      }
    }
  }
  if (!entries.length) throw new Error('ما فيه بلوكات في الملف');

  let mx = Infinity, my = Infinity, mz = Infinity;
  for (const e of entries) { if (e.x < mx) mx = e.x; if (e.y < my) my = e.y; if (e.z < mz) mz = e.z; }
  for (const e of entries) { e.x -= mx; e.y -= my; e.z -= mz; }
  orderEntries(entries);
  const meta = root.Metadata && root.Metadata.Name ? String(root.Metadata.Name) : names.join(', ');
  return { name: meta, entries: entries };
}


// ---------------------------- تدوير المخطط ----------------------------
// k خطوات 90° مع عقارب الساعة (من فوق): شرق ← جنوب ← غرب ← شمال
const ROT_NEXT = { north: 'east', east: 'south', south: 'west', west: 'north' };
const AXIS_SWAP = { x: 'z', z: 'x', y: 'y' };
function rotateEntries(entries, k) {
  k = ((k % 4) + 4) % 4;
  if (!k) return entries;
  const out = entries.map((e) => {
    let x = e.x, z = e.z;
    for (let i = 0; i < k; i++) { const nx = -z; z = x; x = nx; }
    let p = e.props;
    if (p) {
      p = Object.assign({}, p);
      for (let i = 0; i < k; i++) {
        if (p.facing && ROT_NEXT[p.facing]) p.facing = ROT_NEXT[p.facing];
        if (p.axis && AXIS_SWAP[p.axis]) p.axis = AXIS_SWAP[p.axis];
        if (p.rotation !== undefined && !isNaN(parseInt(p.rotation, 10))) p.rotation = String((parseInt(p.rotation, 10) + 4) % 16);
      }
    }
    return { x: x, y: e.y, z: z, name: e.name, props: p };
  });
  let mx = Infinity, mz = Infinity;
  for (const e of out) { if (e.x < mx) mx = e.x; if (e.z < mz) mz = e.z; }
  for (const e of out) { e.x -= mx; e.z -= mz; }
  orderEntries(out);
  return out;
}


function liteInfo(c) {
  const L = c.lite;
  if (!L) return { id: c.id, loaded: false };
  const mats = liteMaterials(c);
  return {
    id: c.id, loaded: true, name: L.name, total: L.entries.length, cursor: L.cursor || 0,
    done: L.done, skipped: L.skipped, wrong: L.wrong || 0, building: !!L.building, paused: !!L.paused,
    origin: L.origin, layer: L.layer || 0, layers: L.layers || 0, rot: L.rot || 0,
    materials: mats, missing: mats.filter((m) => m.have < m.need).map((m) => ({ name: m.name, missing: m.need - m.have }))
  };
}

function emitLite(c) { io.emit('lite', liteInfo(c)); }

const FACES = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]];
// yaw فانيلا: الجنوب 0، الغرب π/2، الشمال π، الشرق -π/2
const FACING_YAW = { south: 0, west: Math.PI / 2, north: Math.PI, east: -Math.PI / 2 };
const AXIS_FACES = { x: [[1, 0, 0], [-1, 0, 0]], y: [[0, 1, 0], [0, -1, 0]], z: [[0, 0, 1], [0, 0, -1]] };
// بلوكات اتجاهها عكس اتجاه نظر اللاعب عند وضعها
const INVERT_FACING = /^(observer|piston|sticky_piston|dispenser|dropper|chest|trapped_chest|ender_chest|furnace|blast_furnace|smoker|repeater|comparator|loom|stonecutter|grindstone|.*glazed_terracotta)$/;
const OPP_DIR = { north: 'south', south: 'north', east: 'west', west: 'east', up: 'down', down: 'up' };

function blockProps(bl) {
  try { if (bl && typeof bl.getProperties === 'function') return bl.getProperties() || {}; } catch (_) { /* تجاهل */ }
  return {};
}

// نتحقق من الخصائص التي نتحكم بها: الاتجاه، المحور، نصف الدرج، نوع البلاطة
function propsMatch(bl, want) {
  if (!want) return true;
  const have = blockProps(bl);
  for (const k of ['facing', 'axis', 'half', 'type']) {
    if (want[k] === undefined || have[k] === undefined) continue;
    if (k === 'half' && !/_stairs$|_trapdoor$/.test(bl.name)) continue;
    if (k === 'type' && !/_slab$/.test(bl.name)) continue;
    if (String(have[k]) !== String(want[k])) return false;
  }
  return true;
}

function lookFor(want, invert, flip) {
  if (!want || want.facing === undefined) return null;
  let f = want.facing;
  if (invert) f = OPP_DIR[f] || f;
  if (flip) f = OPP_DIR[f] || f;
  if (f === 'up') return { yaw: null, pitch: Math.PI / 2 };
  if (f === 'down') return { yaw: null, pitch: -Math.PI / 2 };
  if (FACING_YAW[f] === undefined) return null;
  return { yaw: FACING_YAW[f], pitch: 0 };
}

async function gotoNear(c, my, target) {
  const b = c.bot;
  if (b.entity.position.distanceTo(target) > 4.5) {
    await goToSmart(c, my, new goals.GoalNear(target.x, target.y, target.z, 4), 15000, { target: target });
  }
  return c.token === my && !!c.bot;
}

// يرجع: ok | wrong (اتجاه غير مطابق) | noref (لا يوجد بلوك مجاور للارتكاز) | nomat | skip | fail
async function placeOriented(c, my, target, e) {
  const b = c.bot;
  const info = itemFor(e);
  if (!info) return 'skip';
  const item = b.inventory.items().find((i) => i.name === info.item);
  if (!item) return 'nomat';
  const want = e.props || {};
  const invert = INVERT_FACING.test(e.name);
  const axisFaces = want.axis !== undefined && AXIS_FACES[want.axis] ? AXIS_FACES[want.axis] : null;
  const half = (want.half === 'top' || want.type === 'top') ? 'top' : ((want.half === 'bottom' || want.type === 'bottom') ? 'bottom' : undefined);
  if (!(await gotoNear(c, my, target))) return 'fail';

  for (let k = 0; k < 3; k++) {
    if (c.token !== my || !c.bot) return 'fail';
    const order = axisFaces ? axisFaces.concat(FACES) : FACES;
    let ref = null;
    let face = null;
    for (const f of order) {
      const r = b.blockAt(target.offset(f[0], f[1], f[2]));
      if (r && isSolid(r)) { ref = r; face = new Vec3(-f[0], -f[1], -f[2]); break; }
    }
    if (!ref) return 'noref';
    try {
      if (!b.heldItem || b.heldItem.name !== info.item) await b.equip(item, 'hand');
      // المحاولة الثانية بالاتجاه المعاكس (بعض البلوكات تأخذ اتجاه المقابل)
      const lk = lookFor(want, invert, k % 2 === 1);
      if (lk) await b.look(lk.yaw === null ? b.entity.yaw : lk.yaw, lk.pitch, true);
      await b.placeBlock(ref, face, { forceLook: 'ignore', half: half });
    } catch (err) {
      await sleep(150);
      continue;
    }
    await sleep(50);
    const got = b.blockAt(target);
    if (got && got.name === e.name) {
      if (propsMatch(got, want)) return 'ok';
      if (k < 2) { await digIfSolid(c, my, target); continue; }
      return 'wrong';
    }
  }
  const got = b.blockAt(target);
  return got && got.name === e.name ? 'wrong' : 'fail';
}

// البناء: طبقة طبقة، يتوقف عند نقص مادة، ويعيد المحاولة للبلوكات التي لا ارتكاز لها بعد انتهاء الطبقة
async function liteBuild(c, my) {
  const L = c.lite;
  const E = L.view;
  const b = c.bot;
  L.building = true;
  L.paused = false;
  emitLite(c);
  let i = L.cursor || 0;
  let layerY = E[i] ? E[i].y : 0;
  let deferred = [];
  const world = (e) => new Vec3(L.origin.x + e.x, L.origin.y + e.y, L.origin.z + e.z);
  const spend = (info) => { if (info && L.mats[info.item] !== undefined) L.mats[info.item] = Math.max(0, L.mats[info.item] - info.count); };

  const step = async (e, retry) => {
    const target = world(e);
    const cur = b.blockAt(target);
    if (cur && cur.name === e.name) {
      L.done++;
      if (!propsMatch(cur, e.props)) L.wrong = (L.wrong || 0) + 1;
      return 'done';
    }
    const info = itemFor(e);
    if (!info) { L.done++; return 'done'; }
    if (cur && isSolid(cur)) {
      L.skipped++;
      logC(c, 'err', 'يوجد بلوك آخر (' + cur.name + ') مكان ' + e.name + ' عند ' + target.x + ' ' + target.y + ' ' + target.z);
      return 'done';
    }
    if (inventoryCount(b, info.item) < 1) {
      L.paused = true;
      const miss = liteMaterials(c).filter((m) => m.have < m.need).slice(0, 6).map((m) => m.name + ' ×' + (m.need - m.have)).join('، ');
      const msg = '⏸️ توقفت مؤقتاً. ينقصني: ' + (miss || info.item) + ' — وفّرها وبكمل تلقائياً';
      logC(c, 'err', msg);
      emitLite(c);
      while (c.token === my && c.bot && inventoryCount(b, info.item) < 1) await sleep(2500);
      if (c.token !== my || !c.bot) return 'stop';
      L.paused = false;
      logC(c, 'sys', 'تم توفير المواد، أكمل البناء');
    }
    const fy = b.entity.position.floored().y;
    const dirsCheck = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0], [0, 1, 0]];
    const hasRef = dirsCheck.some((f) => { const r = b.blockAt(target.offset(f[0], f[1], f[2])); return r && isSolid(r); });
    if (target.y - fy >= 3 && !hasRef) {
      logC(c, 'sys', 'أصعد لمستوى ' + target.y + ' ببلوكات من الحقيبة');
      await pillarUp(c, my, Math.min(target.y - fy - 1, 40));
      if (c.token !== my) return 'stop';
    }
    const res = await placeOriented(c, my, target, e);
    if (res === 'ok') {
      L.done++; spend(info);
      if (e.props && e.props.type === 'double' && /_slab$/.test(e.name)) {
        try { await b.placeBlock(b.blockAt(target), new Vec3(0, 1, 0), { forceLook: 'ignore' }); } catch (_) { /* تجاهل */ }
      }
      return 'done';
    }
    if (res === 'wrong') {
      L.done++; L.wrong = (L.wrong || 0) + 1; spend(info);
      logC(c, 'err', 'اتجاه غير مطابق للمخطط: ' + e.name + ' عند ' + target.x + ' ' + target.y + ' ' + target.z);
      return 'done';
    }
    if (res === 'noref' && !retry) return 'noref';
    L.skipped++;
    logC(c, 'err', (res === 'noref' ? 'لا يوجد ارتكاز لـ ' : 'فشل بناء ') + e.name + ' عند ' + target.x + ' ' + target.y + ' ' + target.z);
    return 'done';
  };

  const flush = async () => {
    const list = deferred;
    deferred = [];
    for (const e of list) {
      if (c.token !== my || !c.bot) return;
      if ((await step(e, true)) === 'stop') return;
    }
  };

  try {
    for (; i < E.length; i++) {
      if (c.token !== my || !c.bot) break;
      const e = E[i];
      L.cursor = i;
      L.layer = e.y + 1;
      if (e.y !== layerY) { await flush(); layerY = e.y; }
      if (!(await calm(c, my))) break;
      const r = await step(e, false);
      if (r === 'noref') deferred.push(e);
      if (r === 'stop') break;
      if (i % 8 === 0) emitLite(c);
    }
    if (c.token === my && c.bot && i >= E.length) await flush();
  } finally {
    L.building = false;
    L.paused = false;
    if (c.token === my && c.scaffold && c.scaffold.length) {
      logC(c, 'sys', 'أشيل السقالات اللي حطيتها للصعود (' + c.scaffold.length + ')');
      for (const p of c.scaffold.slice().reverse()) {
        if (c.token !== my || !c.bot) break;
        try {
          await goTo(c, my, new goals.GoalNear(p.x, p.y, p.z, 3), 15000);
          await digIfSolid(c, my, p);
        } catch (_) { /* تجاهل */ }
      }
      c.scaffold = [];
    }
    if (c.token === my && i >= E.length) {
      L.cursor = E.length;
      logC(c, 'sys', 'انتهى البناء: تم ' + L.done + ' بلوك، تم تخطي ' + L.skipped);
    }
    emitLite(c);
  }
}

// ---------------------------- Socket.io ----------------------------
function getBot(id) { return fleet.get(id) || null; }

io.on('connection', (socket) => {
  const first = fleet.values().next().value;
  socket._sel = first ? first.id : null;
  socket.emit('init', {
    fleet: Array.from(fleet.values()).map(summary),
    logs: first ? first.logs : [],
    sel: socket._sel
  });


  socket.on('horizon:connect', async (payload) => {
    try {
      const data = await starlingAdapter.connect(payload && payload.address, payload && payload.username);
      socket.emit('horizon:result', { data: data });
    } catch (e) { socket.emit('horizon:result', { error: e.message }); }
  });
  socket.on('horizon:disconnect', async () => {
    try { socket.emit('horizon:result', { data: await starlingAdapter.disconnect() }); }
    catch (e) { socket.emit('horizon:result', { error: e.message }); }
  });
  socket.on('horizon:respawn', async () => {
    try { socket.emit('horizon:result', { data: await starlingAdapter.respawn() }); }
    catch (e) { socket.emit('horizon:result', { error: e.message }); }
  });
  socket.on('horizon:snapshot', async () => {
    try { socket.emit('horizon:result', { data: await starlingAdapter.snapshot() }); }
    catch (e) { socket.emit('horizon:result', { error: e.message }); }
  });
  socket.on('horizon:action', async (payload) => {
    try {
      if (!payload || typeof payload.action !== 'string') throw new Error('طلب Starling غير صالح');
      const data = await starlingAdapter.action(payload.action, payload.args || {});
      socket.emit('horizon:result', { data: data });
    } catch (e) { socket.emit('horizon:result', { error: e.message }); }
  });
  socket.on('horizon:status', async () => {
    try { socket.emit('horizon:result', { data: await horizonControl.status() }); }
    catch (e) { socket.emit('horizon:result', { error: e.message }); }
  });
  socket.on('horizon:state', async () => {
    try { socket.emit('horizon:result', { data: await horizonControl.state() }); }
    catch (e) { socket.emit('horizon:result', { error: e.message }); }
  });
  socket.on('horizon:command', async (command) => {
    try {
      if (typeof command !== 'string' || !command.trim() || command.length > 256) throw new Error('الأمر فارغ أو أطول من المسموح');
      const result = await horizonControl.request(command.trim());
      socket.emit('horizon:result', { data: result });
    } catch (e) { socket.emit('horizon:result', { error: e.message }); }
  });

  socket.on('select', (id) => {
    const c = getBot(id);
    if (!c) return;
    socket._sel = id;
    c.mapCache = null;
    socket.emit('logs', { id: id, logs: c.logs });
    socket.emit('lite', liteInfo(c));
  });

  socket.on('addBot', (cfg) => {
    cfg = cfg || {};
    const c = createCtl({ label: String(cfg.label || '').slice(0, 24) || undefined });
    c.cfg.host = String(cfg.host || '').trim() || c.cfg.host;
    c.cfg.port = parseInt(cfg.port, 10) || 25565;
    c.cfg.username = /^\w{1,16}$/.test(String(cfg.username || '')) ? cfg.username : c.cfg.username;
    c.cfg.owner = String(cfg.owner || '').trim();
    c.cfg.version = String(cfg.version || '').trim();
    saveData();
    socket._sel = c.id;
    socket.emit('selected', c.id);
  });

  socket.on('updateBot', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    const host = String(d.host || '').trim();
    const port = parseInt(d.port, 10);
    const username = String(d.username || '').trim();
    if (!host) { logC(c, 'err', 'يرجى إدخال عنوان السيرفر'); return; }
    if (!(port >= 1 && port <= 65535)) { logC(c, 'err', 'رقم المنفذ غير صحيح'); return; }
    if (!/^\w{1,16}$/.test(username)) { logC(c, 'err', 'اسم البوت يجب أن يكون إنجليزياً (حتى 16 حرفاً)'); return; }
    c.cfg = { host: host, port: port, username: username, version: String(d.version || '').trim(), owner: String(d.owner || '').trim(), owners: d.owners !== undefined ? parseOwners(d.owners) : (c.cfg.owners || []) };
    saveData();
    logC(c, 'sys', 'تم حفظ إعدادات الاتصال');
  });

  socket.on('removeBot', (id) => {
    const c = getBot(id);
    if (!c) return;
    stopBot(c);
    fleet.delete(id);
    saveData();
    const first = fleet.values().next().value;
    socket._sel = first ? first.id : null;
    socket.emit('selected', socket._sel);
  });

  socket.on('rename', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    const l = String(d.label || '').trim().slice(0, 24);
    if (l) { c.label = l; saveData(); }
  });

  socket.on('connectBot', (id) => {
    const c = getBot(id);
    if (!c) return;
    c.attempts = 0;
    c.manualStop = false;
    setStatus(c, 'connecting');
    queueStart(c); // الاتصال عبر قائمة انتظار حتى لا تضغط البوتات السيرفر
  });
  socket.on('disconnectBot', (id) => { const c = getBot(id); if (c) stopBot(c); });

  socket.on('cmd', (d) => {
    const c = d && getBot(d.id);
    if (!c || typeof d.name !== 'string') return;
    const args = Array.isArray(d.args) ? d.args.map((x) => String(x)).slice(0, 4) : [];
    runCmd(c, d.name, args, 'web');
  });

  socket.on('area:start', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    if (!c.bot || c.status !== 'connected') { logC(c, 'err', 'البوت غير متصل'); return; }
    const v = ['x1', 'y1', 'z1', 'x2', 'y2', 'z2'].map((k) => parseInt(d[k], 10));
    if (v.some((n) => isNaN(n))) { logC(c, 'err', 'أدخل الإحداثيات الستة X Y Z للنقطتين'); return; }
    const box = { x1: Math.min(v[0], v[3]), x2: Math.max(v[0], v[3]), y1: Math.min(v[1], v[4]), y2: Math.max(v[1], v[4]), z1: Math.min(v[2], v[5]), z2: Math.max(v[2], v[5]) };
    const total = (box.x2 - box.x1 + 1) * (box.y2 - box.y1 + 1) * (box.z2 - box.z1 + 1);
    if (total > AREA_MAX) { logC(c, 'err', 'المنطقة كبيرة (' + total + ')، الحد ' + AREA_MAX); return; }
    runArea(c, box, null).catch((e) => errorReport(c, 'خطأ المنطقة: ', e));
  });

  socket.on('area:stop', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    stopAll(c);
    logC(c, 'sys', 'أوقفت تكسير المنطقة (المهمة محفوظة للاستئناف)');
  });

  socket.on('ench:catalog', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    const kinds = {};
    for (const k of Object.keys(ENCH_KINDS)) kinds[k] = enchAllowed(c.bot, k);
    socket.emit('ench:catalog', { id: d.id, kinds: kinds });
  });

  socket.on('ench:save', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    c.settings.enchTargets = enchSanitize(c.bot, d.targets);
    saveData();
    socket.emit('ench:status', { id: d.id, status: enchStatus(c), targets: c.settings.enchTargets });
  });

  socket.on('ench:start', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    if (!c.bot || c.status !== 'connected') { logC(c, 'err', 'البوت غير متصل'); return; }
    runEnchant(c).catch((e) => errorReport(c, 'خطأ Enchant: ', e));
  });

  socket.on('ench:stop', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    stopAll(c);
    logC(c, 'sys', 'أوقفت Enchant Manager');
  });

  socket.on('ench:status', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    socket.emit('ench:status', { id: d.id, status: enchStatus(c), targets: (c.settings && c.settings.enchTargets) || [] });
  });

  socket.on('ores:get', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    socket.emit('ores', { id: d.id, list: c.settings.oreFilter || [] });
  });

  socket.on('ores:set', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    const list = Array.isArray(d.list) ? d.list : [];
    c.settings.oreFilter = list.map((x) => String(x)).filter((x) => /^[a-z_]{2,60}$/.test(x)).slice(0, 60);
    saveData();
    socket.emit('ores', { id: d.id, list: c.settings.oreFilter });
  });

  socket.on('recover:list', () => { socket.emit('recover', recoverList()); });

  socket.on('recover:resume', (d) => {
    const c = d && getBot(d.id);
    const t = savedTasks[d && d.id];
    if (!t) return;
    if (!c || !c.bot || c.status !== 'connected') { if (c) logC(c, 'err', 'شغّل البوت أولاً ثم اضغط Resume'); return; }
    runArea(c, t.box, t).catch((e) => errorReport(c, 'فشل الاستئناف: ', e));
  });

  socket.on('recover:cancel', (d) => {
    if (d && savedTasks[d.id]) { delete savedTasks[d.id]; saveTasks(); }
    socket.emit('recover', recoverList());
  });

  socket.on('qcmd', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    const text = String(d.text || '').trim();
    if (!c.bot || c.status !== 'connected') { emitQres(c, false, text, 'البوت غير متصل'); return; }
    if (!text.startsWith('/') || text.indexOf('\n') !== -1 || text.length > 250) { emitQres(c, false, text, 'أمر غير صالح'); return; }
    try {
      c.bot.chat(text);
      const m = /^\/sethome\s+(\S+)/.exec(text);
      if (m) {
        c.settings.homeNames = Array.from(new Set((c.settings.homeNames || []).concat([m[1]])));
        saveData();
      }
      logC(c, 'sys', 'أرسلت: ' + text);
      emitQres(c, true, text, '');
    } catch (e) {
      emitQres(c, false, text, e.message);
    }
  });

  socket.on('qplayers', (d) => {
    const c = d && getBot(d.id);
    if (!c || !c.bot) return;
    const list = Object.keys(c.bot.players || {}).filter((n) => n !== c.bot.username);
    socket.emit('qplayers', { id: c.id, list: list });
    const homes = (c.settings.homeNames || []).slice();
    if (c.home) homes.unshift(BOT_HOME_LABEL);
    socket.emit('qhomes', { id: c.id, list: homes });
    socket.emit('qtpl', { id: c.id, tpl: Object.assign({}, QTPL_DEFAULT, c.settings.qtpl || {}) });
  });

  socket.on('qtpl', (d) => {
    const c = d && getBot(d.id);
    if (!c || !d.tpl) return;
    c.settings.qtpl = Object.assign({}, QTPL_DEFAULT, c.settings.qtpl || {});
    Object.keys(QTPL_DEFAULT).forEach((k) => { if (typeof d.tpl[k] === 'string' && d.tpl[k].trim()) c.settings.qtpl[k] = d.tpl[k].trim().slice(0, 120); });
    saveData();
    socket.emit('qtpl', { id: c.id, tpl: Object.assign({}, QTPL_DEFAULT, c.settings.qtpl) });
  });

  socket.on('chat', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    if (!c.bot || c.status !== 'connected') { logC(c, 'err', 'البوت غير متصل'); return; }
    const t = String(d.text || '').slice(0, 256);
    if (!t.trim()) return;
    try { c.bot.chat(t); logC(c, 'me', t); } catch (e) { logC(c, 'err', 'تعذر إرسال الرسالة: ' + e.message); }
  });

  socket.on('inv', async (d) => {
    const c = d && getBot(d.id);
    if (!c || !c.bot || c.status !== 'connected') return;
    const b = c.bot;
    try {
      const items = b.inventory.items().filter((i) => i.name === d.name);
      if (!items.length) return;
      if (d.action === 'toss') {
        const total = items.reduce((s, i) => s + i.count, 0);
        const cnt = d.all ? total : Math.min(total, Math.max(1, parseInt(d.count, 10) || 1));
        await b.toss(items[0].type, null, cnt);
        logC(c, 'sys', 'تم رمي ' + cnt + ' × ' + d.name);
      } else if (d.action === 'equip') {
        let dest = 'hand';
        if (/_helmet$/.test(d.name)) dest = 'head';
        else if (/_chestplate$/.test(d.name)) dest = 'torso';
        else if (/_leggings$/.test(d.name)) dest = 'legs';
        else if (/_boots$/.test(d.name)) dest = 'feet';
        else if (d.name === 'shield') dest = 'off-hand';
        await b.equip(items[0], dest);
        logC(c, 'sys', 'تم تجهيز: ' + d.name);
      }
    } catch (e) { logC(c, 'err', 'فشل العملية: ' + e.message); }
  });

  socket.on('ctl', (d) => {
    const c = d && getBot(d.id);
    if (c) ctlInput(c, String(d.dir), !!d.on);
  });

  socket.on('look', (d) => {
    const c = d && getBot(d.id);
    if (!c || !c.bot || !c.bot.entity || c.status !== 'connected') return;
    const b = c.bot;
    const step = 0.5;
    let yaw = b.entity.yaw;
    let pitch = b.entity.pitch;
    if (d.dir === 'left') yaw += step;
    else if (d.dir === 'right') yaw -= step;
    else if (d.dir === 'up') pitch = Math.min(1.5, pitch + 0.3);
    else if (d.dir === 'down') pitch = Math.max(-1.5, pitch - 0.3);
    b.look(yaw, pitch, true);
  });

  socket.on('setting', (d) => {
    const c = d && getBot(d.id);
    if (!c || typeof d.key !== 'string') return;
    if (!Object.prototype.hasOwnProperty.call(DEFAULTS, d.key)) return;
    c.settings[d.key] = !!d.value;
    if (d.key === 'autoReconnect' && !c.settings.autoReconnect && c.reconnectTimer) {
      clearTimeout(c.reconnectTimer);
      c.reconnectTimer = null;
      setStatus(c, 'disconnected');
    }
    saveData();
  });

  socket.on('snap', (id) => {
    const c = getBot(id);
    if (!c || !c.bot || !c.bot.entity || c.status !== 'connected') return;
    const b = c.bot;
    let front = '';
    try { const bl = b.blockAtCursor(6); if (bl) front = bl.name; } catch (_) { /* تجاهل */ }
    socket.emit('snap', {
      id: id, t: Date.now(), map: buildMap(c, 24), yaw: b.entity.yaw, pitch: b.entity.pitch,
      front: front, ents: entitiesRel(b), pos: summary(c).pos
    });
  });

  socket.on('catalog', (id) => {
    const c = getBot(id);
    if (!c || !c.bot || c.status !== 'connected' || !c.bot.registry) return;
    try {
      if (!c.catalogFor || c.catalogFor !== c.bot) { c.catalog = buildCatalog(c.bot); c.catalogFor = c.bot; }
      socket.emit('catalog', { id: id, items: c.catalog });
    } catch (e) { logC(c, 'err', 'تعذر بناء قائمة البلوكات: ' + e.message); }
  });

  socket.on('gather', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    if (!c.bot || c.status !== 'connected' || !c.bot.entity) { logC(c, 'err', 'البوت غير متصل'); return; }
    const name = String(d.name || '');
    if (!c.bot.registry.blocksByName[name]) { logC(c, 'err', 'بلوك غير معروف: ' + name); return; }
    const qty = Math.max(1, Math.min(2000, parseInt(d.qty, 10) || 16));
    const chunks = Math.max(1, Math.min(64, parseInt(d.chunks, 10) || 40));
    gatherTask(c, name, qty, chunks, d.explore !== false).catch((e) => errorReport(c, 'خطأ في المهمة: ', e));
  });

  socket.on('resumeGather', (id) => {
    const c = getBot(id);
    if (!c || !c.gather) return;
    if (!c.bot || c.status !== 'connected' || !c.bot.entity) { logC(c, 'err', 'البوت غير متصل'); return; }
    const g = c.gather;
    if (g.got >= g.qty) { logC(c, 'sys', 'المهمة السابقة مكتملة'); return; }
    if (!c.bot.registry.blocksByName[g.name]) { logC(c, 'err', 'بلوك غير معروف: ' + g.name); return; }
    gatherTask(c, g.name, g.qty, g.chunks || 40, g.explore !== false, g.got).catch((e) => errorReport(c, 'خطأ في المهمة: ', e));
  });

  // ----- Litematica -----
  socket.on('lite:upload', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    if (c.lite && c.lite.building) { logC(c, 'err', 'أوقف البناء أولاً قبل تغيير المخطط'); return; }
    try {
      const buf = Buffer.from(String(d.data || ''), 'base64');
      if (buf.length > 12 * 1024 * 1024) throw new Error('الملف كبير (الحد 12 ميجا)');
      const P = parseSchematic(buf);
      let maxY = 0;
      for (const e of P.entries) if (e.y > maxY) maxY = e.y;
      c.lite = {
        name: String(d.name || P.name || 'مخطط').slice(0, 60), entries: P.entries, view: rotateEntries(P.entries, 0),
        layers: maxY + 1, layer: 0, origin: null, rot: 0, cursor: 0, done: 0, skipped: 0, wrong: 0,
        building: false, paused: false, mats: {}
      };
      computeNeed(c, 0, false);
      logC(c, 'sys', 'تم تحليل المخطط: ' + c.lite.name + ' (' + P.entries.length + ' بلوك، ' + c.lite.layers + ' طبقة)');
    } catch (e) {
      c.lite = null;
      logC(c, 'err', 'فشل تحليل الملف: ' + e.message);
    }
    emitLite(c);
  });

  const liteArgs = (c, d) => {
    if (!c.lite) { logC(c, 'err', 'ارفع ملف المخطط أولاً'); return null; }
    if (!c.bot || c.status !== 'connected') { logC(c, 'err', 'البوت غير متصل'); return null; }
    const x = parseInt(d.x, 10), y = parseInt(d.y, 10), z = parseInt(d.z, 10);
    if ([x, y, z].some(isNaN)) { logC(c, 'err', 'أدخل إحداثيات البناء X Y Z'); return null; }
    return { x: x, y: y, z: z, rot: ((parseInt(d.rot, 10) || 0) % 4 + 4) % 4 };
  };

  socket.on('lite:check', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    const a = liteArgs(c, d);
    if (!a) return;
    const L = c.lite;
    L.origin = { x: a.x, y: a.y, z: a.z };
    L.rot = a.rot;
    L.view = rotateEntries(L.entries, L.rot);
    computeNeed(c, 0, true);
    const unknown = Object.keys(L.mats).filter((n) => !c.bot.registry.itemsByName[n]);
    if (unknown.length) logC(c, 'err', 'عناصر غير معروفة في هذا الإصدار (قد لا تُبنى): ' + unknown.slice(0, 8).join('، '));
    const miss = liteMaterials(c).filter((m) => m.have < m.need);
    logC(c, 'sys', 'فحص الموارد: ' + (miss.length ? miss.slice(0, 12).map((m) => m.name + ' ×' + (m.need - m.have)).join('، ') : 'كل المواد متوفرة'));
    emitLite(c);
  });

  socket.on('lite:build', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    const a = liteArgs(c, d);
    if (!a) return;
    const L = c.lite;
    if (L.building) { logC(c, 'err', 'البناء يعمل حالياً'); return; }
    if (L.cursor >= L.entries.length || L.rot !== a.rot || !L.origin || L.origin.x !== a.x || L.origin.y !== a.y || L.origin.z !== a.z) {
      L.cursor = 0; L.done = 0; L.skipped = 0; L.wrong = 0;
    }
    L.rot = a.rot;
    L.view = rotateEntries(L.entries, L.rot);
    L.origin = { x: a.x, y: a.y, z: a.z };
    computeNeed(c, L.cursor, true);
    const my = startTask(c, 'build', 'بناء ' + L.name);
    liteBuild(c, my)
      .catch((e) => errorReport(c, 'توقف البناء: ', e))
      .finally(() => endTask(c, my));
  });

  socket.on('lite:stop', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    stopAll(c);
    logC(c, 'sys', 'أوقفت البناء والمهام (يمكنك الاستكمال لاحقاً)');
    setTimeout(() => emitLite(c), 300);
  });

  socket.on('viewerClose', (id) => {
    const c = getBot(id);
    if (c && c.viewerBot) closeViewer(c, c.viewerBot);
  });

  socket.on('viewer', (id) => {
    const c = getBot(id);
    if (!c) return;
    if (!viewerLib) { logC(c, 'err', 'الكاميرا الحية تحتاج تثبيت prismarine-viewer'); return; }
    if (!c.bot || c.status !== 'connected') { logC(c, 'err', 'البوت غير متصل'); return; }
    try {
      if (c.viewerBot !== c.bot) {
        if (!c.viewerPort) c.viewerPort = viewerPortSeq++;
        viewerLib(c.bot, { port: c.viewerPort, firstPerson: true, viewDistance: 4 });
        c.viewerBot = c.bot;
        logC(c, 'sys', 'تم تشغيل الكاميرا الحية على المنفذ ' + c.viewerPort);
      }
      socket.emit('viewer', { id: id, port: c.viewerPort });
    } catch (e) { logC(c, 'err', 'تعذر تشغيل الكاميرا: ' + e.message); }
  });

  socket.on('getPath', (id) => {
    const c = getBot(id);
    if (!c) return;
    const pts = c.path;
    const step = Math.max(1, Math.ceil(pts.length / 600));
    const out = [];
    for (let i = 0; i < pts.length; i += step) out.push([pts[i].x, pts[i].z, pts[i].t]);
    if (pts.length) { const l = pts[pts.length - 1]; out.push([l.x, l.z, l.t]); }
    socket.emit('path', { id: id, pts: out });
  });

  socket.on('addSched', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    const allowed = ['wood', 'mine', 'follow', 'sort', 'stop', 'bridge', 'armor'];
    if (allowed.indexOf(d.cmd) === -1) return;
    const every = Math.max(1, Math.min(1440, parseInt(d.every, 10) || 60));
    const args = Array.isArray(d.args) ? d.args.map((x) => String(x)).filter(Boolean).slice(0, 3) : [];
    c.schedule.push({ sid: 's' + Date.now(), cmd: d.cmd, args: args, every: every, next: Date.now() + every * 60000 });
    saveData();
  });

  socket.on('delSched', (d) => {
    const c = d && getBot(d.id);
    if (!c) return;
    c.schedule = c.schedule.filter((s) => s.sid !== d.sid);
    saveData();
  });
});

// ---------------------------- حماية وتشغيل ----------------------------
process.on('uncaughtException', (e) => { console.error('uncaughtException:', e && e.message ? e.message : e); });
process.on('unhandledRejection', (e) => { console.error('unhandledRejection:', e && e.message ? e.message : e); });
process.on('SIGINT', () => {
  for (const c of fleet.values()) { c.manualStop = true; discardBot(c); }
  process.exit(0);
});
server.on('error', (e) => { console.error('تعذر تشغيل السيرفر:', e.message); process.exit(1); });

loadData();
if (fleet.size === 0) {
  const c = createCtl({
    cfg: {
      host: process.env.MC_HOST || 'localhost',
      port: parseInt(process.env.MC_PORT || '25565', 10),
      username: process.env.MC_USER || 'MineBot',
      version: process.env.MC_VERSION || '',
      owner: process.env.MC_OWNER || ''
    }
  });
  if (process.env.MC_HOST) { c.manualStop = false; setTimeout(() => queueStart(c), 500); }
}

loadTasks();
server.listen(WEB.port, WEB.host, () => {
  console.log('لوحة التحكم تعمل على: http://' + WEB.host + ':' + WEB.port);
  console.log('كلمة السر: ' + DASH_PASS + '   (غيّرها عبر DASH_PASS أو الملف ' + PASS_FILE + ')');
});

/*HTML_START
<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Horizon Control</title>
<style>
:root { --bg:#0b0f14; --bg2:#10161d; --card:#151c25; --card2:#1c2530; --text:#e9eef4; --muted:#8795a5; --ok:#35d07f; --bad:#ff5a5f; --warn:#ffb020; --accent:#5aa2ff; --accent2:#7c5cff; --line:#263241; }
* { box-sizing:border-box; -webkit-tap-highlight-color:transparent; }
body { margin:0; background:radial-gradient(1200px 600px at 80% -10%, #16233a 0%, var(--bg) 60%); color:var(--text); font-family:system-ui,"Segoe UI",Tahoma,sans-serif; font-size:15px; min-height:100vh; }
header { display:flex; align-items:center; justify-content:space-between; padding:10px 14px; background:rgba(16,22,29,.92); backdrop-filter:blur(8px); border-bottom:1px solid var(--line); position:sticky; top:0; z-index:10; }
header h1 { margin:0; font-size:16px; letter-spacing:.2px; }
header a { color:var(--muted); font-size:12px; text-decoration:none; }
main { padding:10px; max-width:1000px; margin:0 auto; display:grid; gap:10px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:16px; padding:12px; }
.card h2 { margin:0 0 10px; font-size:13px; color:var(--muted); font-weight:600; }
.grid2 { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
.grid3 { display:grid; grid-template-columns:repeat(3,1fr); gap:8px; }
.grid4 { display:grid; grid-template-columns:repeat(4,1fr); gap:8px; }
label { display:block; font-size:12px; color:var(--muted); margin-bottom:3px; }
input[type=text], input[type=number], input[type=password], select { width:100%; padding:10px; border-radius:10px; border:1px solid var(--line); background:var(--card2); color:var(--text); font-size:14px; outline:none; }
input:focus, select:focus { border-color:var(--accent); }
button { padding:10px 6px; border-radius:11px; background:var(--card2); color:var(--text); font-size:13px; cursor:pointer; border:1px solid var(--line); touch-action:manipulation; font-family:inherit; }
button:active { transform:scale(.97); }
button.primary { background:linear-gradient(135deg,var(--accent),var(--accent2)); border-color:transparent; color:#fff; font-weight:600; }
button.danger { background:rgba(255,90,95,.14); border-color:rgba(255,90,95,.5); color:var(--bad); }
button.small { padding:5px 9px; font-size:12px; }
.badge { padding:3px 10px; border-radius:20px; font-size:11px; font-weight:700; background:var(--card2); white-space:nowrap; }
.badge.ok { background:rgba(53,208,127,.15); color:var(--ok); }
.badge.bad { background:rgba(255,90,95,.15); color:var(--bad); }
.badge.warn { background:rgba(255,176,32,.15); color:var(--warn); }
.cards { display:flex; gap:8px; overflow-x:auto; padding-bottom:4px; }
.bcard { flex:0 0 158px; background:var(--card2); border:2px solid var(--line); border-radius:14px; padding:8px; cursor:pointer; }
.bcard.sel { border-color:var(--accent); box-shadow:0 0 0 3px rgba(90,162,255,.12); }
.bcard .top { display:flex; align-items:center; gap:8px; }
.bcard .nm { font-weight:700; font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.bcard .sub { font-size:11px; color:var(--muted); margin-top:5px; min-height:14px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.addcard { flex:0 0 80px; display:flex; align-items:center; justify-content:center; font-size:26px; color:var(--muted); background:var(--card2); border:2px dashed var(--line); border-radius:14px; cursor:pointer; }
.mini { height:5px; background:#0c1117; border-radius:4px; overflow:hidden; margin-top:4px; }
.mini i { display:block; height:100%; transition:width .4s; }
.mini.hp i { background:var(--bad); } .mini.fd i { background:var(--warn); } .mini.pg i { background:var(--accent); }
.pix { image-rendering:pixelated; width:40px; height:40px; flex:0 0 40px; }
.pix.big { width:60px; height:60px; flex-basis:60px; }
.m-idle { animation:bob 2s ease-in-out infinite; }
.m-mining, .m-digging, .m-wood, .m-build { animation:shake .35s linear infinite; }
.m-fighting { animation:jab .4s ease-in-out infinite; }
.m-retreat, .m-forward, .m-manual, .m-follow, .m-come, .m-bridge, .m-escape { animation:run .5s ease-in-out infinite; }
.m-shelter { animation:bob 3s ease-in-out infinite; filter:brightness(.8); }
.m-off { filter:grayscale(1) brightness(.6); }
@keyframes bob { 0%,100%{transform:translateY(0)} 50%{transform:translateY(-3px)} }
@keyframes shake { 0%,100%{transform:rotate(-6deg)} 50%{transform:rotate(6deg)} }
@keyframes jab { 0%,100%{transform:translateX(0)} 50%{transform:translateX(-5px) scale(1.06)} }
@keyframes run { 0%,100%{transform:translateY(0) rotate(-4deg)} 50%{transform:translateY(-4px) rotate(4deg)} }
.tabs { display:flex; gap:6px; overflow-x:auto; padding:2px 0 8px; }
.tabs button { flex:0 0 auto; padding:9px 14px; border-radius:20px; }
.tabs button.on { background:linear-gradient(135deg,var(--accent),var(--accent2)); border-color:transparent; color:#fff; font-weight:600; }
.tab { display:none; gap:10px; }
.tab.on { display:grid; }
.stat { background:var(--card2); border-radius:12px; padding:9px; }
.stat .k { font-size:11px; color:var(--muted); }
.stat .v { font-size:15px; font-weight:700; margin-top:2px; direction:ltr; text-align:right; }
.bar { height:8px; background:#0c1117; border-radius:6px; overflow:hidden; margin-top:6px; }
.bar i { display:block; height:100%; width:0; transition:width .4s; }
.bar.hp i { background:var(--bad); } .bar.fd i { background:var(--warn); } .bar.pg i { background:linear-gradient(90deg,var(--accent),var(--accent2)); }
canvas.map { width:100%; max-width:480px; aspect-ratio:1/1; background:#070a0e; border-radius:12px; image-rendering:pixelated; display:block; margin:0 auto; }
.toggles { display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-top:10px; }
.toggles label { display:flex; align-items:center; gap:7px; font-size:13px; color:var(--text); margin:0; background:var(--card2); padding:8px 10px; border-radius:10px; }
#chat { height:340px; overflow-y:auto; background:#070a0e; border-radius:12px; padding:8px; font-size:13px; line-height:1.7; }
#chat div { word-break:break-word; }
#chat .t { color:var(--muted); font-size:11px; margin-left:6px; }
#chat .sys { color:var(--accent); } #chat .err { color:var(--bad); } #chat .me { color:var(--ok); } #chat .alert { color:var(--warn); font-weight:bold; }
.row { display:flex; gap:8px; margin-top:8px; }
.row input { flex:1; }
.joy { display:grid; grid-template-columns:repeat(3,68px); grid-template-rows:repeat(3,58px); gap:6px; justify-content:center; margin:6px auto; }
.joy button { font-size:22px; padding:0; user-select:none; -webkit-user-select:none; }
.inv { display:grid; grid-template-columns:repeat(auto-fill,minmax(150px,1fr)); gap:6px; }
.item { background:var(--card2); border-radius:10px; padding:8px; font-size:12px; }
.item b { display:block; margin-bottom:5px; word-break:break-all; }
.item .acts { display:flex; gap:4px; flex-wrap:wrap; }
.hint { font-size:11px; color:var(--muted); margin-top:6px; }
.chips { display:flex; gap:6px; overflow-x:auto; padding:8px 0; }
.chip { flex:0 0 auto; padding:6px 12px; border-radius:18px; font-size:12px; }
.chip.on { background:var(--accent); border-color:var(--accent); color:#fff; }
.resgrid { display:grid; grid-template-columns:repeat(auto-fill,minmax(104px,1fr)); gap:8px; max-height:430px; overflow-y:auto; padding:2px; }
.res { display:flex; flex-direction:column; align-items:center; text-align:center; gap:3px; padding:10px 5px; line-height:1.3; border-radius:14px; }
.res .ic { font-size:30px; line-height:1.1; }
.res .nm { font-size:12px; font-weight:600; }
.res small { display:block; color:var(--muted); font-size:10px; direction:ltr; word-break:break-all; }
.res.on { border-color:var(--accent); background:rgba(90,162,255,.15); }
.near { display:grid; gap:4px; margin-top:8px; }
.near div { display:flex; justify-content:space-between; background:var(--card2); border-radius:8px; padding:6px 9px; font-size:12px; direction:ltr; }
.snaps { display:flex; gap:6px; overflow-x:auto; margin-top:8px; }
.snaps canvas { width:120px; height:120px; border-radius:8px; flex:0 0 auto; }
#toast { position:fixed; top:56px; right:10px; left:10px; z-index:20; display:grid; gap:6px; pointer-events:none; }
#toast div { background:rgba(255,176,32,.97); color:#111; padding:10px 12px; border-radius:12px; font-weight:700; font-size:13px; }
.sch { display:flex; justify-content:space-between; align-items:center; background:var(--card2); border-radius:10px; padding:7px 9px; margin-top:6px; font-size:13px; }
.off { display:none !important; }
:root { --shadow:0 6px 24px rgba(0,0,0,.35); --radius:18px; --glow:0 0 0 3px rgba(90,162,255,.15); }
body { background:radial-gradient(1100px 520px at 85% -12%, #1a2b4a 0%, transparent 60%), radial-gradient(900px 500px at -10% 110%, #1d1636 0%, transparent 55%), var(--bg); line-height:1.5; }
header { padding:12px 16px; background:linear-gradient(180deg, rgba(21,28,37,.96), rgba(16,22,29,.9)); box-shadow:0 4px 18px rgba(0,0,0,.3); }
header h1 { font-size:17px; font-weight:700; background:linear-gradient(90deg,#9cc8ff,#b9a6ff); -webkit-background-clip:text; background-clip:text; color:transparent; }
main { padding:14px; gap:14px; }
.card { background:linear-gradient(180deg, var(--card) 0%, #121922 100%); border:1px solid var(--line); border-radius:var(--radius); padding:16px; box-shadow:var(--shadow); transition:border-color .2s, box-shadow .2s; }
.card:hover { border-color:#2f3d50; }
.card h2 { font-size:14px; color:#c3cfdc; font-weight:700; margin:0 0 12px; display:flex; align-items:center; gap:6px; }
.grid2, .grid3, .grid4 { gap:10px; }
label { font-size:12.5px; color:var(--muted); margin-bottom:5px; }
input[type=text], input[type=number], input[type=password], select { padding:11px 12px; border-radius:12px; background:#0f151d; border:1px solid #2a3749; transition:border-color .2s, box-shadow .2s; }
input:focus, select:focus { border-color:var(--accent); box-shadow:var(--glow); }
button { padding:11px 8px; border-radius:13px; background:linear-gradient(180deg,#1f2a38,#18212c); border:1px solid #2b3a4e; box-shadow:0 2px 6px rgba(0,0,0,.25); transition:transform .12s, filter .2s, border-color .2s; font-weight:500; }
button:hover { filter:brightness(1.12); border-color:#3a4d66; }
button:active { transform:scale(.97); }
button.primary { background:linear-gradient(135deg,#5aa2ff,#7c5cff); box-shadow:0 6px 18px rgba(90,162,255,.28); }
button.primary:hover { filter:brightness(1.08); }
button.danger { background:linear-gradient(180deg,rgba(255,90,95,.2),rgba(255,90,95,.1)); box-shadow:none; }
button.small { padding:6px 10px; border-radius:10px; font-size:12px; }
.badge { padding:4px 11px; border-radius:999px; font-size:11.5px; letter-spacing:.2px; }
.cards { gap:10px; padding-bottom:6px; }
.bcard { flex:0 0 170px; background:linear-gradient(180deg,#1d2733,#16202b); border:1px solid #2b3a4e; border-radius:16px; padding:10px; box-shadow:0 4px 14px rgba(0,0,0,.25); transition:transform .15s, border-color .2s; }
.bcard:hover { transform:translateY(-2px); border-color:#3a4d66; }
.bcard.sel { border-color:var(--accent); box-shadow:0 0 0 3px rgba(90,162,255,.15), 0 8px 22px rgba(90,162,255,.15); }
.hint { font-size:12px; color:var(--muted); margin-top:8px; line-height:1.6; }
@media (max-width:640px) {
  main { padding:8px; gap:10px; }
  .card { padding:12px; border-radius:16px; }
  .grid3, .grid4 { grid-template-columns:repeat(2,1fr); }
  .bcard { flex:0 0 150px; }
  header h1 { font-size:15px; }
}
:root { --gap:16px; --pad:18px; }
main { max-width:720px; gap:var(--gap); padding:16px 14px 110px; }
.card { padding:var(--pad); border-radius:20px; }
.card .card { background:rgba(255,255,255,.02); border:1px solid #223042; box-shadow:none; padding:14px; border-radius:14px; }
.card h2 { font-size:15px; margin:0 0 14px; cursor:pointer; user-select:none; display:flex; justify-content:space-between; align-items:center; }
.card h2::after { content:'v'; color:var(--muted); font-size:12px; transition:transform .2s; }
.card.folded h2::after { transform:rotate(-90deg); }
.card.folded > :not(h2) { display:none !important; }
.grid2, .grid3, .grid4 { grid-template-columns:1fr; gap:12px; }
.grid2 > *, .grid3 > *, .grid4 > * { min-width:0; }
.tab { gap:var(--gap); }
label { font-size:13px; margin-bottom:6px; }
input[type=text], input[type=number], input[type=password], select { padding:13px 14px; font-size:15px; }
button { min-height:44px; font-size:14px; padding:10px 12px; }
button.small { min-height:34px; }
.hint { font-size:12.5px; line-height:1.7; }
.oregrid { display:grid; grid-template-columns:repeat(auto-fill,minmax(96px,1fr)); gap:10px; margin-top:10px; }
.orec { display:flex; flex-direction:column; align-items:center; gap:6px; padding:10px 6px; border-radius:14px; background:var(--card2); border:2px solid #2b3a4e; cursor:pointer; font-size:13px; }
.orec img { width:56px; height:56px; image-rendering:pixelated; }
.orec.on { border-color:var(--accent); background:rgba(90,162,255,.15); }
.tg { display:block; margin-top:4px; font-size:10px; padding:2px 6px; border-radius:8px; background:rgba(255,255,255,.06); color:var(--muted); }
.tg.on { background:rgba(53,208,127,.18); color:var(--ok); }
.res img, .item img { width:36px; height:36px; image-rendering:pixelated; }

.item, .stat, .sch { padding:12px; }
#chat { height:52vh; min-height:260px; }
.inv { grid-template-columns:repeat(auto-fill,minmax(170px,1fr)); gap:10px; }
.resgrid { grid-template-columns:repeat(auto-fill,minmax(120px,1fr)); }
.tabs { position:fixed; left:0; right:0; bottom:0; z-index:40; margin:0; padding:8px 10px calc(8px + env(safe-area-inset-bottom,0px));
  background:rgba(12,17,23,.94); backdrop-filter:blur(10px); border-top:1px solid #223042; justify-content:space-between; overflow:visible; }
.tabs button { flex:1 1 0; min-width:0; padding:8px 2px; border-radius:14px; font-size:11px; line-height:1.3; min-height:52px;
  display:flex; flex-direction:column; align-items:center; justify-content:center; gap:2px; background:transparent; border:1px solid transparent; box-shadow:none; white-space:normal; }
.tabs button.on { background:linear-gradient(135deg,rgba(90,162,255,.22),rgba(124,92,255,.22)); border-color:rgba(90,162,255,.35); color:#fff; box-shadow:none; }
@media (min-width:900px) {
  .tabs { position:sticky; top:0; bottom:auto; border-top:0; border-bottom:1px solid #223042; justify-content:center; }
  .tabs button { flex:0 0 auto; flex-direction:row; min-height:40px; padding:8px 16px; font-size:13px; border-radius:20px; }
  main { padding-bottom:40px; }
}
#toast { top:auto; bottom:96px; }
</style>
</head>
<body>
<header>
  <h1>🧭 Horizon Control</h1>
  <a href="/logout">تسجيل الخروج</a>
</header>
<div id="toast"></div>
<main>
<section class="card">
  <h2>Starling / Horizon Control</h2>
  <div class="hint" id="horizonState">لم يتم فحص اتصال Starling بعد</div>
  <div class="grid2" style="margin-top:8px">
    <button type="button" id="horizonCheck">فحص Starling</button>
    <button type="button" id="horizonStateBtn">قراءة حالة اللاعب</button>
    <button type="button" id="horizonSnapshotBtn">قراءة الحالة والمخزون</button>
    <button type="button" id="horizonMoveBtn">تحريك للأمام ثانية</button>
    <button type="button" id="horizonStopBtn">إيقاف حركة Starling</button>
  </div>
  <div class="grid2" style="margin-top:8px">
    <input id="horizonAddress" type="text" placeholder="عنوان السيرفر مثل play.example.net:25565">
    <input id="horizonUsername" type="text" placeholder="اسم اللاعب (اختياري)">
  </div>
  <div class="grid2" style="margin-top:8px">
    <button type="button" id="horizonConnectBtn">اتصال Starling بالسيرفر</button>
    <button type="button" id="horizonDisconnectBtn">فصل Starling عن السيرفر</button>
  </div>
  <div class="grid2" style="margin-top:8px">
    <button type="button" id="horizonRespawnBtn">إعادة إحياء اللاعب</button>
  </div>
  <div class="grid2" style="margin-top:8px">
    <input id="horizonSlot" type="text" maxlength="16" placeholder="رقم الخانة 1-9 أو اسم الغرض">
    <button type="button" id="horizonSelectBtn">اختيار الغرض</button>
  </div>
  <div class="grid2" style="margin-top:8px">
    <button type="button" id="horizonUseBtn">استخدام الغرض الحالي</button>
    <button type="button" id="horizonCollectBtn">جمع العناصر القريبة</button>
  </div>
  <div class="grid2" style="margin-top:8px">
    <button type="button" id="horizonEntitiesBtn">قراءة الكيانات القريبة</button>
  </div>
  <div class="grid2" style="margin-top:8px">
    <input id="horizonCommand" type="text" placeholder="أمر Starling مثل: inventory أو move forward 2">
    <button type="button" id="horizonSend">تنفيذ أمر</button>
  </div>
  <pre id="horizonOutput" style="white-space:pre-wrap;overflow-wrap:anywhere;max-height:180px;overflow:auto;background:#0b1118;padding:9px;border-radius:9px;margin:8px 0 0">جاهز</pre>
</section>

<section class="card pixcard" style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
  <canvas id="pixCanv" width="16" height="16" style="width:128px;height:128px;image-rendering:pixelated;background:#0f151d;border-radius:14px;border:1px solid #2a3749"></canvas>
  <div style="flex:1;min-width:160px">
    <div id="pixName" style="font-size:17px;font-weight:700">لا يوجد بوت محدد</div>
    <div class="hint" id="pixTxt">اختر بوت من الأسطول</div>
  </div>
</section>

  <section class="card">
    <div class="cards" id="cards"></div>
  </section>

  <div id="panel" style="display:none;gap:10px">
    <section class="card">
      <div style="display:flex;align-items:center;gap:10px">
        <img id="bigPix" class="pix big" alt="">
        <div style="flex:1;min-width:0">
          <div id="selName" style="font-weight:800;font-size:17px"></div>
          <div id="selTask" class="hint" style="margin-top:2px"></div>
        </div>
        <span id="selBadge" class="badge bad">مفصول</span>
      </div>
      <div class="grid3" style="margin-top:10px">
        <button class="primary" id="btnConnect">اتصال</button>
        <button class="danger" id="btnDisconnect">فصل</button>
        <button class="danger" id="btnStop">✋ إيقاف المهمة</button>
      </div>
    </section>

    <nav class="tabs" id="tabs">
      <button data-tab="overview" class="on">📊 نظرة عامة</button>
      <button data-tab="resources">⛏️ الموارد</button>
      <button data-tab="build">🧱 البناء</button>
      <button data-tab="control">🎮 التحكم</button>
      <button data-tab="inventory">🎒 الحقيبة</button>
      <button data-tab="chat">💬 الشات</button>
      <button data-tab="settings">⚙️ الإعدادات</button>
    </nav>

    <div class="tab on" id="tab-overview">
      <section class="card">
        <h2>حالة البوت</h2>
        <div class="grid2">
          <div class="stat"><div class="k">❤️ الصحة</div><div class="v" id="hp">-</div><div class="bar hp"><i id="hpBar"></i></div></div>
          <div class="stat"><div class="k">🍗 الجوع</div><div class="v" id="fd">-</div><div class="bar fd"><i id="fdBar"></i></div></div>
        </div>
        <div class="grid3" style="margin-top:8px">
          <div class="stat"><div class="k">X</div><div class="v" id="px">-</div></div>
          <div class="stat"><div class="k">Y</div><div class="v" id="py">-</div></div>
          <div class="stat"><div class="k">Z</div><div class="v" id="pz">-</div></div>
        </div>
        <div class="grid2" style="margin-top:8px">
          <div class="stat"><div class="k">📍 الموقع</div><div class="v" id="loc" style="direction:rtl;font-size:13px">-</div></div>
          <div class="stat"><div class="k">🎒 الحقيبة</div><div class="v" id="free" style="direction:rtl;font-size:13px">-</div></div>
        </div>
      </section>
      <section class="card off" id="ovGatherCard">
        <h2>تقدم جمع الموارد</h2>
        <div id="ovGather"></div>
      </section>
      <section class="card" style="display:none">
        <h2>🗺️ الرادار والخريطة (2D)</h2>
        <canvas class="map" id="map" width="480" height="480" style="display:none"></canvas>
        <div class="hint" style="text-align:center">🔵 لاعب &nbsp; 🔴 وحش &nbsp; 🟢 حيوان &nbsp; 🟡 عنصر &nbsp; ◆ موقع المورد المستهدف</div>
        <div class="grid3" style="margin-top:8px">
          <button id="btnSnap">📸 التقاط</button>
          <button id="btnPath">🛤️ مسار الساعة</button>
          <button id="btnViewer" style="display:none">🎥 كاميرا 3D</button>
        </div>
        <div class="snaps" id="snaps"></div>
        <canvas class="map off" id="pathCanvas" width="480" height="480" style="margin-top:8px"></canvas>
        <iframe id="viewerFrame" style="display:none" class="off" style="width:100%;height:320px;border:0;border-radius:12px;margin-top:8px;background:#000"></iframe>
        <button class="danger small off" id="btnViewerClose" style="margin-top:6px">إغلاق الكاميرا</button>
      </section>
    </div>

    <div class="tab" id="tab-resources">
      <section class="card">
        <h2>اختر المورد</h2>
        <input type="text" id="resSearch" placeholder="ابحث: الماس، حديد، oak، stone ...">
        <div class="chips" id="resChips"></div>
        <div class="chips" id="oreChips"></div>
        <div class="resgrid" id="resGrid"></div>
        <div class="hint" id="resHint"></div>
      </section>
      <section class="card">
        <h2>إعدادات المهمة</h2>
        <div id="resSel" style="font-weight:700;margin-bottom:8px">لم يتم اختيار مورد</div>
        <div class="grid2">
          <div><label>الكمية (عدد البلوكات)</label><input type="number" id="resQty" value="32" min="1" max="2000"></div>
          <div><label>نطاق البحث بالتشانك</label><select id="resChunks"><option value="10">10 تشانك</option><option value="20">20 تشانك</option><option value="30">30 تشانك</option><option value="40" selected>40 تشانك</option><option value="50">50 تشانك</option><option value="64">64 تشانك</option></select></div>
        </div>
        <div style="display:flex;gap:6px;margin-top:8px">
          <button class="small" data-q="16">16</button><button class="small" data-q="32">32</button><button class="small" data-q="64">64</button><button class="small" data-q="128">128</button><button class="small" data-q="256">256</button>
        </div>
        <div class="toggles"><label><input type="checkbox" id="resExplore" checked> استكشاف مناطق جديدة عند نفاد المورد</label></div>
        <div class="grid3" style="margin-top:10px">
          <button class="primary" id="btnGather">▶️ ابدأ</button>
          <button class="danger" id="btnGatherStop">⏹️ إيقاف</button>
          <button id="btnGatherResume" style="display:none">⏯️ استكمال</button>
        </div>
        <div class="hint">يمسح البوت الشانكات المحمّلة لديه فقط، ويقيّدها مدى الرؤية في السيرفر (view-distance). وإن نفد المورد يستكشف مناطق جديدة ويعيد المسح.</div>
      </section>
      <section class="card">
        <h2>التقدم</h2>
        <div id="gather"></div>
      </section>
    </div>

    <div class="tab" id="tab-build">
      <section class="card">
        <h2>🧱 مخطط Litematica</h2>
        <div class="hint" style="margin:0 0 8px">ارفع ملف المخطط (.litematic أو .nbt أو .schem)، وحدّد نقطة البناء (الزاوية السفلية) والتدوير. يبني البوت طبقة طبقة من الأسفل، وإذا نقصت مادة يتوقف ويبلّغك ثم يكمل تلقائياً.</div>
        <input type="file" id="liteFile" accept=".litematic,.nbt,.schem">
        <div class="grid3" style="margin-top:8px">
          <div><label>X</label><input type="number" id="liteX" value="0"></div>
          <div><label>Y</label><input type="number" id="liteY" value="64"></div>
          <div><label>Z</label><input type="number" id="liteZ" value="0"></div>
        </div>
        <div class="grid2" style="margin-top:8px">
          <div><label>التدوير</label><select id="liteRot"><option value="0">الأصلي (0°)</option><option value="1">90°</option><option value="2">180°</option><option value="3">270°</option></select></div>
          <div style="display:flex;align-items:flex-end"><button id="liteHere" style="width:100%">📍 موقع البوت الحالي</button></div>
        </div>
        <div class="grid3" style="margin-top:8px">
          <button id="liteCheck">🔎 فحص المواد</button>
          <button class="primary" id="liteBuild">▶️ ابدأ البناء</button>
          <button class="danger" id="liteStop">⏹️ إيقاف</button>
        </div>
      </section>
      <section class="card">
        <h2>التقدم</h2>
        <div id="liteStatus"></div>
        <div class="bar pg"><i id="liteBar"></i></div>
      </section>
      <section class="card">
        <h2>المواد (المتوفر / المطلوب)</h2>
        <div class="inv" id="liteMats"></div>
      </section>
    </div>

    <div class="tab" id="tab-control">
      <section class="card">
        <h2>🎮 ذراع التحكم (اضغط باستمرار)</h2>
        <div class="joy">
          <button data-look="left">↺</button><button data-ctl="forward">⬆️</button><button data-look="right">↻</button>
          <button data-ctl="left">⬅️</button><button data-ctl="jump">⤴️</button><button data-ctl="right">➡️</button>
          <button data-look="up">🔼</button><button data-ctl="back">⬇️</button><button data-look="down">🔽</button>
        </div>
        <div class="hint" style="text-align:center">عند الاتجاه نحو فجوة أو لافا يبني جسراً تلقائياً إن توفرت بلوكات</div>
      </section>
      <section class="card">
        <h2>⚡ أوامر سريعة</h2>
        <div class="grid3">
          <button data-cmd="follow">🚶 اتبع المشرف</button>
          <button data-cmd="come">📍 تعال إليّ</button>
          <button data-cmd="stop">✋ قف</button>
          <button data-cmd="forward">⬆️ للأمام</button>
          <button data-cmd="dig">⛏️ احفر</button>
          <button data-cmd="armor">🛡️ ارتدِ الدرع</button>
          <button data-cmd="drop">🗑️ ألقِ الكل</button>
          <button data-cmd="escape">🆘 اطلع من الحفرة</button>
          <button data-cmd="coords">🧭 الإحداثيات</button>
          <button data-cmd="sort">🧹 رتّب الحقيبة</button>
          <button data-cmd="eat">🍗 كل</button>
          <button data-cmd="status">❤️ الحالة</button>
          <button data-cmd="inv">🎒 الحقيبة</button>
          <button data-cmd="home">🏠 احفظ البيت</button>
          <button data-cmd="return">🔙 ارجع للبيت</button>
          <button data-cmd="help">❓ المساعدة</button>
        </div>
      </section>
      <section class="card">
        <h2>⛏️ نفق تعدين وخشب وجسور</h2>
        <div class="grid3">
          <div><label>الطبقة Y</label><input type="number" id="mineY" value="-58"></div>
          <div><label>طول النفق</label><input type="number" id="mineLen" value="40"></div>
          <div style="display:flex;align-items:flex-end"><button class="primary" id="btnMine" style="width:100%">تعدين نفق</button></div>
          <div><label>جذوع الخشب</label><input type="number" id="woodN" value="8"></div>
          <div style="display:flex;align-items:flex-end"><button id="btnWood" style="width:100%">🪵 خشب</button></div>
          <div style="display:flex;align-items:flex-end"><button id="btnBridge" style="width:100%">🌉 جسر</button></div>
        </div>
      </section>
      <section class="card">
        <h2>🛡️ الأنظمة الذكية</h2>
        <div class="toggles">
          <label><input type="checkbox" data-set="autoReconnect"> إعادة اتصال</label>
          <label><input type="checkbox" data-set="autoDefense"> دفاع تلقائي</label>
          <label><input type="checkbox" data-set="kiting"> مراوغة</label>
          <label><input type="checkbox" data-set="creeper"> رادار الكريبر</label>
          <label><input type="checkbox" data-set="autoEat"> أكل تلقائي</label>
          <label><input type="checkbox" data-set="autoArmor"> درع ذكي</label>
          <label><input type="checkbox" data-set="guardOwner"> حماية المشرف (يضل جنبي ويرجع لي)</label>
          <label><input type="checkbox" data-set="mlg"> MLG ماء</label>
          <label><input type="checkbox" data-set="autoBridge"> جسر تلقائي</label>
          <label><input type="checkbox" data-set="radar"> رادار اللاعبين</label>
          <label><input type="checkbox" data-set="autoSort"> فرز الحقيبة</label>
        </div>
      </section>
    </div>

    <div class="tab" id="tab-inventory">
      <section class="card">
        <h2>🎒 حقيبة البوت</h2>
        <div class="hint" id="armorLine" style="margin:0 0 8px"></div>
        <div class="grid2" style="margin-bottom:8px">
          <button id="btnChest">📦 تحديد الصندوق (الأقرب)</button>
          <button data-cmd="sort">🧹 رتّب الآن</button>
        </div>
        <div class="inv" id="inv"></div>
      </section>
    </div>

    <div class="tab" id="tab-chat">
      <section class="card">
        <h2>💬 الشات المباشر</h2>
        <div id="chat"></div>
        <div class="row">
          <input type="text" id="msg" placeholder="اكتب رسالة أو أمراً يبدأ بـ /">
          <button class="primary" id="btnSend">إرسال</button>
        </div>
      </section>
    </div>

    <div class="tab" id="tab-settings">
      <section class="card">
        <h2>🔌 إعدادات الاتصال</h2>
        <div class="grid2">
          <div><label>عنوان السيرفر</label><input type="text" id="host" dir="ltr"></div>
          <div><label>المنفذ</label><input type="number" id="port" dir="ltr"></div>
          <div><label>اسم البوت (إنجليزي)</label><input type="text" id="username" dir="ltr"></div>
          <div><label>اسم المشرف (owner)</label><input type="text" id="owner" dir="ltr"></div>
          <div><label>مشرفين إضافيين (افصل بفاصلة)</label><input type="text" id="owners" dir="ltr"></div>
          <div><label>إصدار اللعبة (اختياري)</label><input type="text" id="version" dir="ltr" placeholder="تلقائي"></div>
          <div style="display:flex;align-items:flex-end"><button class="primary" id="btnSave" style="width:100%">حفظ</button></div>
        </div>
        <div class="grid3" style="margin-top:10px">
          <button id="btnRename">✏️ تغيير الاسم</button>
          <button id="btnMascot">🖼️ صورة الأيقونة</button>
          <button class="danger" id="btnRemove">🗑️ حذف البوت</button>
        </div>
        <input type="file" id="fileMascot" accept="image/*" class="off">
      </section>
      <section class="card">
        <h2>⏰ التشغيل المجدول</h2>
        <div class="grid3">
          <div><label>المهمة</label><select id="schCmd"><option value="wood">جمع خشب</option><option value="mine">تعدين نفق</option><option value="sort">ترتيب الحقيبة</option><option value="follow">اتبع المشرف</option><option value="armor">ارتداء الدرع</option><option value="stop">توقف</option></select></div>
          <div><label>كل (دقيقة)</label><input type="number" id="schEvery" value="120"></div>
          <div><label>وسائط (اختياري)</label><input type="text" id="schArgs" dir="ltr" placeholder="-58 40"></div>
        </div>
        <button class="primary" id="btnSched" style="width:100%;margin-top:8px">إضافة</button>
        <div id="schList"></div>
      </section>
    </div>
  </div>
<section class="card" id="cardArea">
  <h2>🧱 Area Mining</h2>
  <div class="grid3">
    <div><label>X1</label><input type="number" id="a_x1" value="0"></div>
    <div><label>Y1</label><input type="number" id="a_y1" value="60"></div>
    <div><label>Z1</label><input type="number" id="a_z1" value="0"></div>
    <div><label>X2</label><input type="number" id="a_x2" value="5"></div>
    <div><label>Y2</label><input type="number" id="a_y2" value="65"></div>
    <div><label>Z2</label><input type="number" id="a_z2" value="5"></div>
  </div>
  <div class="grid3" style="margin-top:8px">
    <button class="primary" id="areaStart">▶️ Start</button>
    <button class="danger" id="areaStop">⏹️ Stop</button>
  </div>
  <div style="margin-top:10px;background:#0f151d;border-radius:10px;height:14px;overflow:hidden;border:1px solid #2a3749">
    <div id="areaBar" style="height:100%;width:0%;background:linear-gradient(90deg,#5aa2ff,#7c5cff);transition:width .3s"></div>
  </div>
  <div class="hint" id="areaTxt">لم تبدأ بعد</div>
</section>
<section class="card" id="cardEnchant">
  <h2>🔮 Enchant Manager</h2>
  <div class="hint" style="margin-bottom:8px">اختر الغرض، ثم التطويرات والمستوى لكل تطوير. الكتب المطلوبة تنحفظ في صندوق "تطويرات مطلوبه" والباقي في "تطويرات غير معينه".</div>
  <div class="grid3">
    <div><label>الغرض (Target Item)</label>
      <select id="encKind">
        <option value="sword">سيف</option><option value="pickaxe">معول</option><option value="axe">فأس</option>
        <option value="shovel">مجرفة</option><option value="helmet">خوذة</option><option value="chestplate">صدرية</option>
        <option value="leggings">بنطال</option><option value="boots">حذاء</option><option value="bow">قوس</option>
        <option value="crossbow">نشّابة</option><option value="shield">درع</option><option value="fishing_rod">قصبة صيد</option>
        <option value="trident">رمح</option>
      </select>
    </div>
    <div><button class="primary" id="encAdd" style="margin-top:18px">➕ إضافة غرض</button></div>
    <div><button id="encSave" style="margin-top:18px">💾 حفظ</button></div>
  </div>
  <div id="encList" style="margin-top:10px"></div>
  <div class="grid3" style="margin-top:8px">
    <button class="primary" id="encStart">▶️ Start</button>
    <button class="danger" id="encStop">⏹️ Stop</button>
  </div>
  <div id="encStatus" style="margin-top:10px"></div>
</section>
<section class="card" id="cardQuick">
  <h2>⚡ Quick Commands</h2>
  <div class="hint" style="margin-bottom:8px">كل أمر يتم إرساله فقط عند الضغط على زره. المعاينة تظهر قبل الإرسال.</div>
  <div class="grid3">
    <div><label>اللاعب (TPA)</label><select id="q_players"></select></div>
    <div><label>اسم المنزل</label><input type="text" id="q_home" placeholder="base1"></div>
    <div><label>منزل محفوظ</label><select id="q_homes"></select></div>
  </div>
  <div class="grid3" style="margin-top:8px">
    <button id="qTpa">TPA to Staff</button>
    <button id="qSethome">Set Home</button>
    <button id="qHomes">My Homes</button>
    <button id="qHome">Teleport Home</button>
    <button id="qAccept">TP Accept</button>
    <button id="qDeny">TP Deny</button>
    <button id="qBack">Back</button>
  </div>
  <div class="hint" id="qPreview">المعاينة: —</div>
  <div class="hint" id="qRes"></div>
  <details style="margin-top:10px"><summary class="hint">قوالب الأوامر (لاختلاف السيرفرات)</summary>
    <div class="grid3" style="margin-top:8px">
      <div><label>TPA</label><input type="text" id="t_tpa"></div>
      <div><label>Set Home</label><input type="text" id="t_sethome"></div>
      <div><label>Homes</label><input type="text" id="t_homes"></div>
      <div><label>Home</label><input type="text" id="t_home"></div>
      <div><label>TP Accept</label><input type="text" id="t_tpaccept"></div>
      <div><label>TP Deny</label><input type="text" id="t_tpdeny"></div>
      <div><label>Back</label><input type="text" id="t_back"></div>
    </div>
    <button style="margin-top:8px" id="qSaveTpl">💾 حفظ القوالب</button>
  </details>
</section>
<div id="recModal" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:200;align-items:center;justify-content:center;padding:14px">
  <div class="card" style="max-width:420px;width:100%">
    <h2>🔁 مهام غير مكتملة</h2>
    <div class="hint">وجدت مهام توقفت قبل ما تكمل. اختر ماذا تفعل:</div>
    <div id="recList" style="margin-top:10px"></div>
    <button style="margin-top:10px" id="recClose">إغلاق</button>
  </div>
</div>
</main>

<script src="/socket.io/socket.io.js"></script>
<script>
var socket = io();
function $(id) { return document.getElementById(id); }

function horizonShow(value) {
  $('horizonOutput').textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}
$('horizonCheck').onclick = function () {
  $('horizonState').textContent = 'جاري فحص Starling...';
  socket.emit('horizon:status');
};
$('horizonStateBtn').onclick = function () { socket.emit('horizon:state'); };
$('horizonSnapshotBtn').onclick = function () { $('horizonState').textContent = 'جاري قراءة الحالة والمخزون...'; socket.emit('horizon:snapshot'); };
$('horizonConnectBtn').onclick = function () {
  var address = $('horizonAddress').value.trim();
  var username = $('horizonUsername').value.trim();
  if (!address) return toast('اكتب عنوان السيرفر أولاً');
  $('horizonState').textContent = 'جاري إرسال طلب الاتصال إلى Starling...';
  socket.emit('horizon:connect', { address: address, username: username });
};
$('horizonDisconnectBtn').onclick = function () {
  if (!confirm('هل تريد فصل جلسة Starling الحالية عن السيرفر؟')) return;
  socket.emit('horizon:disconnect');
};
$('horizonRespawnBtn').onclick = function () { socket.emit('horizon:respawn'); };
$('horizonSelectBtn').onclick = function () {
  var slot = $('horizonSlot').value.trim();
  if (!slot) return toast('اكتب رقم الخانة أو اسم الغرض');
  socket.emit('horizon:action', { action: 'select', args: { slot: slot } });
};
$('horizonUseBtn').onclick = function () { socket.emit('horizon:action', { action: 'use-item', args: {} }); };
$('horizonCollectBtn').onclick = function () { socket.emit('horizon:action', { action: 'collect', args: { radius: 8 } }); };
$('horizonEntitiesBtn').onclick = function () { socket.emit('horizon:action', { action: 'entities', args: { radius: 32 } }); };
$('horizonMoveBtn').onclick = function () { socket.emit('horizon:action', { action: 'move', args: { direction: 'forward', seconds: 1 } }); };
$('horizonStopBtn').onclick = function () { socket.emit('horizon:action', { action: 'stop', args: {} }); };
$('horizonSend').onclick = function () {
  var command = $('horizonCommand').value.trim();
  if (!command) return toast('اكتب أمر Starling أولاً');
  socket.emit('horizon:command', command);
};
socket.on('horizon:result', function (d) {
  if (d.error) { $('horizonState').textContent = 'خطأ: ' + d.error; horizonShow(d.error); return; }
  $('horizonState').textContent = 'Starling متصل ويرد على الأوامر';
  horizonShow(d.data);
});

function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
socket.on('connect_error', function () { location.href = '/'; });

var fleet = {}, order = [], sel = null, detail = {}, lastMap = null;
var catalog = {}, catAsked = {}, pickName = null, pickCat = 'الكل';
var STATUS = { connected:['متصل','ok'], disconnected:['مفصول','bad'], connecting:['جاري الاتصال','warn'], reconnecting:['إعادة اتصال','warn'] };
var MODES = { idle:'خامل', follow:'يتبع المشرف', come:'يتجه للمشرف', fighting:'يقاتل', retreat:'ينسحب', shelter:'محتمٍ ببلوكات', mining:'يعدّن', wood:'يجمع خشب', digging:'يحفر', bridge:'يبني جسراً', manual:'تحكم يدوي', forward:'للأمام', escape:'يخرج من الحفرة', build:'يبني مخططاً' };
var GSTAT = { scanning:'يمسح المنطقة...', moving:'يتجه للبلوك التالي', digging:'يكسّر البلوك', retry:'علق، يعيد المحاولة', exploring:'يستكشف منطقة جديدة', done:'اكتملت الكمية ✅', exhausted:'انتهت الموارد المتاحة', stopped:'أُوقفت المهمة' };
var DIMS = { 'minecraft:overworld':'العالم العادي', 'overworld':'العالم العادي', 'minecraft:the_nether':'النذر', 'the_nether':'النذر', 'minecraft:the_end':'الإند', 'the_end':'الإند' };
var ARSEARCH = { 'الماس':['diamond'], 'ماس':['diamond'], 'حديد':['iron'], 'فحم':['coal'], 'ذهب':['gold'], 'زمرد':['emerald'], 'لازورد':['lapis'], 'ريدستون':['redstone'], 'نحاس':['copper'], 'خشب':['log','planks'], 'شجر':['log'], 'بلوط':['oak'], 'حجر':['stone'], 'تراب':['dirt'], 'رمل':['sand'], 'حصى':['gravel'], 'زجاج':['glass'], 'صوف':['wool'], 'طين':['clay'], 'ثلج':['snow'], 'نذريت':['ancient_debris'], 'كوارتز':['quartz'], 'اوبسيديان':['obsidian'], 'قصب':['sugar_cane'], 'يقطين':['pumpkin'], 'بطيخ':['melon'], 'اوراق':['leaves'], 'كوبلستون':['cobblestone'], 'ديبسليت':['deepslate'], 'بيرش':['birch'], 'سبروس':['spruce'], 'جنجل':['jungle'], 'اكاسيا':['acacia'], 'كرز':['cherry'], 'مانجروف':['mangrove'], 'نذر':['nether'], 'اند':['end_stone'] };
var ARNAME = { diamond_ore:'الماس', deepslate_diamond_ore:'الماس (ديبسليت)', iron_ore:'حديد', deepslate_iron_ore:'حديد (ديبسليت)', coal_ore:'فحم', deepslate_coal_ore:'فحم (ديبسليت)', gold_ore:'ذهب', deepslate_gold_ore:'ذهب (ديبسليت)', copper_ore:'نحاس', emerald_ore:'زمرد', lapis_ore:'لازورد', redstone_ore:'ريدستون', ancient_debris:'نذريت قديم', nether_quartz_ore:'كوارتز', nether_gold_ore:'ذهب النذر', stone:'حجر', cobblestone:'كوبلستون', dirt:'تراب', sand:'رمل', gravel:'حصى', obsidian:'أوبسيديان', oak_log:'خشب بلوط', birch_log:'خشب بيرش', spruce_log:'خشب سبروس', jungle_log:'خشب جنجل', acacia_log:'خشب أكاسيا', dark_oak_log:'خشب بلوط داكن', cherry_log:'خشب كرز', mangrove_log:'خشب مانجروف', glowstone:'جلوستون', clay:'طين', sugar_cane:'قصب سكر', pumpkin:'يقطين', melon:'بطيخ' };

// ---------- أيقونة البيكسل ----------
var customImg = null, pixCache = {};
(function () {
  try {
    var s = localStorage.getItem('mascotImg');
    if (s) { var im = new Image(); im.onload = function () { customImg = im; pixCache = {}; renderAll(); }; im.src = s; }
  } catch (e) { }
})();
function drawStar(ctx) {
  var cx = 8, cy = 8.6, R = 8, r = 3.7, pts = [], i, x, y;
  for (i = 0; i < 10; i++) { var a = -Math.PI / 2 + i * Math.PI / 5; var rad = (i % 2 === 0) ? R : r; pts.push([cx + rad * Math.cos(a), cy + rad * Math.sin(a)]); }
  function inside(px, py) {
    var c = false;
    for (var i2 = 0, j = pts.length - 1; i2 < pts.length; j = i2++) {
      var xi = pts[i2][0], yi = pts[i2][1], xj = pts[j][0], yj = pts[j][1];
      if (((yi > py) !== (yj > py)) && (px < (xj - xi) * (py - yi) / (yj - yi) + xi)) c = !c;
    }
    return c;
  }
  var g = [];
  for (y = 0; y < 16; y++) { g[y] = []; for (x = 0; x < 16; x++) g[y][x] = inside(x + 0.5, y + 0.5); }
  for (y = 0; y < 16; y++) for (x = 0; x < 16; x++) {
    if (!g[y][x]) continue;
    var edge = !(g[y - 1] && g[y - 1][x]) || !(g[y + 1] && g[y + 1][x]) || !g[y][x - 1] || !g[y][x + 1];
    ctx.fillStyle = edge ? '#c8604a' : (y > 9 ? '#f08c74' : '#f6a58f');
    ctx.fillRect(x, y, 1, 1);
  }
  ctx.fillStyle = '#fff'; ctx.fillRect(5, 6, 2, 3); ctx.fillRect(9, 6, 2, 3);
  ctx.fillStyle = '#111'; ctx.fillRect(6, 7, 1, 1); ctx.fillRect(10, 7, 1, 1);
  ctx.fillStyle = '#7a2a1c'; ctx.fillRect(6, 10, 4, 1); ctx.fillRect(5, 9, 1, 1); ctx.fillRect(10, 9, 1, 1);
}
function drawProps(ctx, mode) {
  var p = function (c, x, y, w, h) { ctx.fillStyle = c; ctx.fillRect(x, y, w || 1, h || 1); };
  if (mode === 'mining' || mode === 'digging' || mode === 'wood') {
    p('#8b5a2b', 11, 12); p('#8b5a2b', 12, 11); p('#8b5a2b', 13, 10); p('#b8c2cc', 12, 8, 4, 1); p('#b8c2cc', 14, 9); p('#b8c2cc', 11, 9);
  } else if (mode === 'fighting' || mode === 'retreat') {
    p('#8b5a2b', 11, 14); p('#e8eef5', 12, 13); p('#e8eef5', 13, 12); p('#e8eef5', 14, 11); p('#e8eef5', 15, 10); p('#6b4a2a', 10, 13, 3, 1);
  } else if (mode === 'shelter' || mode === 'build') { p('#8a8a8a', 11, 11, 4, 4); p('#6a6a6a', 11, 11, 4, 1); }
  else if (mode === 'bridge') { p('#7d7d7d', 0, 14, 6, 2); }
}
function pixURL(mode, off) {
  var key = mode + (off ? '|off' : '') + (customImg ? '|c' : '');
  if (pixCache[key]) return pixCache[key];
  var cv = document.createElement('canvas'); cv.width = 16; cv.height = 16;
  var ctx = cv.getContext('2d'); ctx.imageSmoothingEnabled = false;
  if (customImg) ctx.drawImage(customImg, 0, 0, 16, 16); else drawStar(ctx);
  if (!off) drawProps(ctx, mode);
  pixCache[key] = cv.toDataURL();
  return pixCache[key];
}
function setPix(img, f) {
  var off = f.status !== 'connected';
  img.src = pixURL(off ? 'idle' : f.mode, off);
  var base = img.className.replace(/\bm-\S+/g, '').trim();
  img.className = base + ' ' + (off ? 'm-off' : 'm-' + f.mode);
}
$('btnMascot').onclick = function () { $('fileMascot').click(); };
$('fileMascot').onchange = function () {
  var f = this.files && this.files[0]; if (!f) return;
  var rd = new FileReader();
  rd.onload = function () {
    var im = new Image();
    im.onload = function () {
      var cv = document.createElement('canvas'); cv.width = 32; cv.height = 32;
      var cx = cv.getContext('2d'); cx.imageSmoothingEnabled = false; cx.drawImage(im, 0, 0, 32, 32);
      var url = cv.toDataURL();
      try { localStorage.setItem('mascotImg', url); } catch (e) { }
      var im2 = new Image(); im2.onload = function () { customImg = im2; pixCache = {}; renderAll(); }; im2.src = url;
    };
    im.src = rd.result;
  };
  rd.readAsDataURL(f);
};

// ---------- أدوات ----------
function toast(text) { var d = el('div', '', text); $('toast').appendChild(d); setTimeout(function () { if (d.parentNode) d.parentNode.removeChild(d); }, 7000); }
function addLine(e) {
  var box = $('chat'); var near = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  var div = el('div', e.type); var d = new Date(e.t);
  div.appendChild(el('span', 't', ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2)));
  div.appendChild(el('span', '', (e.type === 'me' ? 'أنت: ' : '') + e.text));
  box.appendChild(div);
  while (box.children.length > 250) box.removeChild(box.firstChild);
  if (near) box.scrollTop = box.scrollHeight;
}
function emit(name, extra) { var o = extra || {}; o.id = sel; socket.emit(name, o); }

// ---------- التبويبات ----------
var tabBtns = document.querySelectorAll('#tabs button');
for (var ti = 0; ti < tabBtns.length; ti++) {
  tabBtns[ti].onclick = function () {
    var t = this.getAttribute('data-tab');
    for (var a = 0; a < tabBtns.length; a++) tabBtns[a].className = tabBtns[a].getAttribute('data-tab') === t ? 'on' : '';
    var tabs = document.querySelectorAll('.tab');
    for (var b = 0; b < tabs.length; b++) tabs[b].className = 'tab' + (tabs[b].id === 'tab-' + t ? ' on' : '');
    if (t === 'resources') ensureCatalog();
  };
}

// ---------- الأسطول ----------
function gatherPct(g) { return g && g.qty ? Math.min(100, Math.round(g.got * 100 / g.qty)) : 0; }
function renderCards() {
  var box = $('cards'); box.textContent = '';
  order.forEach(function (id) {
    var f = fleet[id];
    var c = el('div', 'bcard' + (id === sel ? ' sel' : ''));
    var top = el('div', 'top'); var im = el('img', 'pix'); im.alt = ''; setPix(im, f);
    top.appendChild(im); top.appendChild(el('div', 'nm', f.label)); c.appendChild(top);
    var st = STATUS[f.status] || STATUS.disconnected;
    c.appendChild(el('div', 'sub', f.status === 'connected' ? (f.task || MODES[f.mode] || '') : st[0]));
    if (typeof f.health === 'number') {
      var h = el('div', 'mini hp'), hi = el('i'); hi.style.width = Math.max(0, Math.min(100, f.health * 5)) + '%'; h.appendChild(hi); c.appendChild(h);
      var d2 = el('div', 'mini fd'), di = el('i'); di.style.width = Math.max(0, Math.min(100, f.food * 5)) + '%'; d2.appendChild(di); c.appendChild(d2);
    }
    if (f.gather && f.mode === 'mining') {
      var p = el('div', 'mini pg'), pi = el('i'); pi.style.width = gatherPct(f.gather) + '%'; p.appendChild(pi); c.appendChild(p);
      c.appendChild(el('div', 'sub', f.gather.got + ' / ' + f.gather.qty));
    }
    if (f.pos) c.appendChild(el('div', 'sub', f.pos.x + ' ' + f.pos.y + ' ' + f.pos.z));
    c.onclick = function () { selectBot(id); };
    box.appendChild(c);
  });
  var add = el('div', 'addcard', '+');
  add.onclick = function () {
    var label = prompt('اسم البوت الجديد:', 'Bot_' + (order.length + 1)); if (label === null) return;
    var base = fleet[sel] ? fleet[sel].cfg : { host: 'localhost', port: 25565, owner: '', version: '' };
    socket.emit('addBot', { label: label, host: base.host, port: base.port, owner: base.owner, version: base.version, username: 'MineBot' + (order.length + 1) });
  };
  box.appendChild(add);
}
function fillForm(f) { $('host').value = f.cfg.host; $('port').value = f.cfg.port; $('username').value = f.cfg.username; $('owner').value = f.cfg.owner; $('owners').value = (f.cfg.owners || []).join(', '); $('version').value = f.cfg.version; }
function selectBot(id) {
  if (!fleet[id]) return;
  sel = id; socket.emit('select', id); detail = {}; lastMap = null;
  $('chat').textContent = ''; $('snaps').textContent = '';
  $('pathCanvas').className = 'map off'; $('viewerFrame').className = 'off'; $('btnViewerClose').className = 'danger small off';
  fillForm(fleet[id]); renderAll(); ensureCatalog();
  renderLite({ loaded: false });
}

// ---------- تقدم الجمع ----------
function renderGatherInto(box, g, full) {
  box.textContent = '';
  if (!g) { box.appendChild(el('div', 'hint', 'لا توجد مهمة جمع حالية')); return; }
  box.appendChild(el('div', '', (ARNAME[g.name] || g.name) + ' — ' + g.got + ' / ' + g.qty));
  var bar = el('div', 'bar pg'), i = el('i'); i.style.width = gatherPct(g) + '%'; bar.appendChild(i); box.appendChild(bar);
  box.appendChild(el('div', 'hint', (GSTAT[g.status] || g.status) + (g.round ? ' (جولة استكشاف ' + g.round + ')' : '')));
  if (full) {
    var gr = el('div', 'grid3'); gr.style.marginTop = '8px';
    [['مكتشف', g.found], ['متبقي', g.remaining], ['تم تخطيه', g.skipped]].forEach(function (x) {
      var s = el('div', 'stat'); s.appendChild(el('div', 'k', x[0])); s.appendChild(el('div', 'v', String(x[1]))); gr.appendChild(s);
    });
    box.appendChild(gr);
    if (g.nearest && g.nearest.length) {
      box.appendChild(el('div', 'hint', 'أقرب المواقع:'));
      var n = el('div', 'near');
      g.nearest.forEach(function (p) { var r = el('div'); r.appendChild(el('span', '', p.x + ' ' + p.y + ' ' + p.z)); r.appendChild(el('span', '', Math.round(p.d) + ' م')); n.appendChild(r); });
      box.appendChild(n);
    }
  }
}

// ---------- لوحة البوت ----------
function renderPanel() {
  var f = fleet[sel];
  $('panel').style.display = f ? 'grid' : 'none';
  if (!f) return;
  $('selName').textContent = f.label;
  $('selTask').textContent = f.status === 'connected' ? ((MODES[f.mode] || f.mode) + (f.task ? ' - ' + f.task : '')) : '';
  var st = STATUS[f.status] || STATUS.disconnected;
  var b = $('selBadge'); b.textContent = st[0]; b.className = 'badge ' + st[1];
  setPix($('bigPix'), f);
  if (typeof f.health === 'number') {
    $('hp').textContent = Math.round(f.health * 10) / 10 + ' / 20'; $('hpBar').style.width = Math.max(0, Math.min(100, f.health * 5)) + '%';
    $('fd').textContent = f.food + ' / 20'; $('fdBar').style.width = Math.max(0, Math.min(100, f.food * 5)) + '%';
  } else { $('hp').textContent = '-'; $('fd').textContent = '-'; $('hpBar').style.width = '0'; $('fdBar').style.width = '0'; }
  if (f.pos) {
    $('px').textContent = f.pos.x; $('py').textContent = f.pos.y; $('pz').textContent = f.pos.z;
    $('loc').textContent = (DIMS[f.dim] || f.dim || '') + (detail.biome ? ' - ' + detail.biome : '');
  } else { $('px').textContent = '-'; $('py').textContent = '-'; $('pz').textContent = '-'; $('loc').textContent = '-'; }
  $('free').textContent = detail.free !== undefined ? ('فارغ: ' + detail.free + ' خانة') : '-';
  var tg = document.querySelectorAll('input[data-set]');
  for (var i = 0; i < tg.length; i++) tg[i].checked = !!f.settings[tg[i].getAttribute('data-set')];
  var showOv = f.gather && (f.mode === 'mining' || f.gather.status !== 'done');
  $('ovGatherCard').className = 'card' + (f.gather ? '' : ' off');
  renderGatherInto($('ovGather'), f.gather, false);
  renderGatherInto($('gather'), f.gather, true);
  $('btnGatherResume').style.display = (f.gather && f.mode !== 'mining' && f.gather.status !== 'done' && f.gather.got < f.gather.qty) ? '' : 'none';
  void showOv;
}
function renderAll() { renderCards(); renderPanel(); renderInv(); renderSched(); renderResources(); }

// ---------- الموارد ----------
function ensureCatalog() {
  var f = fleet[sel];
  if (!f || f.status !== 'connected' || catAsked[sel + f.status]) return;
  catAsked[sel + f.status] = true;
  socket.emit('catalog', sel);
}
function matchItem(it, q) {
  if (!q) return true;
  var hay = (it.n + ' ' + (it.d || '') + ' ' + (ARNAME[it.n] || '')).toLowerCase();
  var toks = q.toLowerCase().split(/\s+/).filter(Boolean);
  for (var i = 0; i < toks.length; i++) {
    var alts = ARSEARCH[toks[i]] || [toks[i]]; var ok = false;
    for (var j = 0; j < alts.length; j++) if (hay.indexOf(alts[j]) !== -1) ok = true;
    if (!ok) return false;
  }
  return true;
}
var CATICON = { 'الكل':'📚', 'خامات':'⛏️', 'أخشاب':'🪵', 'نباتات':'🌿', 'تراب ورمل':'🟫', 'أحجار':'🪨', 'النذر والإند':'🔥', 'بناء وزينة':'🧱', 'أخرى':'▫️' };
var ICONRULES = [[/diamond/,'💎'],[/emerald/,'🟢'],[/lapis/,'🔵'],[/redstone/,'🔴'],[/gold/,'🟡'],[/copper/,'🟠'],[/iron/,'🔩'],[/coal/,'⚫'],[/quartz/,'⚪'],[/ancient_debris/,'🟤'],[/obsidian/,'⬛'],[/amethyst/,'🔮'],[/glowstone/,'💡'],[/magma/,'🌋'],[/soul_/,'👻'],[/netherrack|nether_brick/,'🟥'],[/end_stone|purpur/,'🟪'],[/_log$|_wood$|stem$|hyphae$/,'🪵'],[/planks/,'🟫'],[/leaves|azalea/,'🍃'],[/sapling/,'🌱'],[/cactus/,'🌵'],[/sugar_cane/,'🎋'],[/bamboo/,'🎍'],[/mushroom/,'🍄'],[/pumpkin/,'🎃'],[/melon/,'🍈'],[/wheat/,'🌾'],[/carrots/,'🥕'],[/potatoes/,'🥔'],[/sweet_berry/,'🫐'],[/cocoa/,'🍫'],[/flower|tulip|poppy|dandelion|orchid|allium|bluet|daisy|cornflower|lily|rose|peony|lilac|sunflower/,'🌸'],[/grass|fern|vine|moss|kelp|seagrass/,'🌿'],[/snow/,'❄️'],[/ice/,'🧊'],[/gravel/,'⚪'],[/sand/,'🏖️'],[/clay/,'🏺'],[/dirt|mud|podzol|mycelium|farmland/,'🟫'],[/glass/,'🪟'],[/wool|carpet/,'🧶'],[/door/,'🚪'],[/fence|wall/,'🚧'],[/stairs|ladder/,'🪜'],[/slab/,'▫️'],[/torch/,'🕯️'],[/lantern/,'🏮'],[/chest/,'📦'],[/barrel/,'🛢️'],[/furnace/,'🔥'],[/crafting_table/,'🛠️'],[/bookshelf/,'📚'],[/_bed$/,'🛏️'],[/sign/,'🪧'],[/banner/,'🚩'],[/concrete/,'🔳'],[/prismarine/,'🔷'],[/bricks|terracotta/,'🧱'],[/deepslate|basalt|blackstone/,'⬛'],[/granite/,'🟥'],[/diorite/,'⬜'],[/andesite/,'🔘'],[/tuff|calcite/,'🌫️'],[/sandstone/,'🟨'],[/stone|cobble/,'🪨']];
function iconFor(n, cat) { for (var i = 0; i < ICONRULES.length; i++) if (ICONRULES[i][0].test(n)) return ICONRULES[i][1]; return CATICON[cat] || '▫️'; }

var PIXICON = {"coal_ore": "data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22 shape-rendering=%22crispEdges%22%3E%3Crect x=%220%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%221%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%222%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%223%22 y=%220%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%227%22 y=%220%22 width=%229%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%221%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%225%22 y=%221%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%221%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%222%22 width=%2213%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%222%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%223%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%223%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%224%22 y=%223%22 width=%2212%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%224%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%231b1b1b%22/%3E%3Crect x=%225%22 y=%224%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2210%22 y=%224%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%220%22 y=%225%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%225%22 width=%223%22 height=%221%22 fill=%22%231b1b1b%22/%3E%3Crect x=%226%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%227%22 y=%225%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2211%22 y=%225%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2214%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%226%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%224%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%231b1b1b%22/%3E%3Crect x=%225%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%230c0c0c%22/%3E%3Crect x=%226%22 y=%226%22 width=%229%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%227%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%225%22 y=%227%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2210%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2212%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%227%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%228%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%228%22 y=%228%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%220%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%221%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%222%22 y=%229%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%226%22 y=%229%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%232e2e2e%22/%3E%3Crect x=%2211%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%231b1b1b%22/%3E%3Crect x=%2212%22 y=%229%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2215%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2210%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%2210%22 width=%222%22 height=%221%22 fill=%22%231b1b1b%22/%3E%3Crect x=%2212%22 y=%2210%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%221%22 y=%2211%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%231b1b1b%22/%3E%3Crect x=%228%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2210%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%2211%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2212%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%225%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%231b1b1b%22/%3E%3Crect x=%227%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%230c0c0c%22/%3E%3Crect x=%228%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%231b1b1b%22/%3E%3Crect x=%229%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2210%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2211%22 y=%2212%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%2213%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%231b1b1b%22/%3E%3Crect x=%228%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%232e2e2e%22/%3E%3Crect x=%229%22 y=%2213%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%2213%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2213%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%220%22 y=%2214%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%225%22 y=%2214%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%228%22 y=%2214%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2215%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%223%22 y=%2215%22 width=%2213%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3C/svg%3E", "iron_ore": "data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22 shape-rendering=%22crispEdges%22%3E%3Crect x=%220%22 y=%220%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%229%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%220%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%220%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%221%22 width=%2211%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2213%22 y=%221%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%222%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%226%22 y=%222%22 width=%2210%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%223%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23d8af93%22/%3E%3Crect x=%226%22 y=%223%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2210%22 y=%223%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%224%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%224%22 width=%223%22 height=%221%22 fill=%22%23d8af93%22/%3E%3Crect x=%227%22 y=%224%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%224%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%221%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%222%22 y=%225%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23d8af93%22/%3E%3Crect x=%226%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23b0866c%22/%3E%3Crect x=%227%22 y=%225%22 width=%229%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%226%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%226%22 y=%226%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%226%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%227%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%223%22 y=%227%22 width=%2213%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%228%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%223%22 y=%228%22 width=%2213%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%221%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%222%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%224%22 y=%229%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%228%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%229%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2210%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23d8af93%22/%3E%3Crect x=%225%22 y=%2210%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23e9c9b0%22/%3E%3Crect x=%2212%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23d8af93%22/%3E%3Crect x=%2213%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2211%22 width=%222%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%222%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23d8af93%22/%3E%3Crect x=%224%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23b0866c%22/%3E%3Crect x=%225%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23d8af93%22/%3E%3Crect x=%226%22 y=%2211%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%2211%22 width=%222%22 height=%221%22 fill=%22%23d8af93%22/%3E%3Crect x=%2213%22 y=%2211%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2212%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23d8af93%22/%3E%3Crect x=%225%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23e9c9b0%22/%3E%3Crect x=%226%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%2212%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2213%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%223%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%2213%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%226%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%227%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%2213%22 width=%222%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2210%22 y=%2213%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%2214%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%226%22 y=%2214%22 width=%2210%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%2215%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%225%22 y=%2215%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2210%22 y=%2215%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3C/svg%3E", "copper_ore": "data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22 shape-rendering=%22crispEdges%22%3E%3Crect x=%220%22 y=%220%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%224%22 y=%220%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2212%22 y=%220%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%221%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%225%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%227%22 y=%221%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2212%22 y=%221%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%222%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%223%22 y=%222%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%226%22 y=%222%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23c87a4a%22/%3E%3Crect x=%229%22 y=%222%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%221%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%222%22 y=%223%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%227%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23c87a4a%22/%3E%3Crect x=%228%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%239a5a34%22/%3E%3Crect x=%229%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23c87a4a%22/%3E%3Crect x=%2210%22 y=%223%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%224%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%224%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23c87a4a%22/%3E%3Crect x=%226%22 y=%224%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23c87a4a%22/%3E%3Crect x=%229%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23e09a66%22/%3E%3Crect x=%2210%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2212%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2214%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%225%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%225%22 width=%223%22 height=%221%22 fill=%22%23c87a4a%22/%3E%3Crect x=%227%22 y=%225%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2210%22 y=%225%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%221%22 y=%226%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%225%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23c87a4a%22/%3E%3Crect x=%226%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%239a5a34%22/%3E%3Crect x=%227%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%229%22 y=%226%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2213%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%227%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%223%22 y=%227%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%228%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2210%22 y=%227%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%228%22 width=%2210%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%228%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%228%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%229%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%228%22 y=%229%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2213%22 y=%229%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2210%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%223%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%225%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%227%22 y=%2210%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23e09a66%22/%3E%3Crect x=%2211%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23c87a4a%22/%3E%3Crect x=%2212%22 y=%2210%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%2211%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%2211%22 width=%222%22 height=%221%22 fill=%22%23c87a4a%22/%3E%3Crect x=%2212%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2214%22 y=%2211%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%223%22 y=%2212%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%227%22 y=%2212%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%220%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%221%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%222%22 y=%2213%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%228%22 y=%2213%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%220%22 y=%2214%22 width=%222%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%222%22 y=%2214%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%227%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%228%22 y=%2214%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%2214%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2213%22 y=%2214%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%221%22 y=%2215%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%225%22 y=%2215%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2211%22 y=%2215%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3C/svg%3E", "gold_ore": "data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22 shape-rendering=%22crispEdges%22%3E%3Crect x=%220%22 y=%220%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%220%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%224%22 y=%220%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%229%22 y=%220%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%221%22 width=%2216%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%222%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%225%22 y=%222%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%229%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2210%22 y=%222%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%223%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%226%22 y=%223%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%224%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%228%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%229%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23fef09c%22/%3E%3Crect x=%2211%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23fcdb43%22/%3E%3Crect x=%2212%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2213%22 y=%224%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%225%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%224%22 y=%225%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%225%22 width=%222%22 height=%221%22 fill=%22%23fcdb43%22/%3E%3Crect x=%2212%22 y=%225%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%225%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%221%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%222%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%223%22 y=%226%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%227%22 y=%226%22 width=%229%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%227%22 width=%2216%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%228%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23fcdb43%22/%3E%3Crect x=%225%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%226%22 y=%228%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%228%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2213%22 y=%228%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%223%22 y=%229%22 width=%223%22 height=%221%22 fill=%22%23fcdb43%22/%3E%3Crect x=%226%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%227%22 y=%229%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2211%22 y=%229%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2210%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23fcdb43%22/%3E%3Crect x=%225%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23c9a21f%22/%3E%3Crect x=%226%22 y=%2210%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2215%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%2211%22 width=%222%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%224%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%225%22 y=%2211%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23fcdb43%22/%3E%3Crect x=%2210%22 y=%2211%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2213%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2215%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2212%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%225%22 y=%2212%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23fcdb43%22/%3E%3Crect x=%229%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23c9a21f%22/%3E%3Crect x=%2210%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23fcdb43%22/%3E%3Crect x=%2211%22 y=%2212%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2215%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%2213%22 width=%229%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23fcdb43%22/%3E%3Crect x=%2210%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23fef09c%22/%3E%3Crect x=%2211%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2212%22 y=%2213%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%221%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%222%22 y=%2214%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2211%22 y=%2214%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%221%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%2215%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%224%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%225%22 y=%2215%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%2215%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3C/svg%3E", "redstone_ore": "data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22 shape-rendering=%22crispEdges%22%3E%3Crect x=%220%22 y=%220%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%227%22 y=%220%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2213%22 y=%220%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%221%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%221%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%225%22 y=%221%22 width=%2211%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%222%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%224%22 y=%222%22 width=%2212%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%223%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%224%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%226%22 y=%223%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23e01e1e%22/%3E%3Crect x=%2211%22 y=%223%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%221%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%222%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%223%22 y=%224%22 width=%222%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%225%22 y=%224%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%224%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23e01e1e%22/%3E%3Crect x=%2210%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%239e0c0c%22/%3E%3Crect x=%2211%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23e01e1e%22/%3E%3Crect x=%2212%22 y=%224%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%225%22 width=%222%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%222%22 y=%225%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23e01e1e%22/%3E%3Crect x=%226%22 y=%225%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%229%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23e01e1e%22/%3E%3Crect x=%2211%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23ff5555%22/%3E%3Crect x=%2212%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%225%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%226%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%224%22 y=%226%22 width=%223%22 height=%221%22 fill=%22%23e01e1e%22/%3E%3Crect x=%227%22 y=%226%22 width=%229%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%221%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%227%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%224%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23e01e1e%22/%3E%3Crect x=%226%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%239e0c0c%22/%3E%3Crect x=%227%22 y=%227%22 width=%229%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%222%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%223%22 y=%228%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%227%22 y=%228%22 width=%229%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%229%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%226%22 y=%229%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2210%22 y=%229%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%229%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%221%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%222%22 y=%2210%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%228%22 y=%2210%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2212%22 y=%2210%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2211%22 width=%2211%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23ff5555%22/%3E%3Crect x=%2212%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23e01e1e%22/%3E%3Crect x=%2213%22 y=%2211%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2212%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%228%22 y=%2212%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%23e01e1e%22/%3E%3Crect x=%2213%22 y=%2212%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2213%22 width=%2210%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2211%22 y=%2213%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2215%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2214%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%229%22 y=%2214%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2213%22 y=%2214%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%2215%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%226%22 y=%2215%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%2215%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2215%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3C/svg%3E", "lapis_ore": "data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22 shape-rendering=%22crispEdges%22%3E%3Crect x=%220%22 y=%220%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%225%22 y=%220%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%228%22 y=%220%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%220%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%220%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%221%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%224%22 y=%221%22 width=%2211%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%220%22 y=%222%22 width=%2212%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2213%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%222%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%223%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%224%22 y=%223%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2212%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2214%22 y=%223%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%224%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%224%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%231f4ec8%22/%3E%3Crect x=%225%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%226%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%228%22 y=%224%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%224%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2213%22 y=%224%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%225%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%225%22 width=%223%22 height=%221%22 fill=%22%231f4ec8%22/%3E%3Crect x=%226%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%227%22 y=%225%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2212%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%231f4ec8%22/%3E%3Crect x=%2213%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%225%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%226%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%231f4ec8%22/%3E%3Crect x=%225%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23142e86%22/%3E%3Crect x=%226%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%227%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%229%22 y=%226%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%231f4ec8%22/%3E%3Crect x=%2212%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23142e86%22/%3E%3Crect x=%2213%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%231f4ec8%22/%3E%3Crect x=%2214%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2215%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%227%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%226%22 y=%227%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2210%22 y=%227%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%231f4ec8%22/%3E%3Crect x=%2213%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%234a7ae8%22/%3E%3Crect x=%2214%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%228%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%227%22 y=%228%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2210%22 y=%228%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%229%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%228%22 y=%229%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2210%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%225%22 y=%2210%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%2210%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%234a7ae8%22/%3E%3Crect x=%2210%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%231f4ec8%22/%3E%3Crect x=%2211%22 y=%2210%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%2211%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%2211%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%224%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%226%22 y=%2211%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%229%22 y=%2211%22 width=%222%22 height=%221%22 fill=%22%231f4ec8%22/%3E%3Crect x=%2211%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2213%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2215%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%2212%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%225%22 y=%2212%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2211%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2213%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%228%22 y=%2213%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2214%22 y=%2213%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2214%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%228%22 y=%2214%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2212%22 y=%2214%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2215%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%224%22 y=%2215%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%2215%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2214%22 y=%2215%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3C/svg%3E", "emerald_ore": "data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22 shape-rendering=%22crispEdges%22%3E%3Crect x=%220%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%220%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2210%22 y=%220%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2213%22 y=%220%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%221%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%221%22 width=%222%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%226%22 y=%221%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2213%22 y=%221%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%222%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%227%22 y=%222%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2213%22 y=%222%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%223%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%223%22 width=%222%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%227%22 y=%223%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2215%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%224%22 width=%2212%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2213%22 y=%224%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%225%22 width=%2210%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%225%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%226%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%226%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%2317c05c%22/%3E%3Crect x=%227%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%226%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%227%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%227%22 width=%223%22 height=%221%22 fill=%22%2317c05c%22/%3E%3Crect x=%228%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%229%22 y=%227%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%228%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%2317c05c%22/%3E%3Crect x=%227%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%230c7a3a%22/%3E%3Crect x=%228%22 y=%228%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%229%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%224%22 y=%229%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2213%22 y=%229%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2210%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%2317c05c%22/%3E%3Crect x=%224%22 y=%2210%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2213%22 y=%2210%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%221%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%222%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%2317c05c%22/%3E%3Crect x=%223%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%230c7a3a%22/%3E%3Crect x=%224%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%2317c05c%22/%3E%3Crect x=%225%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%226%22 y=%2211%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%236cf09a%22/%3E%3Crect x=%2212%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%2317c05c%22/%3E%3Crect x=%2213%22 y=%2211%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%2212%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%2317c05c%22/%3E%3Crect x=%224%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%236cf09a%22/%3E%3Crect x=%225%22 y=%2212%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%2317c05c%22/%3E%3Crect x=%2213%22 y=%2212%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%2213%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%224%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%226%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%228%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%2213%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%2213%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2214%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%226%22 y=%2214%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2210%22 y=%2214%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%2214%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2215%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%223%22 y=%2215%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%226%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%227%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%2215%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2212%22 y=%2215%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3C/svg%3E", "diamond_ore": "data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22 shape-rendering=%22crispEdges%22%3E%3Crect x=%220%22 y=%220%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%226%22 y=%220%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2210%22 y=%220%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%221%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%226%22 y=%221%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%221%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%222%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%227%22 y=%222%22 width=%226%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%223%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%223%22 y=%223%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%227%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%228%22 y=%223%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%224%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%235cf0e8%22/%3E%3Crect x=%226%22 y=%224%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%224%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2212%22 y=%224%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%221%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%222%22 y=%225%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%225%22 width=%223%22 height=%221%22 fill=%22%235cf0e8%22/%3E%3Crect x=%227%22 y=%225%22 width=%229%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%226%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%223%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%224%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%225%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%235cf0e8%22/%3E%3Crect x=%226%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%232aa8a0%22/%3E%3Crect x=%227%22 y=%226%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2210%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2211%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2212%22 y=%226%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%227%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%222%22 y=%227%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%225%22 y=%227%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%229%22 y=%227%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%228%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%223%22 y=%228%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%228%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2211%22 y=%228%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2215%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%229%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%228%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%229%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2210%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23b4fff8%22/%3E%3Crect x=%2211%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%235cf0e8%22/%3E%3Crect x=%2212%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2213%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%2214%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2210%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%224%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%225%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%227%22 y=%2210%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2210%22 y=%2210%22 width=%222%22 height=%221%22 fill=%22%235cf0e8%22/%3E%3Crect x=%2212%22 y=%2210%22 width=%224%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%221%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%222%22 y=%2211%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%235cf0e8%22/%3E%3Crect x=%228%22 y=%2211%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%221%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%222%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%223%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%224%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%226%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%235cf0e8%22/%3E%3Crect x=%227%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%232aa8a0%22/%3E%3Crect x=%228%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%235cf0e8%22/%3E%3Crect x=%229%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2213%22 y=%2212%22 width=%223%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%222%22 y=%2213%22 width=%225%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%235cf0e8%22/%3E%3Crect x=%228%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23b4fff8%22/%3E%3Crect x=%229%22 y=%2213%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2214%22 width=%227%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%227%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23868686%22/%3E%3Crect x=%228%22 y=%2214%22 width=%228%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%220%22 y=%2215%22 width=%2212%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2212%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2213%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3Crect x=%2214%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%236e6e6e%22/%3E%3C/svg%3E", "stone": "data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22 shape-rendering=%22crispEdges%22%3E%3Crect x=%220%22 y=%220%22 width=%222%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%222%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%223%22 y=%220%22 width=%227%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2210%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2212%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2213%22 y=%220%22 width=%222%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2215%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%221%22 width=%222%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%222%22 y=%221%22 width=%223%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%225%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%226%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%227%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%228%22 y=%221%22 width=%222%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2210%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%221%22 width=%225%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%220%22 y=%222%22 width=%224%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%224%22 y=%222%22 width=%222%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%226%22 y=%222%22 width=%225%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2211%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2212%22 y=%222%22 width=%224%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%220%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%221%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%222%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%223%22 y=%223%22 width=%223%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%226%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%227%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%228%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%223%22 width=%223%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2212%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2213%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2214%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%2215%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%220%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%222%22 y=%224%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%224%22 y=%224%22 width=%228%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2212%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2213%22 y=%224%22 width=%223%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%220%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%221%22 y=%225%22 width=%227%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%228%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%2210%22 y=%225%22 width=%225%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2215%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%220%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%221%22 y=%226%22 width=%225%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%226%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%227%22 y=%226%22 width=%229%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%220%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%221%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%222%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%223%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%224%22 y=%227%22 width=%223%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%227%22 y=%227%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%2210%22 y=%227%22 width=%226%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%220%22 y=%228%22 width=%222%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%222%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%223%22 y=%228%22 width=%227%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2210%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%228%22 width=%222%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2213%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%228%22 width=%222%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%220%22 y=%229%22 width=%224%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%224%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%225%22 y=%229%22 width=%224%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%229%22 y=%229%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%229%22 width=%222%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2213%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%2214%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2215%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%220%22 y=%2210%22 width=%223%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%223%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%224%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%225%22 y=%2210%22 width=%2211%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%220%22 y=%2211%22 width=%228%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%228%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%229%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2210%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%2211%22 y=%2211%22 width=%225%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%220%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%222%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%223%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%224%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%225%22 y=%2212%22 width=%226%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2211%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%2212%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2213%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%220%22 y=%2213%22 width=%2216%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%220%22 y=%2214%22 width=%225%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%225%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%226%22 y=%2214%22 width=%2210%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%220%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23929292%22/%3E%3Crect x=%221%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%222%22 y=%2215%22 width=%222%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%224%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%225%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%226%22 y=%2215%22 width=%224%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2210%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2211%22 y=%2215%22 width=%222%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3Crect x=%2213%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23585858%22/%3E%3Crect x=%2214%22 y=%2215%22 width=%222%22 height=%221%22 fill=%22%237a7a7a%22/%3E%3C/svg%3E", "dirt": "data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22 shape-rendering=%22crispEdges%22%3E%3Crect x=%220%22 y=%220%22 width=%2210%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2210%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%2211%22 y=%220%22 width=%222%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2213%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%2214%22 y=%220%22 width=%222%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%220%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%221%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%222%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%223%22 y=%221%22 width=%223%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%226%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%227%22 y=%221%22 width=%222%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%229%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%2210%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%2211%22 y=%221%22 width=%224%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2215%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%220%22 y=%222%22 width=%225%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%225%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%226%22 y=%222%22 width=%224%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2210%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%2211%22 y=%222%22 width=%225%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%220%22 y=%223%22 width=%224%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%224%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%225%22 y=%223%22 width=%225%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2210%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%2211%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2212%22 y=%223%22 width=%222%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%2214%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2215%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%220%22 y=%224%22 width=%2211%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2211%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%2212%22 y=%224%22 width=%223%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2215%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%220%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%221%22 y=%225%22 width=%226%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%227%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%228%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%229%22 y=%225%22 width=%222%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%2211%22 y=%225%22 width=%225%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%220%22 y=%226%22 width=%222%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%222%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%223%22 y=%226%22 width=%224%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%227%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%228%22 y=%226%22 width=%224%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2212%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%2213%22 y=%226%22 width=%222%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2215%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%220%22 y=%227%22 width=%223%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%223%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%224%22 y=%227%22 width=%222%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%226%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%227%22 y=%227%22 width=%229%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%220%22 y=%228%22 width=%223%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%223%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%224%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%225%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%226%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%227%22 y=%228%22 width=%226%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2213%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%2214%22 y=%228%22 width=%222%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%220%22 y=%229%22 width=%223%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%223%22 y=%229%22 width=%2213%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%220%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%221%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%222%22 y=%2210%22 width=%224%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%226%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%227%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%228%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%229%22 y=%2210%22 width=%226%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2215%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%220%22 y=%2211%22 width=%226%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%226%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%227%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%228%22 y=%2211%22 width=%223%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2211%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%2212%22 y=%2211%22 width=%224%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%220%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%221%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%222%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%223%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%225%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%226%22 y=%2212%22 width=%223%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%229%22 y=%2212%22 width=%224%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2213%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%2214%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%220%22 y=%2213%22 width=%224%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%224%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%225%22 y=%2213%22 width=%2210%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2215%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%220%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%221%22 y=%2214%22 width=%2215%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%220%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%221%22 y=%2215%22 width=%222%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%223%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%224%22 y=%2215%22 width=%225%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%229%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%2210%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2211%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3Crect x=%2212%22 y=%2215%22 width=%222%22 height=%221%22 fill=%22%23865e3c%22/%3E%3Crect x=%2214%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%236a472a%22/%3E%3Crect x=%2215%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%23a0764f%22/%3E%3C/svg%3E", "log": "data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22 shape-rendering=%22crispEdges%22%3E%3Crect x=%220%22 y=%220%22 width=%2216%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%220%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%221%22 y=%221%22 width=%2214%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2215%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%220%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%221%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%222%22 y=%222%22 width=%2212%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2214%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2215%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%220%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%221%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%222%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%223%22 y=%223%22 width=%229%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2212%22 y=%223%22 width=%222%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2214%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2215%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%220%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%221%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%222%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%223%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%224%22 y=%224%22 width=%226%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2210%22 y=%224%22 width=%222%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2212%22 y=%224%22 width=%222%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2214%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2215%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%220%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%221%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%222%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%223%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%224%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%225%22 y=%225%22 width=%224%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%229%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2210%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2211%22 y=%225%22 width=%222%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2213%22 y=%225%22 width=%222%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2215%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%220%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%221%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%222%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%223%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%224%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%225%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%226%22 y=%226%22 width=%223%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%229%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2210%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2211%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2212%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2213%22 y=%226%22 width=%222%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2215%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%220%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%221%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%222%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%223%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%224%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%225%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%226%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%227%22 y=%227%22 width=%223%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2210%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2211%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2212%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2213%22 y=%227%22 width=%222%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2215%22 y=%227%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%220%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%221%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%222%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%223%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%224%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%225%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%226%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%227%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%228%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%229%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2210%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2211%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2212%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2213%22 y=%228%22 width=%222%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2215%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%220%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%221%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%222%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%223%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%224%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%225%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%226%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%227%22 y=%229%22 width=%223%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2210%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2211%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2212%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2213%22 y=%229%22 width=%222%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2215%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%220%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%221%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%222%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%223%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%224%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%225%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%226%22 y=%2210%22 width=%223%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%229%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2210%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2211%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2212%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2213%22 y=%2210%22 width=%222%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2215%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%220%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%221%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%222%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%223%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%224%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%225%22 y=%2211%22 width=%224%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%229%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2210%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2211%22 y=%2211%22 width=%222%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2213%22 y=%2211%22 width=%222%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2215%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%220%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%221%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%222%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%223%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%224%22 y=%2212%22 width=%226%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2210%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2212%22 y=%2212%22 width=%222%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2214%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2215%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%220%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%221%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%222%22 y=%2213%22 width=%223%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%225%22 y=%2213%22 width=%226%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2211%22 y=%2213%22 width=%223%22 height=%221%22 fill=%22%237d5f35%22/%3E%3Crect x=%2214%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2215%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%220%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%221%22 y=%2214%22 width=%2214%22 height=%221%22 fill=%22%239b7a4a%22/%3E%3Crect x=%2215%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%234a3318%22/%3E%3Crect x=%220%22 y=%2215%22 width=%2216%22 height=%221%22 fill=%22%234a3318%22/%3E%3C/svg%3E", "planks": "data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22 shape-rendering=%22crispEdges%22%3E%3Crect x=%220%22 y=%220%22 width=%2216%22 height=%221%22 fill=%22%235e4424%22/%3E%3Crect x=%220%22 y=%221%22 width=%2216%22 height=%221%22 fill=%22%23b48a52%22/%3E%3Crect x=%220%22 y=%222%22 width=%2216%22 height=%221%22 fill=%22%23b48a52%22/%3E%3Crect x=%220%22 y=%223%22 width=%2216%22 height=%221%22 fill=%22%235e4424%22/%3E%3Crect x=%220%22 y=%224%22 width=%2216%22 height=%221%22 fill=%22%23a87f4a%22/%3E%3Crect x=%220%22 y=%225%22 width=%2216%22 height=%221%22 fill=%22%23a87f4a%22/%3E%3Crect x=%220%22 y=%226%22 width=%2216%22 height=%221%22 fill=%22%235e4424%22/%3E%3Crect x=%220%22 y=%227%22 width=%2216%22 height=%221%22 fill=%22%23b48a52%22/%3E%3Crect x=%220%22 y=%228%22 width=%2216%22 height=%221%22 fill=%22%23b48a52%22/%3E%3Crect x=%220%22 y=%229%22 width=%2216%22 height=%221%22 fill=%22%235e4424%22/%3E%3Crect x=%220%22 y=%2210%22 width=%2216%22 height=%221%22 fill=%22%23a87f4a%22/%3E%3Crect x=%220%22 y=%2211%22 width=%2216%22 height=%221%22 fill=%22%23a87f4a%22/%3E%3Crect x=%220%22 y=%2212%22 width=%2216%22 height=%221%22 fill=%22%235e4424%22/%3E%3Crect x=%220%22 y=%2213%22 width=%2216%22 height=%221%22 fill=%22%23b48a52%22/%3E%3Crect x=%220%22 y=%2214%22 width=%2216%22 height=%221%22 fill=%22%23b48a52%22/%3E%3Crect x=%220%22 y=%2215%22 width=%2216%22 height=%221%22 fill=%22%235e4424%22/%3E%3C/svg%3E", "obsidian": "data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22 shape-rendering=%22crispEdges%22%3E%3Crect x=%220%22 y=%220%22 width=%222%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%222%22 y=%220%22 width=%223%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%225%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%226%22 y=%220%22 width=%229%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2215%22 y=%220%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%220%22 y=%221%22 width=%222%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%222%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%223%22 y=%221%22 width=%224%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%227%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%228%22 y=%221%22 width=%224%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2212%22 y=%221%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%2213%22 y=%221%22 width=%223%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%220%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%221%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%222%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%223%22 y=%222%22 width=%229%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2212%22 y=%222%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%2213%22 y=%222%22 width=%223%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%220%22 y=%223%22 width=%222%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%222%22 y=%223%22 width=%223%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%225%22 y=%223%22 width=%226%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2211%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%2212%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2213%22 y=%223%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%2214%22 y=%223%22 width=%222%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%220%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%221%22 y=%224%22 width=%223%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%224%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%225%22 y=%224%22 width=%226%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2211%22 y=%224%22 width=%222%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%2213%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%2214%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%2215%22 y=%224%22 width=%221%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%220%22 y=%225%22 width=%2210%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2210%22 y=%225%22 width=%222%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%2212%22 y=%225%22 width=%223%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2215%22 y=%225%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%220%22 y=%226%22 width=%223%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%223%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%224%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%225%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%226%22 y=%226%22 width=%223%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%229%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%2210%22 y=%226%22 width=%222%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2212%22 y=%226%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%2213%22 y=%226%22 width=%223%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%220%22 y=%227%22 width=%2216%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%220%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%221%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%222%22 y=%228%22 width=%224%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%226%22 y=%228%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%227%22 y=%228%22 width=%229%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%220%22 y=%229%22 width=%222%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%222%22 y=%229%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%223%22 y=%229%22 width=%2213%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%220%22 y=%2210%22 width=%222%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%222%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%223%22 y=%2210%22 width=%224%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%227%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%228%22 y=%2210%22 width=%222%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2210%22 y=%2210%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%2211%22 y=%2210%22 width=%223%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2214%22 y=%2210%22 width=%222%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%220%22 y=%2211%22 width=%2212%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2212%22 y=%2211%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%2213%22 y=%2211%22 width=%223%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%220%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%221%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%222%22 y=%2212%22 width=%2212%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2214%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%2215%22 y=%2212%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%220%22 y=%2213%22 width=%222%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%222%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%223%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%224%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%225%22 y=%2213%22 width=%222%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%227%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%228%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%229%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%2210%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2211%22 y=%2213%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%2212%22 y=%2213%22 width=%224%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%220%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%221%22 y=%2214%22 width=%2210%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2211%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%2212%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%2213%22 y=%2214%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%2214%22 y=%2214%22 width=%222%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%220%22 y=%2215%22 width=%223%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%223%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%232e1f4a%22/%3E%3Crect x=%224%22 y=%2215%22 width=%222%22 height=%221%22 fill=%22%23170f26%22/%3E%3Crect x=%226%22 y=%2215%22 width=%221%22 height=%221%22 fill=%22%230c0714%22/%3E%3Crect x=%227%22 y=%2215%22 width=%229%22 height=%221%22 fill=%22%23170f26%22/%3E%3C/svg%3E"};
function pixOf(name) {
  if (PIXICON[name]) return PIXICON[name];
  var base = name.replace(/^deepslate_/, '');
  return PIXICON[base] || null;
}
var oreSel = [];
var ORE_LABELS = {"coal_ore": "فحم", "iron_ore": "حديد", "copper_ore": "نحاس", "gold_ore": "ذهب", "redstone_ore": "ريدستون", "lapis_ore": "لازورد", "emerald_ore": "زمرد", "diamond_ore": "الماس"};
function renderOres() { renderPicked(); }
function renderPicked() {
  var box = $('oreChips');
  if (!box) return;
  box.textContent = '';
  if (!oreSel.length) { box.appendChild(el('span', 'hint', 'للتعدين: ما اخترت شي، البوت يعدن أي أور. اضغط "＋ للتعدين" على أي مورد.')); return; }
  oreSel.forEach(function (n) {
    var c = el('button', 'chip on', (ARNAME[n] || n) + '  ✕');
    c.onclick = function () { togOre(n); };
    box.appendChild(c);
  });
}
function togOre(n) {
  if (!needSel()) return;
  var i = oreSel.indexOf(n);
  if (i === -1) oreSel.push(n); else oreSel.splice(i, 1);
  socket.emit('ores:set', { id: sel, list: oreSel });
  renderPicked();
  renderResources();
}
socket.on('ores', function (d) { if (d.id !== sel) return; oreSel = d.list || []; renderOres(); });
setInterval(function () { if (sel) socket.emit('ores:get', { id: sel }); }, 4000);
function renderResources() {
  var cat = catalog[sel];
  var chips = $('resChips'), grid = $('resGrid');
  chips.textContent = ''; grid.textContent = '';
  var f = fleet[sel];
  if (!cat) { $('resHint').textContent = f && f.status === 'connected' ? 'جاري تحميل قائمة البلوكات...' : 'اتصل بالبوت أولاً لتحميل قائمة البلوكات حسب إصدار السيرفر'; return; }
  var cats = ['الكل'];
  cat.forEach(function (it) { if (cats.indexOf(it.c) === -1) cats.push(it.c); });
  cats.forEach(function (c) {
    var b = el('button', 'chip' + (c === pickCat ? ' on' : ''), (CATICON[c] || '📚') + ' ' + c);
    b.onclick = function () { pickCat = c; renderResources(); };
    chips.appendChild(b);
  });
  var q = $('resSearch').value.trim();
  var shown = 0;
  for (var i = 0; i < cat.length && shown < 250; i++) {
    var it = cat[i];
    if (pickCat !== 'الكل' && it.c !== pickCat) continue;
    if (!matchItem(it, q)) continue;
    shown++;
    (function (it2) {
      var ic = iconFor(it2.n, it2.c);
      var b = el('button', 'res' + (pickName === it2.n ? ' on' : ''));
      var px = pixOf(it2.n);
      if (px) { var im = document.createElement('img'); im.src = px; im.alt = it2.n; b.appendChild(im); } else b.appendChild(el('span', 'ic', ic));
      b.appendChild(el('span', 'nm', ARNAME[it2.n] || it2.d || it2.n));
      b.appendChild(el('small', '', it2.n));
      var on2 = oreSel.indexOf(it2.n) !== -1;
      var tg = el('span', 'tg' + (on2 ? ' on' : ''), on2 ? '✓ للتعدين' : '＋ للتعدين');
      tg.onclick = function (ev) { ev.stopPropagation(); togOre(it2.n); };
      b.appendChild(tg);
      b.onclick = function () { pickName = it2.n; $('resSel').textContent = 'المختار: ' + ic + ' ' + (ARNAME[it2.n] || it2.d) + ' (' + it2.n + ')'; renderResources(); };
      grid.appendChild(b);
    })(it);
  }
  $('resHint').textContent = shown + ' نتيجة' + (shown >= 250 ? ' (حسّن البحث لعرض المزيد)' : '');
}
$('resSearch').oninput = renderResources;
var qb = document.querySelectorAll('button[data-q]');
for (var qi = 0; qi < qb.length; qi++) qb[qi].onclick = function () { $('resQty').value = this.getAttribute('data-q'); };
$('btnGather').onclick = function () {
  if (!pickName) { toast('اختر المورد أولاً من القائمة'); return; }
  socket.emit('gather', { id: sel, name: pickName, qty: $('resQty').value, chunks: $('resChunks').value, explore: $('resExplore').checked });
};
$('btnGatherStop').onclick = function () { socket.emit('cmd', { id: sel, name: 'stop' }); };
$('btnGatherResume').onclick = function () { socket.emit('resumeGather', sel); };
try { var sc = localStorage.getItem('resChunks'); if (sc) $('resChunks').value = sc; } catch (e) { }
$('resChunks').onchange = function () { try { localStorage.setItem('resChunks', this.value); } catch (e) { } };

// ---------- الحقيبة والجدولة ----------
var invSig = '';
function renderInv() {
  var inv = detail.inv || [];
  var sig = JSON.stringify(inv) + JSON.stringify(detail.armor || []) + (detail.held || '');
  if (sig === invSig) return; invSig = sig;
  var names = ['خوذة', 'درع', 'بنطلون', 'حذاء']; var al = [];
  (detail.armor || []).forEach(function (a, i) { al.push(names[i] + ': ' + (a || 'لا يوجد')); });
  $('armorLine').textContent = al.join(' | ') + (detail.held ? ' | في اليد: ' + detail.held : '');
  var box = $('inv'); box.textContent = '';
  var agg = {};
  inv.forEach(function (i) { if (!agg[i.n]) agg[i.n] = { n: i.n, d: i.d, c: 0 }; agg[i.n].c += i.c; });
  Object.keys(agg).forEach(function (k) {
    var it = agg[k]; var d = el('div', 'item');
    d.appendChild(el('b', '', (it.d || it.n) + ' × ' + it.c));
    var a = el('div', 'acts');
    var b1 = el('button', 'small', 'ألقِ 1'); b1.onclick = function () { emit('inv', { action: 'toss', name: it.n, count: 1 }); };
    var b2 = el('button', 'small danger', 'ألقِ الكل'); b2.onclick = function () { emit('inv', { action: 'toss', name: it.n, all: true }); };
    var b3 = el('button', 'small', 'جهّز'); b3.onclick = function () { emit('inv', { action: 'equip', name: it.n }); };
    a.appendChild(b1); a.appendChild(b2); a.appendChild(b3); d.appendChild(a); box.appendChild(d);
  });
  if (!inv.length) box.appendChild(el('div', 'hint', 'الحقيبة فارغة أو البوت غير متصل'));
}
var schSig = '';
function renderSched() {
  var list = detail.sched || []; var sig = JSON.stringify(list);
  if (sig === schSig) return; schSig = sig;
  var box = $('schList'); box.textContent = '';
  list.forEach(function (s) {
    var d = el('div', 'sch');
    d.appendChild(el('span', '', s.cmd + ' ' + (s.args || []).join(' ') + ' — كل ' + s.every + ' دقيقة'));
    var b = el('button', 'small danger', 'حذف'); b.onclick = function () { emit('delSched', { sid: s.sid }); };
    d.appendChild(b); box.appendChild(d);
  });
}

// ---------- الخريطة ----------
function drawMap(cv, m, ents, yaw, cone, targets) {
  var ctx = cv.getContext('2d'); var n = m.r * 2 + 1; var s = cv.width / n;
  ctx.clearRect(0, 0, cv.width, cv.height);
  for (var i = 0; i < m.cells.length; i++) { ctx.fillStyle = m.pal[m.cells[i]]; ctx.fillRect((i % n) * s, Math.floor(i / n) * s, s + 0.5, s + 0.5); }
  var cx = (m.r + 0.5) * s, cy = (m.r + 0.5) * s;
  ctx.strokeStyle = 'rgba(255,255,255,0.15)'; ctx.lineWidth = 1;
  for (var rr = 5; rr <= m.r; rr += 5) { ctx.beginPath(); ctx.arc(cx, cy, rr * s, 0, 6.3); ctx.stroke(); }
  ctx.fillStyle = 'rgba(255,255,255,0.7)'; ctx.font = 'bold 13px sans-serif'; ctx.fillText('N', cx - 4, 14);
  if (cone) {
    var ang = Math.atan2(-Math.cos(yaw), -Math.sin(yaw));
    ctx.fillStyle = 'rgba(255,255,255,0.18)'; ctx.beginPath(); ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, cv.width * 0.6, ang - 0.6, ang + 0.6); ctx.closePath(); ctx.fill();
  }
  (targets || []).forEach(function (t) {
    var dx = t.x - m.cx, dz = t.z - m.cz;
    if (Math.abs(dx) > m.r || Math.abs(dz) > m.r) return;
    var px = cx + dx * s, pz = cy + dz * s;
    ctx.fillStyle = '#ffd24a'; ctx.strokeStyle = '#000'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(px, pz - s); ctx.lineTo(px + s, pz); ctx.lineTo(px, pz + s); ctx.lineTo(px - s, pz); ctx.closePath(); ctx.fill(); ctx.stroke();
  });
  var colors = { p: '#4f9cff', h: '#ff4040', m: '#3ecf6e', i: '#ffd24a' };
  (ents || []).forEach(function (e) {
    if (Math.abs(e.x) > m.r || Math.abs(e.z) > m.r) return;
    ctx.fillStyle = colors[e.t] || '#fff';
    var r2 = e.t === 'i' ? s * 0.25 : s * 0.5;
    ctx.beginPath(); ctx.arc(cx + e.x * s, cy + e.z * s, Math.max(2, r2), 0, 6.3); ctx.fill();
    if (e.t === 'p') { ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke(); }
  });
  var a2 = Math.atan2(-Math.cos(yaw), -Math.sin(yaw));
  ctx.save(); ctx.translate(cx, cy); ctx.rotate(a2);
  ctx.fillStyle = '#fff'; ctx.strokeStyle = '#000'; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(s * 1.4, 0); ctx.lineTo(-s * 0.9, s * 0.9); ctx.lineTo(-s * 0.9, -s * 0.9); ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.restore();
}
function renderMap() {
  if (detail.map) lastMap = detail.map;
  var f = fleet[sel];
  if (lastMap) drawMap($('map'), lastMap, detail.ents, detail.yaw || 0, false, f && f.gather && f.mode === 'mining' ? f.gather.nearest : []);
}
function drawPath(pts) {
  var cv = $('pathCanvas'); cv.className = 'map';
  var ctx = cv.getContext('2d'); ctx.fillStyle = '#070a0e'; ctx.fillRect(0, 0, cv.width, cv.height);
  if (pts.length < 2) { ctx.fillStyle = '#8795a5'; ctx.font = '16px sans-serif'; ctx.fillText('لا توجد بيانات مسار كافية بعد', 120, 240); return; }
  var minx = 1e9, maxx = -1e9, minz = 1e9, maxz = -1e9;
  pts.forEach(function (p) { minx = Math.min(minx, p[0]); maxx = Math.max(maxx, p[0]); minz = Math.min(minz, p[1]); maxz = Math.max(maxz, p[1]); });
  var span = Math.max(maxx - minx, maxz - minz, 10); var sc = (cv.width - 40) / span;
  var ox = 20 + ((span - (maxx - minx)) * sc) / 2, oz = 20 + ((span - (maxz - minz)) * sc) / 2;
  var X = function (x) { return ox + (x - minx) * sc; }; var Z = function (z) { return oz + (z - minz) * sc; };
  var t0 = pts[0][2], t1 = pts[pts.length - 1][2];
  for (var i = 1; i < pts.length; i++) {
    var f = (pts[i][2] - t0) / Math.max(1, t1 - t0);
    ctx.strokeStyle = 'hsl(' + Math.round(200 - f * 160) + ',90%,60%)'; ctx.lineWidth = 2.5;
    ctx.beginPath(); ctx.moveTo(X(pts[i - 1][0]), Z(pts[i - 1][1])); ctx.lineTo(X(pts[i][0]), Z(pts[i][1])); ctx.stroke();
  }
  ctx.fillStyle = '#3ecf6e'; ctx.beginPath(); ctx.arc(X(pts[0][0]), Z(pts[0][1]), 6, 0, 6.3); ctx.fill();
  ctx.fillStyle = '#ef5350'; ctx.beginPath(); ctx.arc(X(pts[pts.length - 1][0]), Z(pts[pts.length - 1][1]), 6, 0, 6.3); ctx.fill();
  ctx.fillStyle = '#e9eef4'; ctx.font = '13px sans-serif'; ctx.fillText('أخضر = البداية | أحمر = الآن', 14, 18);
}

// ---------- أحداث السوكت ----------
socket.on('init', function (d) {
  fleet = {}; order = [];
  d.fleet.forEach(function (f) { fleet[f.id] = f; order.push(f.id); });
  sel = d.sel; $('chat').textContent = ''; (d.logs || []).forEach(addLine);
  if (sel && fleet[sel]) fillForm(fleet[sel]);
  renderAll();
});
socket.on('fleet', function (list) {
  var ids = list.map(function (f) { return f.id; });
  fleet = {}; list.forEach(function (f) { fleet[f.id] = f; }); order = ids;
  if (!sel || !fleet[sel]) { sel = order[0] || null; if (sel) { socket.emit('select', sel); fillForm(fleet[sel]); } }
  renderCards(); renderPanel(); ensureCatalog();
});
socket.on('detail', function (d) {
  if (d.id !== sel) return;
  detail = d; renderMap(); renderInv(); renderSched();
  var f = fleet[sel];
  if (f) { $('free').textContent = d.free !== undefined ? ('فارغ: ' + d.free + ' خانة') : '-'; if (f.pos) $('loc').textContent = (DIMS[f.dim] || f.dim || '') + (d.biome ? ' - ' + d.biome : ''); }
});
socket.on('log', function (e) { if (e.id === sel) addLine(e); });
socket.on('logs', function (d) { if (d.id === sel) { $('chat').textContent = ''; d.logs.forEach(addLine); } });
socket.on('alert', function (a) { toast(a.text); });
socket.on('selected', function (id) { sel = id; if (id) { socket.emit('select', id); refreshQuick(); } });
socket.on('catalog', function (d) { catalog[d.id] = d.items; if (d.id === sel) renderResources(); });
socket.on('snap', function (s) {
  if (s.id !== sel) return;
  var cv = document.createElement('canvas'); cv.width = 392; cv.height = 392;
  drawMap(cv, s.map, s.ents, s.yaw, true, []);
  var ctx = cv.getContext('2d');
  ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(0, 0, 392, 22); ctx.fillStyle = '#fff'; ctx.font = '13px sans-serif';
  ctx.fillText(new Date(s.t).toLocaleTimeString() + ' | أمامه: ' + (s.front || 'لا شيء'), 8, 15);
  var box = $('snaps'); box.insertBefore(cv, box.firstChild);
  while (box.children.length > 8) box.removeChild(box.lastChild);
  cv.onclick = function () { var a = document.createElement('a'); a.href = cv.toDataURL(); a.download = 'snapshot.png'; a.click(); };
});
socket.on('path', function (d) { if (d.id === sel) drawPath(d.pts); });
socket.on('viewer', function (d) {
  if (d.id !== sel) return;
  var fr = $('viewerFrame'); fr.className = ''; fr.src = 'http://' + location.hostname + ':' + d.port;
  $('btnViewerClose').className = 'danger small';
});

// ---------- الأزرار ----------
$('btnConnect').onclick = function () { socket.emit('connectBot', sel); };
$('btnDisconnect').onclick = function () { socket.emit('disconnectBot', sel); $('viewerFrame').className = 'off'; $('btnViewerClose').className = 'danger small off'; };
$('btnStop').onclick = function () { socket.emit('cmd', { id: sel, name: 'stop' }); };
$('btnRename').onclick = function () { var f = fleet[sel]; if (!f) return; var l = prompt('الاسم الجديد:', f.label); if (l) socket.emit('rename', { id: sel, label: l }); };
$('btnRemove').onclick = function () { if (confirm('حذف هذا البوت من الأسطول؟')) socket.emit('removeBot', sel); };
$('btnSave').onclick = function () { socket.emit('updateBot', { id: sel, host: $('host').value, port: $('port').value, username: $('username').value, owner: $('owner').value, owners: $('owners').value, version: $('version').value }); };
$('btnSnap').onclick = function () { socket.emit('snap', sel); };
$('btnPath').onclick = function () { socket.emit('getPath', sel); };
$('btnViewer').onclick = function () { socket.emit('viewer', sel); };
$('btnViewerClose').onclick = function () { socket.emit('viewerClose', sel); $('viewerFrame').className = 'off'; $('viewerFrame').src = 'about:blank'; this.className = 'danger small off'; };
$('btnChest').onclick = function () { socket.emit('cmd', { id: sel, name: 'chest' }); };
$('btnMine').onclick = function () { socket.emit('cmd', { id: sel, name: 'mine', args: [$('mineY').value, $('mineLen').value] }); };
$('btnWood').onclick = function () { socket.emit('cmd', { id: sel, name: 'wood', args: [$('woodN').value] }); };
$('btnBridge').onclick = function () { socket.emit('cmd', { id: sel, name: 'bridge', args: ['20'] }); };
$('btnSched').onclick = function () {
  var args = $('schArgs').value.trim().split(/\s+/).filter(Boolean);
  socket.emit('addSched', { id: sel, cmd: $('schCmd').value, every: $('schEvery').value, args: args });
};
setInterval(function () { if (sel && $('pathCanvas').className === 'map') socket.emit('getPath', sel); }, 5000);

var cmdBtns = document.querySelectorAll('button[data-cmd]');
for (var i = 0; i < cmdBtns.length; i++) cmdBtns[i].onclick = function () { socket.emit('cmd', { id: sel, name: this.getAttribute('data-cmd') }); };
var setBoxes = document.querySelectorAll('input[data-set]');
for (var j = 0; j < setBoxes.length; j++) setBoxes[j].onchange = function () { socket.emit('setting', { id: sel, key: this.getAttribute('data-set'), value: this.checked }); };

var holds = {};
var ctlBtns = document.querySelectorAll('button[data-ctl]');
function startHold(dir) { socket.emit('ctl', { id: sel, dir: dir, on: true }); clearInterval(holds[dir]); holds[dir] = setInterval(function () { socket.emit('ctl', { id: sel, dir: dir, on: true }); }, 400); }
function endHold(dir) { clearInterval(holds[dir]); socket.emit('ctl', { id: sel, dir: dir, on: false }); }
for (var k = 0; k < ctlBtns.length; k++) {
  (function (btn) {
    var dir = btn.getAttribute('data-ctl');
    btn.addEventListener('pointerdown', function (e) { e.preventDefault(); startHold(dir); });
    btn.addEventListener('pointerup', function () { endHold(dir); });
    btn.addEventListener('pointerleave', function () { endHold(dir); });
    btn.addEventListener('pointercancel', function () { endHold(dir); });
    btn.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  })(ctlBtns[k]);
}
var lookBtns = document.querySelectorAll('button[data-look]');
for (var m = 0; m < lookBtns.length; m++) lookBtns[m].onclick = function () { socket.emit('look', { id: sel, dir: this.getAttribute('data-look') }); };

// ---------- Litematica ----------
function renderLite(d) {
  var st = $('liteStatus'), mt = $('liteMats'), bar = $('liteBar');
  st.textContent = ''; mt.textContent = '';
  if (!d || !d.loaded) { st.appendChild(el('div', 'hint', 'لم يُرفع مخطط بعد')); bar.style.width = '0'; $('liteBuild').textContent = '▶️ ابدأ البناء'; return; }
  var pct = d.total ? Math.min(100, Math.round((d.done + d.skipped) * 100 / d.total)) : 0;
  bar.style.width = pct + '%';
  st.appendChild(el('div', '', d.name));
  st.appendChild(el('div', 'hint', d.total + ' بلوك • تم ' + d.done + ' • تخطّى ' + d.skipped + (d.wrong ? ' • اتجاه غلط ' + d.wrong : '') + ' • ' + pct + '%'));
  var s2;
  if (d.building) s2 = d.paused ? '⏸️ متوقف مؤقتاً: تنقصه مواد' : '🔨 يبني الآن — الطبقة ' + (d.layer || 1) + ' من ' + d.layers;
  else if (d.total && d.cursor >= d.total) s2 = '✅ اكتمل البناء';
  else if (d.cursor > 0) s2 = '⏯️ متوقف عند الطبقة ' + (d.layer || 1) + '، يمكنك الاستكمال';
  else s2 = 'جاهز (' + d.layers + ' طبقة)';
  st.appendChild(el('div', 'hint', s2));
  if (d.missing && d.missing.length) st.appendChild(el('div', 'hint', 'ناقص: ' + d.missing.slice(0, 8).map(function (m) { return m.name + ' ×' + m.missing; }).join('، ')));
  (d.materials || []).forEach(function (m) {
    var it = el('div', 'item');
    it.appendChild(el('b', '', iconFor(m.name, 'بناء وزينة') + ' ' + m.name));
    var t = el('div', '', m.have + ' / ' + m.need);
    t.style.color = m.have < m.need ? 'var(--bad)' : 'var(--ok)';
    it.appendChild(t); mt.appendChild(it);
  });
  $('liteBuild').textContent = (!d.building && d.cursor > 0 && d.cursor < d.total) ? '⏯️ استكمال البناء' : '▶️ ابدأ البناء';
}
socket.on('lite', function (d) { if (d && d.id === sel) renderLite(d); });
$('liteFile').onchange = function () {
  var f = this.files && this.files[0];
  if (!f) return;
  if (!sel) { toast('اختر بوت أولاً'); return; }
  if (f.size > 12 * 1024 * 1024) { toast('الملف كبير (الحد 12 ميجا)'); return; }
  var r = new FileReader();
  r.onload = function () {
    socket.emit('lite:upload', { id: sel, name: f.name, data: String(r.result).split(',')[1] || '' });
    toast('جاري تحليل الملف...');
  };
  r.readAsDataURL(f);
};
function liteOrigin() { return { id: sel, x: $('liteX').value, y: $('liteY').value, z: $('liteZ').value, rot: $('liteRot').value }; }
$('liteHere').onclick = function () {
  var f = fleet[sel];
  if (!f || !f.pos) { toast('البوت غير متصل'); return; }
  $('liteX').value = Math.floor(f.pos.x); $('liteY').value = Math.floor(f.pos.y); $('liteZ').value = Math.floor(f.pos.z);
};
$('liteCheck').onclick = function () { if (sel) socket.emit('lite:check', liteOrigin()); };
$('liteBuild').onclick = function () { if (sel) socket.emit('lite:build', liteOrigin()); };
$('liteStop').onclick = function () { if (sel) socket.emit('lite:stop', { id: sel }); };

function sendMsg() { var v = $('msg').value; if (!v.trim()) return; socket.emit('chat', { id: sel, text: v }); $('msg').value = ''; }
$('btnSend').onclick = sendMsg;
$('msg').onkeydown = function (e) { if (e.key === 'Enter') sendMsg(); };
var PIX_BASE = ["................", ".......aa.......", ".......oo.......", "..oooooooooooo..", ".occcccccccccco.", ".occcccccccccco.", ".occeecccceecco.", ".occeecccceecco.", ".occcccccccccco.", ".occcmmmmmmccco.", ".occcccccccccco.", "..oooooooooooo..", ".oCCo......oCCo.", ".oCCo......oCCo.", "..oooo....oooo..", "................"];
var PIX_OVER = {"pick": [[12, 10, "b"], [13, 9, "i"], [14, 8, "i"], [15, 7, "i"], [13, 10, "i"], [14, 9, "i"]], "sword": [[14, 4, "s"], [15, 3, "s"], [14, 5, "s"], [13, 6, "h"], [14, 6, "h"], [12, 7, "b"]], "shield": [[0, 8, "h"], [1, 8, "h"], [0, 9, "b"], [1, 9, "b"], [0, 10, "h"], [1, 10, "h"], [0, 11, "b"]], "block": [[12, 11, "d"], [13, 11, "d"], [12, 12, "d"], [13, 12, "d"], [12, 10, "g"], [13, 10, "g"]], "food": [[13, 10, "f"], [14, 10, "f"], [14, 11, "f"], [13, 9, "w"]]};
var PIX_PAL = {c:'#5fb8e6', C:'#2f7fb0', e:'#eaf7ff', m:'#0b1a24', a:'#f2c14e', o:'#1b1b1f', w:'#f4f4f7', p:'#f29ab8', k:'#0b0b0e', t:'#ffffff', i:'#a9b4c2', b:'#7a4f2a', s:'#dfe8f5', h:'#c9a227', d:'#8b5a2b', g:'#4caf50', f:'#e05a3c'};
var pixFrame = 0, pixKey = '';
function pixOverlayFor(mode, task) {
  var t = (String(mode || '') + ' ' + String(task || '')).toLowerCase();
  if (/fight|retreat|قتال|انسحاب|attack/.test(t)) return ['sword', 'shield'];
  if (/build|bridge|بناء|جسر|climb|صعود|demolish|تكسير/.test(t)) return ['block'];
  if (/eat|أكل|صيد|hunt/.test(t)) return ['food'];
  if (/mine|mining|dig|xray|جمع|تعدين|حفر|wood|escape|pick/.test(t)) return ['pick'];
  return [];
}
function drawPix(mode, task) {
  var cv = document.getElementById('pixCanv');
  if (!cv) return;
  var ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, 16, 16);
  var bob = pixFrame ? -1 : 0;
  for (var y = 0; y < 16; y++) for (var x = 0; x < 16; x++) {
    var ch = PIX_BASE[y][x];
    if (ch === '.') continue;
    ctx.fillStyle = PIX_PAL[ch]; ctx.fillRect(x, y + bob, 1, 1);
  }
  pixOverlayFor(mode, task).forEach(function (name) {
    (PIX_OVER[name] || []).forEach(function (p) {
      ctx.fillStyle = PIX_PAL[p[2]]; ctx.fillRect(p[0], p[1] + bob, 1, 1);
    });
  });
}
function renderPixel() {
  var f = (typeof fleet !== 'undefined' && sel && fleet[sel]) ? fleet[sel] : null;
  var name = $('pixName'), txt = $('pixTxt');
  if (!f) { name.textContent = 'لا يوجد بوت محدد'; txt.textContent = 'اختر بوت من الأسطول'; drawPix('idle', ''); return; }
  var mode = f.mode || 'idle', task = f.task || '';
  name.textContent = f.label || f.id;
  txt.textContent = (f.status === 'connected' ? 'متصل' : 'غير متصل') + ' • ' + (task || mode);
  var key = mode + '|' + task + '|' + pixFrame;
  if (key !== pixKey) { pixKey = key; drawPix(mode, task); }
}
setInterval(function () { pixFrame ^= 1; pixKey = ''; renderPixel(); }, 500);
// ---------- Area Mining + Quick Commands + Task Recovery ----------
function needSel() { if (!sel) { toast('اختر بوت أولاً'); return false; } return true; }
function areaBox() { return { id: sel, x1: $('a_x1').value, y1: $('a_y1').value, z1: $('a_z1').value, x2: $('a_x2').value, y2: $('a_y2').value, z2: $('a_z2').value }; }
$('areaStart').onclick = function () { if (needSel()) socket.emit('area:start', areaBox()); };
$('areaStop').onclick = function () { if (needSel()) socket.emit('area:stop', { id: sel }); };
socket.on('area', function (d) {
  if (d.id !== sel) return;
  $('areaBar').style.width = d.pct + '%';
  var st = { running: 'جاري التكسير', done: 'خلص ✅', stopped: 'متوقف (محفوظ للاستئناف)', error: 'خطأ' }[d.state] || d.state;
  $('areaTxt').textContent = st + ' • ' + d.done + ' / ' + d.total + ' بلوك • ' + d.pct + '%';
});

// ---------- Enchant Manager ----------
var ENC_LABEL = { sword: 'سيف', pickaxe: 'معول', axe: 'فأس', shovel: 'مجرفة', helmet: 'خوذة', chestplate: 'صدرية', leggings: 'بنطال', boots: 'حذاء', bow: 'قوس', crossbow: 'نشّابة', shield: 'درع', fishing_rod: 'قصبة صيد', trident: 'رمح' };
var encKinds = null, encTargets = [], encLoaded = false, encLastSel = null;

function encRender() {
  var box = $('encList');
  if (!box) return;
  box.innerHTML = '';
  if (!encTargets.length) box.appendChild(el('div', 'hint', 'ما فيه أغراض بعد. اختر غرض واضغط إضافة.'));
  encTargets.forEach(function (t, ti) {
    var wrap = el('div', 'card', '');
    wrap.style.marginBottom = '8px';
    var head = el('div', '', ENC_LABEL[t.kind] || t.kind);
    head.style.fontWeight = 'bold';
    var del = el('button', 'danger', '🗑️ حذف الغرض');
    del.style.marginRight = '8px';
    del.onclick = function () { encTargets.splice(ti, 1); encRender(); };
    head.appendChild(del);
    wrap.appendChild(head);
    var opts = (encKinds && encKinds[t.kind]) || [];
    if (!opts.length) wrap.appendChild(el('div', 'hint', 'ما فيه تطويرات متاحة لهذا الغرض'));
    opts.forEach(function (e) {
      var row = el('div', '', '');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;margin:4px 0';
      var cb = el('input', '', '');
      cb.type = 'checkbox';
      cb.checked = t.enchants[e.name] !== undefined;
      var nm = el('span', '', e.name);
      nm.style.flex = '1';
      var sl = el('select', '', '');
      for (var l = 1; l <= e.max; l++) { var o = el('option', '', String(l)); o.value = String(l); sl.appendChild(o); }
      sl.value = String(t.enchants[e.name] || 1);
      sl.disabled = !cb.checked;
      cb.onchange = function () {
        if (cb.checked) t.enchants[e.name] = parseInt(sl.value, 10) || 1; else delete t.enchants[e.name];
        sl.disabled = !cb.checked;
      };
      sl.onchange = function () { if (t.enchants[e.name] !== undefined) t.enchants[e.name] = parseInt(sl.value, 10); };
      row.appendChild(cb); row.appendChild(nm); row.appendChild(sl);
      wrap.appendChild(row);
    });
    box.appendChild(wrap);
  });
}

function encRenderStatus(st) {
  var box = $('encStatus');
  if (!box || !st) return;
  var h = '<div class="hint">XP الحالي: <b>' + st.xp + '</b> • كتب مطلوبة بالحقيبة: <b>' + st.books.wanted + '</b> • كتب غير معينة: <b>' + st.books.other + '</b>' + (st.running ? ' • 🟢 يشتغل' : '') + '</div>';
  if (!st.targets.length) h += '<div class="hint">احفظ الأغراض أولاً عشان تظهر الحالة</div>';
  st.targets.forEach(function (t) {
    h += '<div class="card" style="margin:6px 0"><b>' + esc(ENC_LABEL[t.kind] || t.kind) + '</b>';
    if (!t.items.length) h += '<div class="hint">الغرض مو موجود في الحقيبة</div>';
    t.items.forEach(function (it) {
      var txt = it.done ? '✅ مكتمل' : '⏳ ناقص: ' + it.missing.map(function (m) { return m.name + ' ' + m.lvl; }).join('، ');
      h += '<div class="hint">' + esc(it.name) + ' — ' + txt + '</div>';
    });
    h += '</div>';
  });
  box.innerHTML = h;
}

$('encAdd').onclick = function () {
  if (!needSel()) return;
  encTargets.push({ id: 't' + Date.now().toString(36), kind: $('encKind').value, enchants: {} });
  encRender();
};
$('encSave').onclick = function () {
  if (!needSel()) return;
  socket.emit('ench:save', { id: sel, targets: encTargets });
  toast('تم حفظ Enchant Manager');
};
$('encStart').onclick = function () {
  if (!needSel()) return;
  socket.emit('ench:save', { id: sel, targets: encTargets });
  socket.emit('ench:start', { id: sel });
};
$('encStop').onclick = function () { if (!needSel()) return; socket.emit('ench:stop', { id: sel }); };

setInterval(function () {
  if (!sel) return;
  if (sel !== encLastSel) {
    encLastSel = sel; encKinds = null; encTargets = []; encLoaded = false;
    encRender();
    socket.emit('ench:catalog', { id: sel });
  }
  socket.emit('ench:status', { id: sel });
}, 2000);

socket.on('ench:catalog', function (d) { if (d.id !== sel) return; encKinds = d.kinds; encRender(); });
socket.on('ench:status', function (d) {
  if (d.id !== sel) return;
  if (!encLoaded && d.targets) { encTargets = JSON.parse(JSON.stringify(d.targets)); encLoaded = true; encRender(); }
  encRenderStatus(d.status);
});

// طي وفتح الأقسام بالضغط على العنوان
document.querySelectorAll('.card > h2').forEach(function (h) {
  h.addEventListener('click', function () { h.parentElement.classList.toggle('folded'); });
});
var qTpl = {};
function qText(key, vals) {
  var t = qTpl[key] || '';
  Object.keys(vals || {}).forEach(function (k) { t = t.split('{' + k + '}').join(vals[k]); });
  return t;
}
function qPreview(text) { $('qPreview').textContent = 'المعاينة: ' + (text || '—'); }
var qBusy = false, qBusyT = null;
function qRelease() { qBusy = false; clearTimeout(qBusyT); }
function qSend(text) {
  if (!needSel()) return;
  if (!text) return toast('الأمر فاضي');
  if (qBusy) return;            // ضغطة ثانية أثناء التنفيذ: نتجاهلها
  qBusy = true;
  qBusyT = setTimeout(qRelease, 3000);
  socket.emit('qcmd', { id: sel, text: text });
}
socket.on('qres', qRelease);
$('qTpa').onclick = function () { var p = $('q_players').value; if (!p) return toast('اختر لاعب'); qSend(qText('tpa', { player: p })); };
$('qSethome').onclick = function () { var n = $('q_home').value.trim(); if (!n) return toast('اكتب اسم المنزل'); qSend(qText('sethome', { name: n })); };
$('qHomes').onclick = function () { qSend(qText('homes', {})); };
$('qHome').onclick = function () {
  if (!needSel()) return;
  var n = $('q_homes').value;
  if (!n) return toast('اختر منزل (أو اضغط My Homes)');
  if (n.indexOf('البيت (!home)') !== -1) { socket.emit('cmd', { id: sel, name: 'return', args: [] }); return toast('أرجع للبيت...'); }
  qSend(qText('home', { name: n }));
};
$('q_players').onmousedown = function () { refreshQuick(); };
$('q_homes').onmousedown = function () { refreshQuick(); };
$('qAccept').onclick = function () { qSend(qText('tpaccept', {})); };
$('qDeny').onclick = function () { qSend(qText('tpdeny', {})); };
$('qBack').onclick = function () { qSend(qText('back', {})); };
$('q_players').onchange = function () { qPreview(qText('tpa', { player: this.value })); };
$('q_home').oninput = function () { qPreview(qText('sethome', { name: this.value.trim() || '…' })); };
socket.on('qplayers', function (d) { if (d.id !== sel) return; $('q_players').innerHTML = d.list.map(function (n) { return '<option>' + esc(n) + '</option>'; }).join(''); });
socket.on('qhomes', function (d) { if (d.id !== sel) return; $('q_homes').innerHTML = d.list.map(function (n) { return '<option>' + esc(n) + '</option>'; }).join(''); });
socket.on('qtpl', function (d) { if (d.id === sel) { qTpl = d.tpl; fillTpl(); } });
socket.on('qres', function (d) {
  if (d.id !== sel) return;
  $('qRes').textContent = d.ok ? ('✅ أُرسل: ' + d.text) : ('❌ ' + d.err + ' — ' + d.text);
});
function fillTpl() {
  $('t_tpa').value = qTpl.tpa || ''; $('t_sethome').value = qTpl.sethome || ''; $('t_homes').value = qTpl.homes || '';
  $('t_home').value = qTpl.home || ''; $('t_tpaccept').value = qTpl.tpaccept || ''; $('t_tpdeny').value = qTpl.tpdeny || ''; $('t_back').value = qTpl.back || '';
}
$('qSaveTpl').onclick = function () {
  if (!needSel()) return;
  socket.emit('qtpl', { id: sel, tpl: { tpa: $('t_tpa').value, sethome: $('t_sethome').value, homes: $('t_homes').value, home: $('t_home').value, tpaccept: $('t_tpaccept').value, tpdeny: $('t_tpdeny').value, back: $('t_back').value } });
  toast('تم حفظ القوالب ✅');
};
function refreshQuick() { if (sel) { socket.emit('qplayers', { id: sel }); } }
setInterval(refreshQuick, 4000);

// استعادة المهام
function renderRecover(list) {
  var m = $('recModal');
  if (!list || !list.length) { m.style.display = 'none'; return; }
  $('recList').innerHTML = list.map(function (t) {
    var when = new Date(t.savedAt).toLocaleString('ar-EG');
    return '<div class="card" style="margin-bottom:8px"><b>' + esc(t.id) + '</b><div class="hint">تكسير منطقة • ' + t.done + ' / ' + t.total + ' (' + t.pct + '%) • آخر حفظ: ' + when + '</div>'
      + '<div class="grid3" style="margin-top:6px"><button class="primary" data-rres="' + esc(t.id) + '">Resume</button><button data-rcan="' + esc(t.id) + '">Cancel</button><button class="danger" data-rclr="' + esc(t.id) + '">Clear Saved Task</button></div></div>';
  }).join('');
  document.querySelectorAll('[data-rres]').forEach(function (b) { b.onclick = function () { socket.emit('recover:resume', { id: b.dataset.rres }); }; });
  document.querySelectorAll('[data-rcan]').forEach(function (b) { b.onclick = function () { socket.emit('recover:cancel', { id: b.dataset.rcan }); }; });
  document.querySelectorAll('[data-rclr]').forEach(function (b) { b.onclick = function () { socket.emit('recover:cancel', { id: b.dataset.rclr }); }; });
  m.style.display = 'flex';
}
socket.on('recover', renderRecover);
$('recClose').onclick = function () { $('recModal').style.display = 'none'; };
socket.emit('recover:list');
</script>
</body>
</html>
HTML_END*/
