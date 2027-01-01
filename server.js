const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const store = require('./store');
const mountCloud = require('./cloud');

// Ник без символов, из которых можно собрать HTML/скрипт
const safeName = (v, max = 24) => String(v || '').replace(/[<>"'`&]/g, '').trim().slice(0, max);

const PORT = process.env.PORT || 3000;
const SAVE_FILE = path.join(__dirname, 'save.json'); // старый формат, читается один раз
const WORLD_KEY = 'ig:world';
const WIPE_VERSION = String(process.env.WIPE_VERSION || '1');

const PROD_TABLE = {
  1:  { scrap: 1,  fleet: 1  },
  2:  { scrap: 3,  fleet: 2  },
  3:  { scrap: 6,  fleet: 4  },
  4:  { scrap: 10, fleet: 7  },
  5:  { scrap: 16, fleet: 11 },
  6:  { scrap: 22, fleet: 15 },
  7:  { scrap: 30, fleet: 21 },
  8:  { scrap: 37, fleet: 26 },
  9:  { scrap: 44, fleet: 31 },
  10: { scrap: 50, fleet: 35 }
};

function getLevelProduction(level) {
  const l = Math.max(1, Math.floor(level || 1));
  const scrap = +Math.pow(1.2, l - 1).toFixed(3);
  if (PROD_TABLE[l]) return { scrap, fleet: PROD_TABLE[l].fleet };
  const extra = l - 10;
  return {
    scrap,
    fleet: Math.round(35 + extra * 6 + Math.pow(extra, 1.32) * 1.4)
  };
}

function getUpgradeCost(level) {
  return Math.round(60 * Math.pow(1.62, Math.max(0, (level || 1) - 1)));
}

function getXpForNextLevel(level) {
  return Math.round(100 * Math.pow(1.2, Math.max(0, (level || 1) - 1)));
}

function getLevelUpFleetReward(newLevel) {
  if (newLevel <= 20) return Math.round(10 * Math.pow(1.7, Math.max(0, newLevel - 2)));
  const at20 = 10 * Math.pow(1.7, 18);
  if (newLevel <= 40) return Math.round(at20 * Math.pow(1.4, newLevel - 20));
  const at40 = at20 * Math.pow(1.4, 20);
  return Math.round(at40 * Math.pow(1.2, newLevel - 40));
}

function calcPlanetRating(level) {
  return 0.5 * Math.pow(1.5, Math.max(0, (level || 1) - 1));
}

function calcPlayerRating(player) {
  const myPlanets = world.planets.filter(p => p.ownerId === player.id);
  const onPlanets = myPlanets.reduce((s, p) => s + (p.fleet || 0), 0);
  const inFlight = world.flights.filter(f => f.ownerId === player.id).reduce((s, f) => s + (f.ships || 0), 0);
  const fleetPts = (onPlanets + inFlight) * 0.005;
  const scrapPts = (player.totalScrapSpent || 0) * 0.002;
  const planetPts = myPlanets.reduce((s, p) => s + calcPlanetRating(p.level), 0);
  return +(fleetPts + scrapPts + planetPts).toFixed(2);
}

function getXpMult(attackerRating, defenderRating) {
  if (defenderRating >= attackerRating * 2) return 2;
  if (attackerRating >= defenderRating * 2) return 0;
  return 1;
}

const PLANET_NAMES = [
  'Ария', 'Лира', 'Норд', 'Вега', 'Кель', 'Орион', 'Сена', 'Мира',
  'Небула', 'Крио', 'Игнис', 'Солис', 'Тарс', 'Зета', 'Альта', 'Драко',
  'Нова', 'Корв', 'Фотон', 'Веста', 'Атлас', 'Цефей', 'Сириус', 'Капелла'
];
const PIRATE_NAMES = [
  'Логово Корсаров', 'База Пиратов', 'Крейсер Рейдеров', 'Тайник Флибустьеров',
  'Форт Контрабандистов', 'Убежище Чёрной Метки', 'Застава Разбойников'
];

function createFreshWorld() {
  const planets = [];
  for (let i = 0; i < 80; i++) {
    const angle = Math.random() * Math.PI * 2;
    const r = 10 + Math.sqrt(Math.random()) * 90;
    const x = +(Math.cos(angle) * r).toFixed(1);
    const y = +(Math.sin(angle) * r).toFixed(1);
    const isPirate = i < 12;
    const lvl = isPirate ? (1 + Math.floor(Math.random() * 6)) : (1 + Math.floor(Math.random() * 2));
    const fleet = isPirate
      ? Math.round(14 * Math.pow(1.45, lvl - 1) + Math.random() * 15)
      : Math.round(6 + Math.random() * 18);
    planets.push({
      id: 'pl_' + (i + 1),
      name: isPirate ? PIRATE_NAMES[i % PIRATE_NAMES.length] : PLANET_NAMES[i % PLANET_NAMES.length],
      x, y,
      level: lvl,
      fleet,
      ownerId: null,
      ownerType: isPirate ? 'pirate' : 'neutral',
      isCapital: false,
      rewardScrap: Math.round(lvl * 75 + fleet * 2)
    });
  }
  return { players: {}, planets, flights: [], chat: [], log: [] };
}

let world = createFreshWorld();
world.wipeVersion = WIPE_VERSION;

async function loadWorld() {
  // ошибка связи с хранилищем останавливает запуск: пустой мир не должен затереть данные
  let loaded = await store.get(WORLD_KEY);
  if (!loaded && fs.existsSync(SAVE_FILE)) {
    try { loaded = JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8')); }
    catch (e) { console.warn('Could not read save.json:', e.message); }
  }
  if (loaded && String(loaded.wipeVersion || '1') === WIPE_VERSION) {
    world = loaded;
    console.log('World loaded:', Object.keys(world.players).length, 'players');
  } else if (loaded) {
    console.log('WIPE_VERSION changed -> creating fresh world!');
  }
  world.wipeVersion = WIPE_VERSION;
  await saveWorldNow();
}

// не чаще раза в 5 минут (экономим лимит бесплатного хранилища) и при остановке сервера
async function saveWorldNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    await store.set(WORLD_KEY, world);
  } catch (e) {
    console.error('Save failed:', e.message);
  }
}
let saveTimer = null;
function saveWorld() {
  if (!saveTimer) saveTimer = setTimeout(saveWorldNow, 5 * 60 * 1000);
}
['SIGINT', 'SIGTERM'].forEach(sig => process.once(sig, () => { saveWorldNow().finally(() => process.exit(0)); }));

function pushLog(text, type = 'info') {
  world.log.unshift({ id: crypto.randomUUID(), time: Date.now(), text, type });
  if (world.log.length > 60) world.log.length = 60;
}

function isPlanetUnderAttack(planetId) {
  return world.flights.some(f => f.type === 'attack' && f.targetId === planetId);
}

function grantPlayerXp(player, shipsKilled) {
  const gain = Math.max(0, Math.floor(shipsKilled || 0));
  if (!gain) return;
  player.xp = (player.xp || 0) + gain;
  const capital = world.planets.find(p => p.ownerId === player.id && p.isCapital)
    || world.planets.find(p => p.ownerId === player.id);
  while (player.xp >= getXpForNextLevel(player.level)) {
    player.xp -= getXpForNextLevel(player.level);
    player.level += 1;
    player.talentPoints = (player.talentPoints || 0) + 1;
    const bonus = getLevelUpFleetReward(player.level);
    if (capital) capital.fleet += bonus;
    const cryRegular = 10;
    const cryMilestone = (player.level % 10 === 0) ? 200 : 0;
    player.crystals = (player.crystals || 0) + cryRegular + cryMilestone;
    player.speedFragments = (player.speedFragments || 0) + 1;
    pushLog(`${player.name} достиг ${player.level} ур. (+${bonus} флота на столицу)!`, 'upgrade');
  }
}

function getFleetSizeSpeedMult(ships) {
  const s = Math.max(1, Number(ships) || 1);
  if (s >= 1e12) return 0.30;
  if (s >= 1e11) return 0.40;
  if (s >= 1e9)  return 0.50;
  if (s >= 1e8)  return 0.60;
  if (s >= 1e6)  return 0.70;
  if (s >= 1e5)  return 0.80;
  if (s >= 1e3)  return 0.90;
  return 1.00;
}

function getFlightDurationSec(from, to, ships = 1) {
  const dist = Math.hypot((to.x || 0) - (from.x || 0), (to.y || 0) - (from.y || 0));
  const rawSec = (dist * 0.8 + 6) / 5; // +400% (x5) base speed
  return Math.max(2, Math.round(rawSec / getFleetSizeSpeedMult(ships)));
}

function respawnOnePirate() {
  const neutral = world.planets.filter(p => p.ownerType === 'neutral' && !p.isCapital);
  if (!neutral.length) return;
  const t = neutral[Math.floor(Math.random() * neutral.length)];
  const lvl = 1 + Math.floor(Math.random() * 6);
  const fleet = Math.round(14 * Math.pow(1.45, lvl - 1) + Math.random() * 15);
  t.ownerType = 'pirate';
  t.ownerId = null;
  t.name = PIRATE_NAMES[Math.floor(Math.random() * PIRATE_NAMES.length)];
  t.level = lvl;
  t.fleet = fleet;
  t.rewardScrap = Math.round(lvl * 85 + fleet * 2);
}

// 1-second authoritative server tick
setInterval(() => {
  const now = Date.now();
  // Production
  for (const p of world.planets) {
    if (p.ownerType === 'player' && p.ownerId && world.players[p.ownerId]) {
      const pl = world.players[p.ownerId];
      const prodMult = 1 + ((pl.talents?.production || 0) * 0.06);
      const prod = getLevelProduction(p.level);
      pl.scrap = (pl.scrap || 0) + prod.scrap * prodMult;
      p.fleet = (p.fleet || 0) + prod.fleet * prodMult;
    }
  }
  // Flights
  const remaining = [];
  for (const fl of world.flights) {
    if (now < fl.arrivesAt) {
      remaining.push(fl);
      continue;
    }
    const attacker = world.players[fl.ownerId];
    const target = world.planets.find(p => p.id === fl.targetId);
    if (!attacker || !target) continue;

    if (fl.type === 'transfer' && target.ownerId === attacker.id) {
      target.fleet += fl.ships;
      continue;
    }
    if (fl.type === 'attack') {
      const atkMult = 1 + ((attacker.talents?.attack || 0) * 0.05);
      const defOwner = target.ownerId ? world.players[target.ownerId] : null;
      const defBonus = defOwner ? (1 + ((defOwner.talents?.defense || 0) * 0.05)) : 1;
      const planetDefMult = 1 + (target.level - 1) * 0.12;
      const atkPow = fl.ships * atkMult;
      const defPow = target.fleet * planetDefMult * defBonus;
      const atkRating = calcPlayerRating(attacker);
      const defRating = defOwner ? calcPlayerRating(defOwner) : (target.fleet * 0.005 + calcPlanetRating(target.level));
      const xpMult = getXpMult(atkRating, defRating);

      if (atkPow > defPow) {
        const lossFrac = Math.min(0.65, Math.pow(defPow / Math.max(1, atkPow), 1.35) * 0.65);
        const losses = Math.min(fl.ships - 1, Math.round(fl.ships * lossFrac));
        const surv = Math.max(1, fl.ships - losses);
        const killed = Math.floor(target.fleet);
        const lootMult = 1 + ((attacker.talents?.lootAttack || 0) * 0.08);
        const lootScrap = Math.round((target.rewardScrap + target.fleet * 2.5) * lootMult);
        attacker.scrap += lootScrap;
        attacker.wins = (attacker.wins || 0) + 1;
        grantPlayerXp(attacker, Math.round(killed * xpMult));

        if (target.ownerType === 'pirate') {
          const cry = Math.min(50, Math.max(8, Math.round(8 + target.level * 5 + Math.random() * 8)));
          attacker.crystals = (attacker.crystals || 0) + cry;
          const frags = 2 + Math.floor(Math.random() * 4);
          attacker.speedFragments = (attacker.speedFragments || 0) + frags;
          pushLog(`☠️ ${attacker.name} разгромил пиратов (${target.name}): +${cry} крист., +${lootScrap} обл.`, 'loot');
          setTimeout(respawnOnePirate, 5000);
        } else {
          pushLog(`⚔️ ${attacker.name} захватил ${target.name} (+${Math.round(killed * xpMult)} оп., +${lootScrap} обл.)`, 'victory');
        }
        target.ownerType = 'player';
        target.ownerId = attacker.id;
        target.isCapital = false;
        target.fleet = surv;
      } else {
        // 20% dies, 80% immediately returns to attacker's capital
        const losses = Math.min(fl.ships, Math.round(fl.ships * 0.20));
        const surv = Math.max(0, fl.ships - losses);
        const cap = world.planets.find(p => p.ownerId === attacker.id && p.isCapital)
          || world.planets.find(p => p.ownerId === attacker.id);
        if (cap) cap.fleet += surv;
        if (defOwner) {
          const defLootMult = 1 + ((defOwner.talents?.lootDefense || 0) * 0.08);
          defOwner.scrap += Math.round(losses * 2.5 * defLootMult);
          grantPlayerXp(defOwner, Math.round(losses * getXpMult(defRating, atkRating)));
        }
        pushLog(`🛡 ${target.name} отбил атаку ${attacker.name} (погибло 20%: ${losses} кор.)`, 'defeat');
      }
    }
  }
  world.flights = remaining;
  broadcastState();
}, 1000);

setInterval(saveWorld, 60000);

const app = express();
app.get('/api/wipe-check', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ wipeVersion: WIPE_VERSION, players: Object.keys(world.players).length, storage: store.kind });
});
// Сжатая главная страница: в разы быстрее загрузка по мобильной сети
const INDEX_SRC = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const BUILD = crypto.createHash('sha1').update(INDEX_SRC).digest('hex').slice(0, 12);
const INDEX_HTML = INDEX_SRC.replace('</head>', () => `<script>window.__igBuild='${BUILD}'</script>\n</head>`);
const INDEX_GZ = zlib.gzipSync(INDEX_HTML, { level: 9 });
app.get(['/', '/index.html'], (req, res) => {
  if (!req.acceptsEncodings('gzip')) {
    res.set('Cache-Control', 'no-store');
    return res.type('html').send(INDEX_HTML);
  }
  res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store, no-cache, must-revalidate', 'Vary': 'Accept-Encoding' });
  res.end(INDEX_GZ);
});
app.use((req, res, next) => {
  if (req.path === '/' || req.path.endsWith('.html')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
  }
  next();
});
app.use('/img', express.static(path.join(__dirname, 'public', 'img'), { maxAge: '7d' }));
app.use(express.static(path.join(__dirname, 'public')));
mountCloud(app, WIPE_VERSION); // до общего express.json: тут свой лимит размера
app.use(express.json());
const regHits = new Map();
setInterval(() => regHits.clear(), 60000);
app.post('/api/register', async (req, res) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();
  regHits.set(ip, (regHits.get(ip) || 0) + 1);
  if (regHits.get(ip) > 5) return res.status(429).json({ ok: false });
  const { login, email, registeredAt } = req.body || {};
  const cleanLogin = safeName(login, 32);
  const cleanEmail = String(email || '').trim().slice(0, 100);
  if (!cleanLogin || !cleanEmail) return res.status(400).json({ ok: false });
  pushLog(`📝 Регистрация: ${cleanLogin}`, 'info'); // email в общий журнал не пишем
  // Add newly registered player to the live global leaderboard immediately
  const existingByName = Object.values(world.players).find(
    pl => String(pl.name || '').trim().toLowerCase() === cleanLogin.toLowerCase()
  );
  if (!existingByName) {
    const newId = 'reg_' + crypto.randomBytes(6).toString('hex');
    world.players[newId] = {
      id: newId,
      name: cleanLogin,
      email: cleanEmail,
      level: 1,
      scrap: 0,
      scrapSpent: 0,
      wins: 0,
      createdAt: Number(registeredAt) || Date.now(),
      isRegistered: true
    };
    saveWorld();
    if (typeof broadcastState === 'function') broadcastState();
  }
  const dateStr = new Date(registeredAt || Date.now()).toLocaleString('ru-RU');
  const msgText = `Зарегистрировался новый игрок:\nЛогин: ${cleanLogin}\nEmail: ${cleanEmail}\nДата: ${dateStr}`;
  console.log('[/api/register]', cleanLogin, cleanEmail, 'env:', {
    resend: !!process.env.RESEND_API_KEY,
    tg: !!(process.env.TG_BOT_TOKEN && process.env.TG_CHAT_ID),
    to: !!process.env.NOTIFY_EMAIL,
    smtp: !!(process.env.SMTP_USER && process.env.SMTP_PASS)
  });

  let sent = false;

  // 1. HTTPS Email via Resend API (WORKS on Render Free — bypasses blocked SMTP ports!)
  // Env vars: RESEND_API_KEY, NOTIFY_EMAIL
  if (process.env.RESEND_API_KEY && process.env.NOTIFY_EMAIL) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${process.env.RESEND_API_KEY.trim()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: (process.env.RESEND_FROM || 'Император Галактик <onboarding@resend.dev>').trim(),
          to: [process.env.NOTIFY_EMAIL.trim()],
          subject: `Император Галактик — новый игрок: ${cleanLogin}`,
          text: msgText
        })
      });
      const body = await r.text();
      if (r.ok) {
        console.log('Resend email SENT:', body);
        sent = true;
      } else {
        console.error('Resend email failed:', r.status, body);
      }
    } catch (err) {
      console.error('Resend email error:', err.message);
    }
  }

  // 2. HTTPS Telegram Bot notification (optional, WORKS on Render Free!)
  // Env vars: TG_BOT_TOKEN, TG_CHAT_ID
  if (process.env.TG_BOT_TOKEN && process.env.TG_CHAT_ID) {
    try {
      const tgUrl = `https://api.telegram.org/bot${process.env.TG_BOT_TOKEN.trim()}/sendMessage`;
      const tr = await fetch(tgUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: process.env.TG_CHAT_ID.trim(),
          text: `🚀 Император Галактик\n${msgText}`
        })
      });
      const tbody = await tr.text();
      if (tr.ok) {
        console.log('Telegram notify SENT');
        sent = true;
      } else {
        console.error('Telegram notify failed:', tr.status, tbody);
      }
    } catch (err) {
      console.error('Telegram notify error:', err.message);
    }
  }

  // 3. Fallback Gmail SMTP (only if no HTTPS provider is configured; blocked on Render Free)
  if (!sent && !process.env.RESEND_API_KEY && !(process.env.TG_BOT_TOKEN && process.env.TG_CHAT_ID)) {
    if (process.env.SMTP_USER && process.env.SMTP_PASS && process.env.NOTIFY_EMAIL) {
      try {
        const nodemailer = require('nodemailer');
        const transporter = nodemailer.createTransport({
          service: 'gmail',
          auth: { user: process.env.SMTP_USER.trim(), pass: process.env.SMTP_PASS.replace(/\s+/g, '') }
        });
        const info = await transporter.sendMail({
          from: process.env.SMTP_USER.trim(),
          to: process.env.NOTIFY_EMAIL.trim(),
          subject: `Император Галактик — новый игрок: ${cleanLogin}`,
          text: msgText
        });
        console.log('Gmail notify SENT:', info.messageId);
      } catch (err) {
        console.error('Gmail notify failed:', err.message);
      }
    } else {
      console.warn('Notify skipped: set RESEND_API_KEY+NOTIFY_EMAIL or TG_BOT_TOKEN+TG_CHAT_ID');
    }
  }
  res.json({ ok: true });
});

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

