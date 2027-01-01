// 인계 데이터 저장소 (Cloudflare D1)
// 인계·할 일·유효기간·메모·답글·확인·정보 카드는 모두 items 표에 한 줄씩 JSON으로 저장해요.
import { stamp, today, addDays, randomHex } from './util.js';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, tbl TEXT NOT NULL, data TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS items_tbl ON items (tbl)`,
  `CREATE TABLE IF NOT EXISTS images (name TEXT PRIMARY KEY, type TEXT NOT NULL, data BLOB NOT NULL, created TEXT)`,
  `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, login TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, pw TEXT NOT NULL,
     role TEXT NOT NULL DEFAULT 'user', active INTEGER NOT NULL DEFAULT 1, fails INTEGER NOT NULL DEFAULT 0, lock_until INTEGER NOT NULL DEFAULT 0, created TEXT)`,
  `CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, kind TEXT NOT NULL, user_id TEXT, expires INTEGER NOT NULL, created TEXT)`,
  `CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
];
let ready = false;
export async function ensureSchema(db) {
  if (ready) return;
  await db.batch(SCHEMA.map(s => db.prepare(s)));
  ready = true;
}

// ----- 설정값 (kv) -----
export async function kvGet(db, k, fallback = null) {
  const r = await db.prepare('SELECT v FROM kv WHERE k = ?').bind(k).first();
  if (!r) return fallback;
  try { return JSON.parse(r.v); } catch (e) { return fallback; }
}
export async function kvSet(db, k, v) {
  await db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, JSON.stringify(v)).run();
}
// 병원 위치 (관리자가 [데이터] 탭에서 정함). 처음 값: 병원에서 측정한 좌표
export const DEFAULT_PLACE = { lat: 35.85586, lon: 128.53924, radius: 1500 };
export const getPlace = db => kvGet(db, 'place', DEFAULT_PLACE);

// ----- 인계 데이터 -----
export const TABLES = ['handoff', 'task', 'expiry', 'memo', 'reply', 'sign', 'info'];
const DONE_TABLES = ['handoff', 'task', 'expiry', 'memo'];
// 고칠 수 있는 칸 (그 밖의 칸은 서버가 정함)
const FIELDS = ['date', 'kind', 'pin', 'flash', 'shift', 'text', 'note', 'item', 'place', 'to', 'title', 'order', 'parent'];
const RECENT_DAYS = 14, SIGN_DAYS = 45, MAX_TEXT = 3000;

const cleanImgs = a => (Array.isArray(a) ? a : []).map(String).filter(n => /^img-[a-z0-9-]+\.(png|jpe?g)$/i.test(n)).slice(0, 12);
const clip = v => String(v == null ? '' : v).replace(/\r\n?/g, '\n').slice(0, MAX_TEXT);
const newId = () => Date.now().toString(36) + randomHex(3);

async function allRows(db) {
  const { results } = await db.prepare('SELECT tbl, data FROM items').all();
  const out = {}; TABLES.forEach(t => out[t] = []);
  for (const r of results) { try { if (out[r.tbl]) out[r.tbl].push(JSON.parse(r.data)); } catch (e) {} }
  return out;
}
async function getItem(db, t, id) {
  const r = await db.prepare('SELECT data FROM items WHERE id = ? AND tbl = ?').bind(String(id || ''), t).first();
  return r ? JSON.parse(r.data) : null;
}
const putItem = (db, t, x) => db.prepare('INSERT INTO items (id, tbl, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data').bind(x.id, t, JSON.stringify(x)).run();

