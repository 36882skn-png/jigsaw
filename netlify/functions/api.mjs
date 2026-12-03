/* =====================================================================
   Backend ของเกมจิ๊กซอว์ (Netlify Function)  —  ที่อยู่: POST /api

   หัวใจของความปลอดภัย:
   1) TURSO_URL และ TURSO_TOKEN อยู่ใน Environment Variables ของ Netlify
      เบราว์เซอร์ไม่เคยเห็น Token เลย
   2) ไม่เปิดช่อง "ส่ง SQL อะไรก็ได้" — เปิดเฉพาะคำสั่งของเกม (actions ด้านล่าง)
      และตรวจข้อมูลทุกตัวก่อนแตะฐานข้อมูล
   3) แต่ละคนในห้องแข่งได้ "กุญแจลับ" (key) ของตัวเอง
      รู้แค่รหัสห้อง 4 หลักไม่พอที่จะปลอมเป็นคนอื่นหรือแก้คะแนนคนอื่น
   ===================================================================== */
import { randomUUID, randomInt } from 'node:crypto';

const ALLOWED_PIECES = [9, 16, 25, 36, 49, 64];
const MAX_BODY  = 700_000;        // ขนาดคำขอสูงสุด (ไบต์) — รูปภาพเป็นส่วนใหญ่
const MAX_IMAGE = 500_000;        // ขนาดรูป base64 สูงสุด
const MIN_TIME_MS = 500;          // เร็วกว่านี้ถือว่าเป็นไปไม่ได้
const MAX_TIME_MS = 24 * 3600 * 1000;
const ROOM_TTL_MS = 24 * 3600 * 1000;

/* ---------- ข้อผิดพลาดที่ตั้งใจส่งข้อความกลับไปให้ผู้เล่น ---------- */
class HttpError extends Error {
  constructor(status, message){ super(message); this.status = status; }
}
const bad = (msg, status = 400) => new HttpError(status, msg);

/* ---------- เชื่อม Turso ผ่าน HTTP API (ใช้ ? เสมอ กัน SQL Injection) ---------- */
function toArg(v){
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'number')
    return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v };
  return { type: 'text', value: String(v) };
}

async function sql(query, params = []){
  const base = (process.env.TURSO_URL || '').replace(/^libsql:\/\//, 'https://').replace(/\/$/, '');
  const token = process.env.TURSO_TOKEN;
  if (!base || !token) throw new Error('ยังไม่ได้ตั้งค่า TURSO_URL / TURSO_TOKEN ใน Netlify');

  const res = await fetch(base + '/v2/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests: [
      { type: 'execute', stmt: { sql: query, args: params.map(toArg) } },
      { type: 'close' }
    ]})
  });
  if (!res.ok) throw new Error('Turso ตอบกลับ HTTP ' + res.status);
  const data = await res.json();
  const r = data.results[0];
  if (r.type === 'error') throw new Error(r.error.message);

  const { cols, rows, affected_row_count } = r.response.result;
  const out = rows.map(row => {
    const obj = {};
    row.forEach((cell, i) => {
      obj[cols[i].name] = cell.type === 'null' ? null
                        : cell.type === 'integer' ? Number(cell.value)
                        : cell.value;
    });
    return obj;
  });
  out.affected = affected_row_count;
  return out;
}

