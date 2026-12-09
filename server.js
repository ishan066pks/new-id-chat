// ID Chat: no phone, no email. Zero dependencies (Node 18+).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_FILE || path.join(__dirname, 'data.json');

// Storage: Turso (online database) if TURSO_URL is set, otherwise a local file.
const TURSO_URL = (process.env.TURSO_URL || '').replace(/^libsql:/, 'https:').replace(/\/$/, '');
async function sql(query, args = []) {
  const res = await fetch(TURSO_URL + '/v2/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.TURSO_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests: [
      { type: 'execute', stmt: { sql: query, args: args.map(value => ({ type: 'text', value })) } },
      { type: 'close' }
    ] }),
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) throw new Error('Database HTTP ' + res.status);
  const r = (await res.json()).results[0];
  if (r.type !== 'ok') throw new Error('Database error: ' + r.error?.message);
  return r.response.result.rows;
}

let db = { users: {}, messages: [] };
async function load() {
  if (TURSO_URL) {
    await sql('CREATE TABLE IF NOT EXISTS store (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
    const rows = await sql("SELECT data FROM store WHERE id = 'main'");
    if (rows.length) db = JSON.parse(rows[0][0].value);
  } else if (fs.existsSync(DATA)) db = JSON.parse(fs.readFileSync(DATA, 'utf8'));
}
async function write() {
  const json = JSON.stringify(db);
  if (TURSO_URL) {
    await sql("INSERT INTO store (id, data) VALUES ('main', ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data", [json]);
  } else {
    fs.writeFileSync(DATA + '.tmp', json);
    fs.renameSync(DATA + '.tmp', DATA);
  }
}
let timer = null, queue = Promise.resolve();
function flush() { // one write at a time, in order
  clearTimeout(timer); timer = null;
  return (queue = queue.then(write).catch(e => { console.error('Save failed, retrying:', e.message); save(5000); }));
}
function save(delay = 300) { if (!timer) timer = setTimeout(flush, delay); }
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => flush().then(() => process.exit(0)));

const online = new Map(); // id -> Set of open streams
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no look-alike characters
const newId = () => Array.from({ length: 8 }, () => ABC[crypto.randomInt(ABC.length)]).join('');

const hits = new Map();
function limited(key, max, ms) {
  const now = Date.now();
  let h = hits.get(key);
  if (!h || now > h.reset) hits.set(key, h = { n: 0, reset: now + ms });
  return ++h.n > max;
}
setInterval(() => { for (const [k, h] of hits) if (Date.now() > h.reset) hits.delete(k); }, 60000).unref();

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > 20000) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => {
      try { const o = JSON.parse(d || '{}'); resolve(o && typeof o === 'object' ? o : {}); }
      catch (e) { reject(e); }
    });
  });
}
// Secret key format: ID.random
function auth(req) {
  const key = (req.headers.authorization || '').replace(/^Bearer /, '');
  const id = key.split('.')[0];
  if (!Object.hasOwn(db.users, id)) return null;
  return db.users[id].hash === hash(key) ? id : null;
}
const pub = id => ({ id, name: db.users[id].name });
function push(id, event) {
  for (const res of online.get(id) || []) res.write(JSON.stringify(event) + '\n');
}

async function api(req, res, url) {
  // Behind a hosting proxy, set TRUST_PROXY=1 so limits apply per visitor.
  const ip = (process.env.TRUST_PROXY && req.headers['x-forwarded-for']?.split(',').pop().trim())
    || req.socket.remoteAddress;
  const route = req.method + ' ' + url.pathname;

  if (route === 'POST /api/register') {
    if (limited('reg:' + ip, 10, 3600000)) return send(res, 429, { error: 'Too many new accounts. Try later.' });
    const name = String((await readBody(req)).name || '').trim().slice(0, 30);
    if (!name) return send(res, 400, { error: 'Enter a name.' });
    let id; do id = newId(); while (Object.hasOwn(db.users, id));
    const key = id + '.' + crypto.randomBytes(24).toString('base64url');
    db.users[id] = { name, hash: hash(key), blocked: [] };
    save();
    return send(res, 200, { id, name, key });
  }

  const me = auth(req);
  if (!me) return send(res, 401, { error: 'Invalid secret key.' });
  const user = db.users[me];

  if (route === 'GET /api/me') {
    const messages = db.messages.filter(m => m.from === me || m.to === me);
    const ids = new Set(messages.map(m => (m.from === me ? m.to : m.from)));
    return send(res, 200, { ...pub(me), blocked: user.blocked, contacts: [...ids].map(pub), messages });
  }
  if (route === 'GET /api/user') {
    if (limited('find:' + me, 30, 60000)) return send(res, 429, { error: 'Slow down.' });
    const id = String(url.searchParams.get('id') || '').toUpperCase();
    if (!Object.hasOwn(db.users, id) || id === me) return send(res, 404, { error: 'No one found with that ID.' });
    return send(res, 200, pub(id));
  }
  if (route === 'POST /api/send') {
    if (limited('msg:' + me, 60, 60000)) return send(res, 429, { error: 'You are sending too fast.' });
    const body = await readBody(req);
    const to = String(body.to || '');
    const text = String(body.text || '').trim().slice(0, 2000);
    if (!Object.hasOwn(db.users, to) || to === me || !text) return send(res, 400, { error: 'Message not sent.' });
    if (user.blocked.includes(to) || db.users[to].blocked.includes(me)) return send(res, 403, { error: 'Message not delivered: blocked.' });
    const msg = { n: crypto.randomUUID(), from: me, to, text, at: Date.now() };
    db.messages.push(msg);
    save();
    push(to, { type: 'message', msg, peer: pub(me) });
    push(me, { type: 'message', msg, peer: pub(to) });
    return send(res, 200, { ok: true });
  }
  if (route === 'POST /api/block') {
    const body = await readBody(req);
    const id = String(body.id || '');
    if (!Object.hasOwn(db.users, id) || id === me) return send(res, 400, { error: 'Unknown ID.' });
    user.blocked = user.blocked.filter(x => x !== id);
    if (body.blocked) user.blocked.push(id);
    save();
    return send(res, 200, { blocked: user.blocked });
  }
  if (route === 'GET /api/stream') {
    const set = online.get(me) || new Set();
    if (set.size >= 5) return send(res, 429, { error: 'Too many open tabs.' });
    online.set(me, set.add(res));
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.write('\n');
    const ping = setInterval(() => res.write('\n'), 25000);
    res.on('close', () => { clearInterval(ping); set.delete(res); if (!set.size) online.delete(me); });
    return;
  }
  send(res, 404, { error: 'Not found.' });
}

const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(page);
    }
    res.writeHead(404); res.end('Not found');
  } catch (e) {
    if (!res.headersSent) send(res, 400, { error: 'Bad request.' });
  }
});
// Never start empty if the database cannot be read, or saved data could be overwritten.
load().then(
  () => server.listen(PORT, () => console.log('ID Chat running at http://localhost:' + PORT + (TURSO_URL ? ' (Turso storage)' : ' (file storage)'))),
  e => { console.error('Could not load data:', e.message); process.exit(1); }
);