// 이름 고르기 버튼: 이름 목록 + 계정 이름 + 최근 30일 안에 쓰거나 확인한 사람
function nameList(db, all, listed, users) {
  const c = {}, cut = addDays(today(), -30);
  const add = (n, d) => { n = String(n || '').trim(); if (n && n.length <= 10 && !/^\(/.test(n) && String(d || '') >= cut) c[n] = (c[n] || 0) + 1; };
  all.sign.forEach(x => !x.del && add(x.name, x.date));
  ['handoff', 'task', 'memo'].forEach(t => all[t].forEach(x => !x.del && add(x.by, x.created)));
  const list = listed.slice();
  users.forEach(n => { if (!list.includes(n)) list.push(n); });
  Object.keys(c).sort((a, b) => c[b] - c[a]).forEach(n => { if (!list.includes(n)) list.push(n); });
  return list.slice(0, 60);
}

// 화면에서 보내는 요청 처리. name = 지금 쓰는 사람
export async function handle(db, p, name) {
  const now = stamp();
  if (p.action === 'load') {
    const all = await allRows(db);
    const cut = addDays(today(), -RECENT_DAYS), signCut = addDays(today(), -SIGN_DAYS), alive = x => !x.del;
    const r = { ok: true, now, today: today() }, keep = {};
    DONE_TABLES.forEach(t => {
      r[t] = all[t].filter(x => alive(x) && (t === 'handoff' || !x.done || String(x.done).slice(0, 10) >= cut));   // 인계는 달별로 보니까 전부
      r[t].forEach(x => keep[x.id] = 1);
    });
    r.reply = all.reply.filter(x => alive(x) && keep[x.parent]);
    r.sign = all.sign.filter(x => alive(x) && x.date >= signCut);
    r.info = all.info.filter(alive);
    const users = (await db.prepare('SELECT name FROM users WHERE active = 1').all()).results.map(u => u.name);
    const listed = await kvGet(db, 'names', []);
    r.listed = listed;   // [데이터] 탭에서 고치는 이름 목록 그대로
    r.names = nameList(db, all, listed, users);
    r.periods = await kvGet(db, 'periods', []);
    r.seen = await kvGet(db, 'seen', {});
    return r;
  }
  if (p.action === 'archive') {
    const all = await allRows(db), q = String(p.q || '').toLowerCase(), month = String(p.month || '').slice(0, 7);
    const r = { ok: true }, keep = {}, alive = x => !x.del;
    DONE_TABLES.forEach(t => {
      r[t] = all[t].filter(x => alive(x) && (!month || String(x.date).slice(0, 7) === month || String(x.done || '').slice(0, 7) === month)
        && (!q || JSON.stringify(x).toLowerCase().includes(q))).slice(-800);
      r[t].forEach(x => keep[x.id] = 1);
    });
    r.reply = all.reply.filter(x => alive(x) && keep[x.parent]);
    r.sign = month ? all.sign.filter(x => alive(x) && String(x.date).slice(0, 7) === month) : [];
    return r;
  }
  if (!name) return { ok: false, err: 'name' };
  if (p.action === 'seen') {   // 이름별 마지막 접속 시각 (NEW 계산용)
    const seen = await kvGet(db, 'seen', {}); seen[name] = now; await kvSet(db, 'seen', seen); return { ok: true };
  }
  const t = p.table;
  if (!TABLES.includes(t)) return { ok: false, err: 'table' };
  if (p.action === 'add') {
    const it = p.item || {}, x = { id: newId(), by: name, created: now, done: '', doneBy: '', edited: '', del: '' };
    FIELDS.forEach(k => { if (it[k] != null) x[k] = clip(it[k]); });
    if (it.imgs) x.imgs = cleanImgs(it.imgs);
    if (t === 'sign') {
      x.name = name;
      const all = await allRows(db);
      const dup = all.sign.find(y => !y.del && y.date === x.date && y.shift === x.shift && y.name === name);
      if (dup) return { ok: true, item: dup };
    }
    if (t === 'handoff' && x.kind !== '공지') x.kind = '해결';
    if (t === 'memo' && !x.date) x.date = today();
    if (['handoff', 'task', 'memo', 'reply'].includes(t) && !String(x.text || '').trim()) return { ok: false, err: 'empty' };
    if (t === 'reply') { const par = (await getItem(db, 'handoff', x.parent)) || (await getItem(db, 'memo', x.parent)) || (await getItem(db, 'task', x.parent)); if (!par) return { ok: false, err: 'notfound' }; }
    await putItem(db, t, x);
    return { ok: true, item: x };
  }
  const x = await getItem(db, t, p.id);
  if (!x || x.del) return { ok: false, err: 'notfound' };
  if (p.action === 'update') {
    const f = p.fields || {};
    FIELDS.filter(k => k !== 'parent').forEach(k => { if (f[k] != null) x[k] = clip(f[k]); });
    if (Array.isArray(f.imgs)) x.imgs = cleanImgs(f.imgs);
    x.edited = now + ' ' + name;
  } else if (p.action === 'toggle') {
    if (!DONE_TABLES.includes(t)) return { ok: false, err: 'table' };
    x.done = p.done ? now : ''; x.doneBy = p.done ? name : '';
  } else if (p.action === 'remove') {
    x.del = now + ' ' + name;   // 진짜로 지우지 않고 표시만 (되살릴 수 있게)
  } else return { ok: false, err: 'action' };
  await putItem(db, t, x);
  return { ok: true, item: x };
}

// 이름 목록·개봉 후 기간 고치기
export async function setList(db, key, value) {
  if (key === 'names') await kvSet(db, 'names', (Array.isArray(value) ? value : []).map(n => String(n).trim().slice(0, 20)).filter(Boolean).slice(0, 100));
  else if (key === 'periods') await kvSet(db, 'periods', (Array.isArray(value) ? value : []).filter(p => p && p.item).slice(0, 200)
    .map(p => ({ item: String(p.item).slice(0, 60), period: String(p.period || '').slice(0, 60), place: String(p.place || '').slice(0, 60) })));
  else return { ok: false, err: 'bad' };
  return { ok: true };
}

// 백업 파일 불러오기 (관리자). 화면에서 여러 번에 나눠 보냄 (무료 요금제는 요청 한 번에 명령 50개까지)
// reset: 첫 조각이면 지금 데이터를 지우고 시작
export async function importChunk(db, d, reset) {
  const rows = [];
  for (const t of TABLES) for (const x of (Array.isArray(d[t]) ? d[t] : [])) {
    if (!x || !x.id) continue;
    const y = Object.assign({ done: '', doneBy: '', edited: '', del: '' }, x);
    if (y.imgs) y.imgs = cleanImgs(y.imgs);
    rows.push([String(y.id), t, JSON.stringify(y)]);
  }
  if (rows.length > 400) return { ok: false, err: 'bad' };
  const stmts = reset ? [db.prepare('DELETE FROM items')] : [];
  for (let i = 0; i < rows.length; i += 30) {   // 한 명령에 30줄씩 (D1은 명령 하나에 값 100개까지)
    const part = rows.slice(i, i + 30);
    stmts.push(db.prepare('INSERT OR REPLACE INTO items (id, tbl, data) VALUES ' + part.map(() => '(?, ?, ?)').join(', ')).bind(...part.flat()));
  }
  if (stmts.length) await db.batch(stmts);
  if (Array.isArray(d.names)) await setList(db, 'names', d.names);
  if (Array.isArray(d.periods)) await setList(db, 'periods', d.periods);
  if (d.seen && typeof d.seen === 'object') await kvSet(db, 'seen', d.seen);
  return { ok: true, count: rows.length };
}

// 백업 파일 내려받기: 지운 것까지 전부 + 설정값
export async function exportAll(db) {
  const all = await allRows(db);
  return { ok: true, ...all, names: await kvGet(db, 'names', []), periods: await kvGet(db, 'periods', []), seen: await kvGet(db, 'seen', {}), exported: stamp() };
}
