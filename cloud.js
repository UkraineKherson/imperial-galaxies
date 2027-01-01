// Облачные сохранения: аккаунт + прогресс игрока на сервере.
const crypto = require('crypto');
const zlib = require('zlib');
const express = require('express');
const store = require('./store');

const key = (login) => 'ig:acc:' + String(login || '').trim().toLowerCase().slice(0, 32);
const scrypt = (cred, salt) => crypto.scryptSync(String(cred), salt, 32).toString('hex');

module.exports = function mountCloud(app, WIPE_VERSION) {
  const hits = new Map();
  setInterval(() => hits.clear(), 10 * 60 * 1000).unref();
  const limited = (k, max) => {
    hits.set(k, (hits.get(k) || 0) + 1);
    return hits.get(k) > max;
  };

  // запросы к одному аккаунту выполняются по очереди
  const queues = new Map();
  const locked = (k, fn) => {
    const run = (queues.get(k) || Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => {}).then(() => { if (queues.get(k) === tail) queues.delete(k); });
    queues.set(k, tail);
    return run;
  };

  const unpack = (gz) => JSON.parse(zlib.gunzipSync(Buffer.from(gz, 'base64'), { maxOutputLength: 5e6 }).toString('utf8'));
  const pack = (obj) => zlib.gzipSync(JSON.stringify(obj)).toString('base64');

  // После вайпа прогресс отбрасывается; инвентарь-сейф и клан остаются
  function visibleData(acc) {
    if (!acc.data) return null;
    if (acc.wv === WIPE_VERSION) return acc.data;
    const { vault, clans } = unpack(acc.data);
    return pack({ vault, clans });
  }

  const route = (name, handler) => app.post('/api/cloud/' + name, express.json({ limit: '1mb' }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();
    const login = String(body.login || '').trim();
    if (login.length < 2 || login.length > 32) return res.status(400).json({ error: 'login' });
    try {
      await locked(key(login), () => handler(body, res, ip, login));
    } catch (e) {
      console.error(`cloud ${name}:`, e.message);
      if (!res.headersSent) res.status(503).json({ error: 'storage' });
    }
  });

  route('auth', async ({ cred, create }, res, ip, login) => {
    if (!cred) return res.status(400).json({ error: 'cred' });
    const failKey = 'fail:' + key(login);
    if ((hits.get(failKey) || 0) >= 15 || limited('auth:' + ip, 40)) return res.status(429).json({ error: 'slow' });
    let acc = await store.get(key(login));
    if (!acc) {
      if (!create) return res.status(404).json({ error: 'none' });
      if (limited('new:' + ip, 8)) return res.status(429).json({ error: 'slow' });
      const salt = crypto.randomBytes(12).toString('hex');
      acc = { login, salt, cred: scrypt(cred, salt), token: crypto.randomUUID(), rev: 0, wv: WIPE_VERSION, data: null };
      await store.set(key(login), acc);
    } else if (!crypto.timingSafeEqual(Buffer.from(acc.cred), Buffer.from(scrypt(cred, acc.salt)))) {
      limited(failKey, 15);
      return res.status(403).json({ error: 'password' });
    }
    res.json({ token: acc.token, rev: acc.rev, data: visibleData(acc), wipeVersion: WIPE_VERSION });
  });

  const owner = async (login, token, res) => {
    const acc = await store.get(key(login));
    if (acc && token === acc.token) return acc;
    res.status(403).json({ error: 'session' });
    return null;
  };

  route('load', async ({ token, rev }, res, ip, login) => {
    const acc = await owner(login, token, res);
    if (!acc) return;
    res.json({ rev: acc.rev, data: acc.rev === rev ? null : visibleData(acc), wipeVersion: WIPE_VERSION });
  });

  route('save', async ({ token, baseRev, wv, data }, res, ip, login) => {
    const acc = await owner(login, token, res);
    if (!acc) return;
    // вкладка, открытая до вайпа, не может вернуть старый прогресс
    if (String(wv) !== WIPE_VERSION) return res.status(409).json({ error: 'wiped', wipeVersion: WIPE_VERSION });
    if (baseRev !== acc.rev) return res.status(409).json({ error: 'conflict', rev: acc.rev, data: visibleData(acc) });
    if (typeof data !== 'string') return res.status(400).json({ error: 'data' });
    try { unpack(data); } catch (e) { return res.status(400).json({ error: 'data' }); }
    acc.data = data;
    acc.wv = WIPE_VERSION;
    acc.rev += 1;
    await store.set(key(login), acc);
    res.json({ rev: acc.rev });
  });
};
