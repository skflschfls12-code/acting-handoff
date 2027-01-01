// 액팅 인계 서버 – /api/ 로 오는 요청을 모두 여기서 처리
//
// 들어오는 방법은 두 가지:
//  · 병원 PC: 관리자가 한 번 '병원 PC로 등록'하면 그 PC는 로그인 없이 열림 (쿠키 ho_pc, 약 1년)
//  · 휴대폰: 아이디·비밀번호 + 병원 근처인지 위치 확인 → 그 근무가 끝날 때까지 열림 (쿠키 ho_s)
//    (관리자는 위치 확인 없이 로그인 가능 — 처음 PC 등록과 계정 관리를 위해)
import { json, getCookie, cookie, curShift, stamp, randomHex, hashPassword, sameText, distanceM } from '../../lib/util.js';
import { ensureSchema, handle, setList, importChunk, exportAll, getPlace, kvSet } from '../../lib/store.js';

const PC_DAYS = 400, GRACE_MS = 30 * 60e3, MAX_FAILS = 5, LOCK_MS = 10 * 60e3, MAX_IMG = 3 * 1024 * 1024;
const MAX_ACC = 3000;   // 휴대폰 위치 오차는 이만큼까지만 봐줌 (m)

export async function onRequest(ctx) {
  const { request, env } = ctx;
  if (!env.DB) return json({ ok: false, err: 'nodb', msg: 'Cloudflare 설정에서 D1 연결(변수 이름 DB) 확인 필요.' }, 500);
  const db = env.DB;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '');
  const method = request.method;

  // 다른 사이트에서 보낸 요청 막기
  if (method !== 'GET') {
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return json({ ok: false, err: 'origin' }, 403);
  }

  try {
    await ensureSchema(db);
    const who = await whoIsThis(db, request);
    const body = method === 'POST' && (request.headers.get('Content-Type') || '').includes('application/json') ? await request.json().catch(() => ({})) : {};

    // ----- 누구나 -----
    if (path === 'me' && method === 'GET') {
      const count = (await db.prepare('SELECT COUNT(*) AS n FROM users').first()).n;
      const s = curShift();
      const out = { ok: true, setup: count === 0, pc: who.pc, user: who.user && pick(who.user), shift: { date: s.date, shift: s.shift } };
      if (isAdmin(who)) out.place = await getPlace(db);
      return json(out);
    }
    if (path === 'setup' && method === 'POST') return await setupResponse(db, body);
    if (path === 'login' && method === 'POST') return await login(db, body, who);
    if (path === 'logout' && method === 'POST') {
      const t = getCookie(request, 'ho_s');
      if (t) await db.prepare('DELETE FROM sessions WHERE token = ?').bind(t).run();
      return json({ ok: true }, 200, { 'Set-Cookie': cookie('ho_s', '', 0) });
    }

    // ----- 여기부터는 들어온 사람만 (병원 PC 또는 로그인한 사람) -----
    if (!who.pc && !who.user) return json({ ok: false, err: 'login' }, 401);

    if (path === 'rpc' && method === 'POST') {
      // 비밀 기능 '반짝이기'는 관리자만
      if (!isAdmin(who)) { if (body.item) delete body.item.flash; if (body.fields) delete body.fields.flash; }
      // 이름: 로그인한 사람은 계정 이름, 병원 PC는 화면에서 고른 이름
      const name = who.user ? who.user.name : String(body.name || '').trim().slice(0, 20);
      if (body.action === 'setList') return json(await setList(db, body.key, body.value));
      if (['import', 'export', 'setPlace'].includes(body.action) && !isAdmin(who)) return json({ ok: false, err: 'admin' }, 403);
      if (body.action === 'import') return json(await importChunk(db, body.data || {}, !!body.reset));
      if (body.action === 'export') return json(await exportAll(db));
      if (body.action === 'setPlace') {
        const lat = Number(body.lat), lon = Number(body.lon), radius = Math.round(Number(body.radius));
        if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && radius >= 100 && radius <= 20000)) return json({ ok: false, err: 'bad' });
        await kvSet(db, 'place', { lat, lon, radius });
        return json({ ok: true, place: { lat, lon, radius } });
      }
      return json(await handle(db, body, name));
    }

    // 사진: GET /api/img/이름 , POST /api/img/이름 (본문 = 사진 파일)
    if (path.startsWith('img/')) {
      const name = path.slice(4);
      if (!/^img-[a-z0-9-]+\.(png|jpe?g)$/i.test(name)) return json({ ok: false, err: 'bad' }, 400);
      if (method === 'GET') {
        const r = await db.prepare('SELECT type, data FROM images WHERE name = ?').bind(name).first();
        if (!r) return new Response('not found', { status: 404 });
        return new Response(new Uint8Array(r.data), { headers: { 'Content-Type': r.type, 'Cache-Control': 'private, max-age=31536000, immutable' } });
      }
      if (method === 'POST') {
        const type = (request.headers.get('Content-Type') || '').split(';')[0];
        if (!/^image\/(png|jpeg)$/.test(type)) return json({ ok: false, err: 'bad' }, 400);
        const buf = await request.arrayBuffer();
        if (!buf.byteLength || buf.byteLength > MAX_IMG) return json({ ok: false, err: 'toobig' }, 400);
        await db.prepare('INSERT OR IGNORE INTO images (name, type, data, created) VALUES (?, ?, ?, ?)').bind(name, type, buf, stamp()).run();
        return json({ ok: true });
      }
    }

    // 병원 PC 등록 풀기
    if (path === 'pc/unregister' && method === 'POST') {
      const t = getCookie(request, 'ho_pc');
      if (t) await db.prepare("DELETE FROM sessions WHERE token = ? AND kind = 'pc'").bind(t).run();
      return json({ ok: true }, 200, { 'Set-Cookie': cookie('ho_pc', '', 0) });
    }

    // ----- 관리자만 -----
    if (!isAdmin(who)) return json({ ok: false, err: 'admin' }, 403);

    if (path === 'pc/register' && method === 'POST') {
      const token = randomHex(32);
      await db.prepare("INSERT INTO sessions (token, kind, user_id, expires, created) VALUES (?, 'pc', ?, ?, ?)")
        .bind(token, who.user.id, Date.now() + PC_DAYS * 864e5, stamp()).run();
      return json({ ok: true }, 200, { 'Set-Cookie': cookie('ho_pc', token, PC_DAYS * 86400) });
    }
    if (path === 'users' && method === 'GET') {
      const { results } = await db.prepare('SELECT id, name, login, role, active, created FROM users ORDER BY created').all();
      return json({ ok: true, users: results });
    }
    if (path === 'users' && method === 'POST') return json(await saveUser(db, body, who));
    return json({ ok: false, err: 'notfound' }, 404);
  } catch (e) {
    return json({ ok: false, err: 'server', msg: String(e && e.message || e) }, 500);
  }
}