/* ---------- สร้างตาราง (ทำครั้งเดียวต่อการปลุกฟังก์ชัน) ---------- */
let tablesReady;
function ensureTables(){
  tablesReady ??= (async () => {
    await sql(`CREATE TABLE IF NOT EXISTS results (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        player_name TEXT    NOT NULL,
        pieces      INTEGER NOT NULL,
        time_ms     INTEGER NOT NULL,
        moves       INTEGER NOT NULL,
        mode        TEXT    NOT NULL,
        room_code   TEXT,
        created_at  TEXT    NOT NULL)`);
    await sql(`CREATE TABLE IF NOT EXISTS rooms (
        code           TEXT PRIMARY KEY,
        pieces         INTEGER NOT NULL,
        image          TEXT    NOT NULL,
        order_json     TEXT    NOT NULL,
        host_name      TEXT    NOT NULL,
        guest_name     TEXT,
        status         TEXT    NOT NULL DEFAULT 'waiting',
        started_at     INTEGER,
        host_progress  INTEGER DEFAULT 0,
        guest_progress INTEGER DEFAULT 0,
        host_time      INTEGER,
        guest_time     INTEGER,
        created_at     INTEGER NOT NULL,
        host_key       TEXT,
        guest_key      TEXT)`);
    // ฐานข้อมูลเก่าที่สร้างจากเกมเวอร์ชันก่อน ยังไม่มีคอลัมน์ key → เพิ่มให้
    for (const col of ['host_key', 'guest_key']){
      try { await sql(`ALTER TABLE rooms ADD COLUMN ${col} TEXT`); }
      catch (e){ if (!/duplicate column/i.test(e.message)) throw e; }
    }
  })().catch(e => { tablesReady = undefined; throw e; });
  return tablesReady;
}

/* ---------- ตัวตรวจข้อมูลที่รับมาจากเบราว์เซอร์ (อย่าเชื่อข้อมูลฝั่งผู้ใช้) ---------- */
function text(v, label, max = 30){
  if (typeof v !== 'string') throw bad(`${label} ไม่ถูกต้อง`);
  const t = v.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!t || t.length > max) throw bad(`${label} ต้องมี 1–${max} ตัวอักษร`);
  return t;
}
function int(v, label, min, max){
  if (!Number.isInteger(v) || v < min || v > max) throw bad(`${label} ไม่ถูกต้อง`);
  return v;
}
function oneOf(v, list, label){
  if (!list.includes(v)) throw bad(`${label} ไม่ถูกต้อง`);
  return v;
}
function roomCode(v){
  if (typeof v !== 'string' || !/^\d{4}$/.test(v)) throw bad('รหัสห้องต้องเป็นตัวเลข 4 หลัก');
  return v;
}
function image(v){
  if (typeof v !== 'string' || v.length > MAX_IMAGE ||
      !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(v))
    throw bad('รูปภาพไม่ถูกต้องหรือใหญ่เกินไป');
  return v;
}
function order(v, pieces){
  if (!Array.isArray(v) || v.length !== pieces) throw bad('ลำดับชิ้นไม่ถูกต้อง');
  const ok = v.every(x => Number.isInteger(x) && x >= 0 && x < pieces) && new Set(v).size === pieces;
  if (!ok || v.every((x, i) => x === i)) throw bad('ลำดับชิ้นไม่ถูกต้อง');
  return v;
}
// ตรวจสิทธิ์: ต้องมี รหัสห้อง + บทบาท (host/guest) + กุญแจลับของคนนั้น
function auth(b){
  const code = roomCode(b.code);
  const role = oneOf(b.role, ['host', 'guest'], 'บทบาท');   // whitelist → ใส่ใน SQL ได้อย่างปลอดภัย
  if (typeof b.key !== 'string' || !/^[0-9a-f-]{36}$/.test(b.key)) throw bad('ไม่มีสิทธิ์เข้าห้องนี้', 403);
  return { code, role, key: b.key };
}
// จำนวนครั้งสลับที่น้อยที่สุดที่ต่อเสร็จได้ = จำนวนชิ้น − จำนวน "วงจร" ของการเรียงสับเปลี่ยน
function minSwaps(ord){
  const seen = new Array(ord.length).fill(false);
  let cycles = 0;
  for (let i = 0; i < ord.length; i++){
    if (seen[i]) continue;
    cycles++;
    for (let j = i; !seen[j]; j = ord[j]) seen[j] = true;
  }
  return ord.length - cycles;
}

/* =====================================================================
   คำสั่งทั้งหมดที่เกมเรียกใช้ได้
   ===================================================================== */