function publicSnapshot() {
  const byName = new Map();
  Object.values(world.players).forEach(pl => {
    const ss = pl.syncedStats || null;
    const rec = {
      id: pl.id,
      name: pl.name,
      level: ss ? Math.max(1, Math.floor(ss.level || 1)) : (pl.level || 1),
      planets: ss ? Math.max(1, Math.floor(ss.planets || 1)) : world.planets.filter(p => p.ownerId === pl.id).length,
      fleet: ss ? Math.max(0, Math.floor(ss.fleet || 0)) : Math.floor(world.planets.filter(p => p.ownerId === pl.id).reduce((s, p) => s + p.fleet, 0)),
      rating: ss ? Math.max(0, Number(ss.rating || 0)) : calcPlayerRating(pl),
      wins: ss ? Math.max(0, Math.floor(ss.wins || 0)) : (pl.wins || 0),
      createdAt: pl.createdAt || (ss && ss.createdAt) || null,
      capitalId: (world.planets.find(p => p.ownerId === pl.id && p.isCapital) || {}).id || ''
    };
    const key = String(rec.name || '').trim().toLowerCase();
    if (!key) return;
    const prev = byName.get(key);
    if (!prev || rec.rating > prev.rating) byName.set(key, rec);
  });
  const leaderboard = Array.from(byName.values()).sort((a, b) => b.rating - a.rating);

  return {
    now: Date.now(),
    wipeVersion: WIPE_VERSION,
    build: BUILD,
    leaderboard,
    chat: world.chat.slice(0, 30)
  };
}