const pick = u => ({ id: u.id, name: u.name, login: u.login, role: u.role });
const isAdmin = who => !!(who.user && who.user.role === 'admin');

// 쿠키로 누구인지 확인
async function whoIsThis(db, request) {
  const now = Date.now(), who = { pc: false, user: null };
  const pc = getCookie(request, 'ho_pc');
  if (pc) who.pc = !!(await db.prepare("SELECT 1 FROM sessions WHERE token = ? AND kind = 'pc' AND expires > ?").bind(pc, now).first());
  const s = getCookie(request, 'ho_s');
  if (s) {
    who.user = await db.prepare("SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.kind = 'user' AND s.expires > ? AND u.active = 1")
      .bind(s, now).first();
  }
  return who;
}

// 로그인 세션 만들기: 지금 근무가 끝나고 30분 뒤까지
async function startSession(db, user) {
  const token = randomHex(32), expires = curShift().ends + GRACE_MS;
  await db.prepare('DELETE FROM sessions WHERE expires < ?').bind(Date.now()).run();   // 지난 세션 정리
  await db.prepare("INSERT INTO sessions (token, kind, user_id, expires, created) VALUES (?, 'user', ?, ?, ?)").bind(token, user.id, expires, stamp()).run();
  return cookie('ho_s', token, Math.max(60, Math.floor((expires - Date.now()) / 1000)));
}

const LOGIN_RE = /^[a-z0-9_.-]{3,20}$/;
const checkPw = pw => typeof pw === 'string' && pw.length >= 6 && pw.length <= 64;