const actions = {
  async ping(){ return { ok: true }; },

  // บันทึกผลโหมดเล่นคนเดียว / ผลัดกันเล่น  (โหมดแข่ง 2 เครื่อง server บันทึกเองใน finish)
  async save(b){
    await sql(`INSERT INTO results (player_name, pieces, time_ms, moves, mode, room_code, created_at)
               VALUES (?, ?, ?, ?, ?, NULL, ?)`, [
      text(b.player_name, 'ชื่อ'),
      oneOf(b.pieces, ALLOWED_PIECES, 'จำนวนชิ้น'),
      int(b.time_ms, 'เวลา', MIN_TIME_MS, MAX_TIME_MS),
      int(b.moves, 'จำนวนครั้ง', 1, 100000),
      oneOf(b.mode, ['solo', 'turn'], 'โหมด'),
      new Date().toISOString()
    ]);
    return { ok: true };
  },

  async board(b){
    const cols = 'player_name, pieces, time_ms, moves, mode, created_at';
    const rows = b.pieces == null
      ? await sql(`SELECT ${cols} FROM results ORDER BY time_ms ASC LIMIT 20`)
      : await sql(`SELECT ${cols} FROM results WHERE pieces = ? ORDER BY time_ms ASC LIMIT 20`,
                  [oneOf(b.pieces, ALLOWED_PIECES, 'จำนวนชิ้น')]);
    return { rows: [...rows] };
  },

  async createRoom(b){
    const name = text(b.name, 'ชื่อ');
    const pieces = oneOf(b.pieces, ALLOWED_PIECES, 'จำนวนชิ้น');
    const img = image(b.image);
    const ord = order(b.order, pieces);
    await sql('DELETE FROM rooms WHERE created_at < ?', [Date.now() - ROOM_TTL_MS]);  // ล้างห้องเก่า

    const key = randomUUID();
    for (let i = 0; ; i++){
      const code = String(randomInt(1000, 10000));
      try {
        await sql(`INSERT INTO rooms (code, pieces, image, order_json, host_name, host_key, status, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?)`,
          [code, pieces, img, JSON.stringify(ord), name, key, Date.now()]);
        return { code, key };
      } catch (e){
        if (i >= 4 || !/UNIQUE|constraint/i.test(e.message)) throw e;   // รหัสซ้ำ → สุ่มใหม่
      }
    }
  },

  async join(b){
    const code = roomCode(b.code);
    const name = text(b.name, 'ชื่อ');
    const key = randomUUID();
    // UPDATE แบบมีเงื่อนไขในคำสั่งเดียว → ถ้าสองคนกดพร้อมกัน จะมีคนเดียวที่ได้
    const upd = await sql(`UPDATE rooms SET guest_name = ?, guest_key = ?
                            WHERE code = ? AND guest_name IS NULL AND status = 'waiting'`, [name, key, code]);
    if (!upd.affected){
      const [exists] = await sql('SELECT 1 AS x FROM rooms WHERE code = ?', [code]);
      throw exists ? bad('ห้องนี้เต็มหรือเริ่มแข่งไปแล้ว', 409) : bad('ไม่พบห้องรหัสนี้', 404);
    }
    const [r] = await sql('SELECT pieces, image, order_json, host_name FROM rooms WHERE code = ?', [code]);
    return { key, pieces: r.pieces, image: r.image, order: JSON.parse(r.order_json), host_name: r.host_name };
  },

  // อ่านสถานะห้อง (ใช้ทั้งตอนรอในห้องและตอนแข่ง) — เห็นเฉพาะข้อมูลของคู่แข่ง
  async poll(b){
    const { code, role, key } = auth(b);
    const opp = role === 'host' ? 'guest' : 'host';
    const [r] = await sql(
      `SELECT status, started_at, ${opp}_name AS opp_name,
              ${opp}_progress AS opp_progress, ${opp}_time AS opp_time
         FROM rooms WHERE code = ? AND ${role}_key = ?`, [code, key]);
    if (!r) throw bad('ไม่พบห้องนี้หรือไม่มีสิทธิ์เข้าถึง', 403);
    return { ...r, now: Date.now() };
  },

  async start(b){
    const { code, role, key } = auth(b);
    if (role !== 'host') throw bad('เฉพาะเจ้าของห้องที่เริ่มเกมได้', 403);
    const startedAt = Date.now() + 4000;
    const upd = await sql(`UPDATE rooms SET status = 'playing', started_at = ?
                            WHERE code = ? AND host_key = ? AND status = 'waiting' AND guest_name IS NOT NULL`,
                          [startedAt, code, key]);
    if (!upd.affected) throw bad('ยังเริ่มไม่ได้ (ยังไม่มีผู้เล่นคนที่ 2 หรือเริ่มไปแล้ว)', 409);
    return { started_at: startedAt, now: Date.now() };
  },

  async progress(b){
    const { code, role, key } = auth(b);
    const p = int(b.progress, 'ความคืบหน้า', 0, 100);
    await sql(`UPDATE rooms SET ${role}_progress = ?
                WHERE code = ? AND ${role}_key = ? AND status = 'playing' AND ${role}_time IS NULL`,
              [p, code, key]);
    return { ok: true };
  },

  // ต่อเสร็จ (time_ms เป็นเวลา) หรือยอมแพ้ (time_ms = -1)
  async finish(b){
    const { code, role, key } = auth(b);
    const giveUp = b.time_ms === -1;
    const time  = giveUp ? -1 : int(b.time_ms, 'เวลา', MIN_TIME_MS, MAX_TIME_MS);
    const moves = giveUp ?  0 : int(b.moves, 'จำนวนครั้ง', 1, 100000);

    const [room] = await sql(
      `SELECT pieces, order_json, ${role}_name AS name FROM rooms
        WHERE code = ? AND ${role}_key = ? AND status = 'playing'`, [code, key]);
    if (!room) throw bad('ไม่พบห้องนี้หรือยังไม่ได้เริ่มแข่ง', 403);
    if (!giveUp && moves < minSwaps(JSON.parse(room.order_json)))
      throw bad('จำนวนครั้งที่สลับน้อยเกินกว่าจะต่อเสร็จได้');

    const upd = await sql(
      `UPDATE rooms SET ${role}_time = ?${giveUp ? '' : `, ${role}_progress = 100`}
        WHERE code = ? AND ${role}_key = ? AND ${role}_time IS NULL`, [time, code, key]);
    if (upd.affected && !giveUp){      // บันทึกคะแนนได้ครั้งเดียวต่อคนต่อห้อง
      await sql(`INSERT INTO results (player_name, pieces, time_ms, moves, mode, room_code, created_at)
                 VALUES (?, ?, ?, ?, 'online', ?, ?)`,
        [room.name, room.pieces, time, moves, code, new Date().toISOString()]);
    }
    return { ok: true };
  }
};