function broadcastState() {
  const snap = publicSnapshot();
  for (const [sockId, sock] of io.sockets.sockets) {
    const pid = sock.data.playerId;
    const me = pid ? world.players[pid] : null;
    sock.emit('state', { ...snap, me: me ? {
      id: me.id, name: me.name, scrap: Math.floor(me.scrap), crystals: Math.floor(me.crystals || 0),
      level: me.level, xp: Math.floor(me.xp || 0), xpNeed: getXpForNextLevel(me.level),
      talentPoints: me.talentPoints || 0, talents: me.talents || {}
    } : null });
  }
}

io.on('connection', (socket) => {
  // Некорректный пакет от клиента не должен ронять весь сервер
  const on = (event, handler) => socket.on(event, (payload) => {
    try {
      handler(payload && typeof payload === 'object' ? payload : {});
    } catch (e) {
      console.error(`socket "${event}" error:`, e.message);
    }
  });
  on('sync_stats', (payload) => {
    // Обновлять можно только свою запись (после join), а не чужую по совпадению ника
    const pl = world.players[socket.data.playerId];
    const cleanName = safeName(payload.name, 32);
    if (!pl || !cleanName) return;
    pl.name = cleanName;
    pl.syncedStats = {
      level: Math.max(1, Math.floor(Number(payload.level) || 1)),
      planets: Math.max(1, Math.floor(Number(payload.planets) || 1)),
      fleet: Math.max(0, Math.floor(Number(payload.fleet) || 0)),
      rating: Math.max(0, Number(payload.rating) || 0),
      wins: Math.max(0, Math.floor(Number(payload.wins) || 0)),
      createdAt: Number(payload.createdAt) || pl.createdAt || Date.now()
    };
    pl.level = pl.syncedStats.level;
    pl.wins = pl.syncedStats.wins;
    saveWorld();
  });
  on('join', ({ name, token, createdAt }) => {
    const cleanName = safeName(name);
    if (!cleanName) return socket.emit('err', 'Введите никнейм.');
    // Вход по секретному токену. id виден всем в рейтинге и паролем быть не может;
    // старые записи без секрета принимаются по id один раз и сразу получают секрет.
    let player = token
      ? Object.values(world.players).find(p => p.secret === token)
        || (world.players[token] && !world.players[token].secret ? world.players[token] : null)
      : null;
    if (!player) {
      const id = crypto.randomUUID();
      const neutral = world.planets.filter(p => p.ownerType === 'neutral' && !p.isCapital);
      if (!neutral.length) return socket.emit('err', 'Нет свободных планет для старта.');
      const cap = neutral[Math.floor(Math.random() * neutral.length)];
      cap.ownerType = 'player';
      cap.ownerId = id;
      cap.isCapital = true;
      cap.level = 1;
      cap.fleet = 30;
      player = {
        id, name: cleanName, scrap: 150, crystals: 120, level: 1, xp: 0,
        talentPoints: 0, wins: 0, totalScrapSpent: 0,
        createdAt: Date.now(),
        talents: { attack: 0, defense: 0, production: 0, speed: 0, lootAttack: 0, lootDefense: 0 }
      };
      world.players[id] = player;
      pushLog(`🚀 Император ${cleanName} вступил в галактику (${cap.name})!`, 'info');
      saveWorld();
    } else {
      player.name = cleanName;
      if (!player.createdAt && createdAt) player.createdAt = Number(createdAt) || Date.now();
      if (!player.createdAt) player.createdAt = Date.now();
    }
    player.talents = player.talents || {};
    if (!player.secret) {
      player.secret = crypto.randomUUID();
      saveWorld();
    }
    socket.data.playerId = player.id;
    socket.emit('joined', { token: player.secret, id: player.id, name: player.name });
    broadcastState();
  });

  on('upgrade', ({ planetId }) => {
    const pid = socket.data.playerId;
    const pl = world.players[pid];
    const p = world.planets.find(x => x.id === planetId && x.ownerId === pid);
    if (!pl || !p) return;
    if (isPlanetUnderAttack(p.id)) return socket.emit('err', 'Планета под атакой — улучшать нельзя.');
    const cost = getUpgradeCost(p.level);
    if (pl.scrap < cost) return socket.emit('err', `Нужно ${cost} обломков.`);
    pl.scrap -= cost;
    pl.totalScrapSpent = (pl.totalScrapSpent || 0) + cost;
    p.level += 1;
    broadcastState();
  });

  on('dispatch', ({ originId, targetId, pct }) => {
    const pid = socket.data.playerId;
    const pl = world.players[pid];
    const origin = world.planets.find(x => x.id === originId && x.ownerId === pid);
    const target = world.planets.find(x => x.id === targetId);
    if (!pl || !origin || !target || origin.id === target.id) return;
    const isTransfer = target.ownerId === pid;
    if (!isTransfer && target.isCapital) return socket.emit('err', 'Нельзя атаковать столицу.');
    if (!isTransfer && target.ownerType === 'player' && target.ownerId && world.players[target.ownerId]) {
      const defR = calcPlayerRating(world.players[target.ownerId]);
      const atkR = calcPlayerRating(pl);
      if (atkR >= defR * 3) return socket.emit('err', 'Игрок в 3+ раза слабее вас — защита новичка!');
    }
    const ratio = [20, 50, 75, 100].includes(Number(pct)) ? Number(pct) / 100 : 0.5;
    const ships = Math.floor(origin.fleet * ratio);
    if (ships < 1) return socket.emit('err', 'Недостаточно кораблей.');
    origin.fleet -= ships;
    const spdMult = 1 + ((pl.talents?.speed || 0) * 0.06);
    const dur = Math.max(2, Math.round(getFlightDurationSec(origin, target, ships) / spdMult));
    world.flights.push({
      uid: crypto.randomUUID(),
      type: isTransfer ? 'transfer' : 'attack',
      ownerId: pid,
      originId: origin.id,
      targetId: target.id,
      ships,
      arrivesAt: Date.now() + dur * 1000
    });
    broadcastState();
  });

  on('talent', ({ id }) => {
    const pl = world.players[socket.data.playerId];
    if (!pl || (pl.talentPoints || 0) < 1) return;
    const allowed = ['attack', 'defense', 'production', 'speed', 'lootAttack', 'lootDefense'];
    if (!allowed.includes(id)) return;
    pl.talentPoints -= 1;
    pl.talents[id] = (pl.talents[id] || 0) + 1;
    broadcastState();
  });

  on('chat', ({ text }) => {
    const pl = world.players[socket.data.playerId];
    const clean = String(text || '').trim().slice(0, 180);
    if (!pl || !clean) return;
    const now = Date.now();
    if (now - (socket.data.lastChat || 0) < 800) return;
    socket.data.lastChat = now;
    world.chat.unshift({ time: Date.now(), playerId: pl.id, name: pl.name, text: clean });
    if (world.chat.length > 30) world.chat.length = 30;
    broadcastState();
  });
});

loadWorld().then(() => {
  server.listen(PORT, () => console.log(`Император Галактик онлайн-сервер запущен: http://localhost:${PORT} (хранилище: ${store.kind})`));
}).catch((e) => {
  console.error('Не удалось открыть хранилище:', e.message);
  process.exit(1);
});