// 처음 한 번: 관리자 계정 만들기 (계정이 하나도 없을 때만)
async function setupResponse(db, body) {
  const count = (await db.prepare('SELECT COUNT(*) AS n FROM users').first()).n;
  if (count > 0) return json({ ok: false, err: 'already' }, 403);
  const name = String(body.name || '').trim().slice(0, 20), login = String(body.login || '').trim().toLowerCase();
  if (!name || !LOGIN_RE.test(login) || !checkPw(body.password)) return json({ ok: false, err: 'bad' }, 400);
  const salt = randomHex(16), user = { id: randomHex(8), name, login, role: 'admin' };
  await db.prepare("INSERT INTO users (id, name, login, salt, pw, role, created) VALUES (?, ?, ?, ?, ?, 'admin', ?)")
    .bind(user.id, name, login, salt, await hashPassword(body.password, salt), stamp()).run();
  return json({ ok: true, user: pick(user) }, 200, { 'Set-Cookie': await startSession(db, user) });
}
async function login(db, body, who) {
  const login = String(body.login || '').trim().toLowerCase();
  const u = await db.prepare('SELECT * FROM users WHERE login = ?').bind(login).first();
  const now = Date.now();
  if (!u || !u.active) return json({ ok: false, err: 'wrong' }, 401);
  if (u.lock_until > now) return json({ ok: false, err: 'locked', until: u.lock_until }, 429);
  const okPw = sameText(await hashPassword(String(body.password || ''), u.salt), u.pw);
  if (!okPw) {
    const fails = u.fails + 1;
    await db.prepare('UPDATE users SET fails = ?, lock_until = ? WHERE id = ?').bind(fails >= MAX_FAILS ? 0 : fails, fails >= MAX_FAILS ? now + LOCK_MS : 0, u.id).run();
    return json({ ok: false, err: 'wrong', left: Math.max(0, MAX_FAILS - fails) }, 401);
  }
  // 병원 PC가 아니면 병원 근처인지 확인 (관리자는 제외)
  // 휴대폰이 알려주는 위치 범위(오차 포함)가 병원 반경에 조금이라도 걸치면 통과
  if (!who.pc && u.role !== 'admin') {
    const lat = Number(body.lat), lon = Number(body.lon), acc = Number(body.acc);
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && acc >= 0)) return json({ ok: false, err: 'noloc' }, 400);
    const place = await getPlace(db), dist = distanceM(lat, lon, place.lat, place.lon);
    if (dist - Math.min(acc, MAX_ACC) > place.radius) return json({ ok: false, err: 'far', dist: Math.round(dist), acc: Math.round(acc) }, 403);
  }
  await db.prepare('UPDATE users SET fails = 0, lock_until = 0 WHERE id = ?').bind(u.id).run();
  return json({ ok: true, user: pick(u) }, 200, { 'Set-Cookie': await startSession(db, u) });
}

// 관리자: 계정 만들기·고치기 (id 없으면 새 계정)
async function saveUser(db, b, who) {
  const name = b.name != null ? String(b.name).trim().slice(0, 20) : null;
  if (!b.id) {
    const login = String(b.login || '').trim().toLowerCase();
    if (!name || !LOGIN_RE.test(login) || !checkPw(b.password)) return { ok: false, err: 'bad' };
    if (await db.prepare('SELECT 1 FROM users WHERE login = ?').bind(login).first()) return { ok: false, err: 'dup' };
    const salt = randomHex(16), id = randomHex(8);
    await db.prepare('INSERT INTO users (id, name, login, salt, pw, role, created) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(id, name, login, salt, await hashPassword(b.password, salt), b.role === 'admin' ? 'admin' : 'user', stamp()).run();
    return { ok: true, id };
  }
  const u = await db.prepare('SELECT * FROM users WHERE id = ?').bind(String(b.id)).first();
  if (!u) return { ok: false, err: 'notfound' };
  // 자기 자신의 관리자 권한을 빼거나 끄지 못하게 (관리자가 아무도 없게 되는 것 방지)
  if (u.id === who.user.id && (b.role === 'user' || b.active === false)) return { ok: false, err: 'self' };
  if (name) await db.prepare('UPDATE users SET name = ? WHERE id = ?').bind(name, u.id).run();
  if (b.role === 'admin' || b.role === 'user') await db.prepare('UPDATE users SET role = ? WHERE id = ?').bind(b.role, u.id).run();
  if (typeof b.active === 'boolean') {
    await db.prepare('UPDATE users SET active = ? WHERE id = ?').bind(b.active ? 1 : 0, u.id).run();
    if (!b.active) await db.prepare("DELETE FROM sessions WHERE user_id = ? AND kind = 'user'").bind(u.id).run();
  }
  if (b.password != null) {
    if (!checkPw(b.password)) return { ok: false, err: 'bad' };
    const salt = randomHex(16);
    await db.prepare('UPDATE users SET salt = ?, pw = ?, fails = 0, lock_until = 0 WHERE id = ?').bind(salt, await hashPassword(b.password, salt), u.id).run();
  }
  return { ok: true };
}