/* =====================================================================
   ตัวรับคำขอ
   ===================================================================== */
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
});

export default async (req) => {
  try {
    if (req.method !== 'POST') throw bad('Method not allowed', 405);

    // รับเฉพาะคำขอที่มาจากหน้าเว็บของเราเอง (เว็บอื่นเรียกผ่านเบราว์เซอร์ไม่ได้)
    const origin = req.headers.get('origin');
    if (origin && new URL(origin).host !== new URL(req.url).host) throw bad('Forbidden', 403);

    const raw = await req.text();
    if (raw.length > MAX_BODY) throw bad('ข้อมูลใหญ่เกินไป', 413);
    let body;
    try { body = JSON.parse(raw); } catch { throw bad('รูปแบบข้อมูลไม่ถูกต้อง'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('รูปแบบข้อมูลไม่ถูกต้อง');

    const fn = Object.hasOwn(actions, body.action) ? actions[body.action] : null;
    if (!fn) throw bad('ไม่รู้จักคำสั่งนี้', 404);

    await ensureTables();
    return json(await fn(body));
  } catch (e){
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error(e);                                   // รายละเอียดจริงดูได้ใน Netlify Logs เท่านั้น
    return json({ error: 'เกิดข้อผิดพลาดที่เซิร์ฟเวอร์' }, 500);
  }
};

export const config = { path: '/api' };
