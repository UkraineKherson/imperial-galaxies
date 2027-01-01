// Постоянное хранилище. На Render бесплатный диск стирается, поэтому данные
// лежат в Upstash Redis (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN).
// Без этих переменных — обычные файлы (для запуска на своём ПК).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const URL_ = (process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const remote = Boolean(URL_ && TOKEN);

async function redis(cmd) {
  const r = await fetch(URL_, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(cmd),
    signal: AbortSignal.timeout(10000)
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || body.error) throw new Error(`Upstash ${r.status}: ${body.error || 'request failed'}`);
  return body.result;
}

const file = (key) => path.join(DIR, crypto.createHash('sha1').update(key).digest('hex') + '.json');

// null — записи нет; при ошибке связи бросает исключение (чтобы не затереть данные пустыми)
async function get(key) {
  if (remote) {
    const v = await redis(['GET', key]);
    return v ? JSON.parse(v) : null;
  }
  try {
    return JSON.parse(await fs.promises.readFile(file(key), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

async function set(key, value) {
  const text = JSON.stringify(value);
  if (remote) return redis(['SET', key, text]);
  await fs.promises.mkdir(DIR, { recursive: true });
  const tmp = `${file(key)}.${crypto.randomUUID()}.tmp`;
  await fs.promises.writeFile(tmp, text, 'utf8');
  await fs.promises.rename(tmp, file(key));
}

module.exports = { get, set, kind: remote ? 'upstash' : 'file' };
