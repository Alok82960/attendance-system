// Office Attendance System v2 - Express + built-in SQLite (Node 22.5+)
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const TZ = process.env.TZ_NAME || 'Asia/Kolkata';
const PROD = process.env.NODE_ENV === 'production';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'attendance_v2.db');

// ---------- database ----------
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
const nz = v => (v === undefined ? null : v);
const run = (sql, ...p) => db.prepare(sql).run(...p.map(nz));
const get = (sql, ...p) => db.prepare(sql).get(...p.map(nz));
const all = (sql, ...p) => db.prepare(sql).all(...p.map(nz));

db.exec(`
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS shifts(
  id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, start_time TEXT NOT NULL, end_time TEXT NOT NULL,
  grace_min INTEGER DEFAULT 15, half_hours REAL DEFAULT 4, full_hours REAL DEFAULT 8,
  weekly_offs TEXT DEFAULT '0', alt_sat TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'employee', department TEXT DEFAULT '', shift_id INTEGER, manager_id INTEGER,
  active INTEGER DEFAULT 1, face_descriptor TEXT, joined TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS attendance(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, date TEXT NOT NULL, check_in INTEGER, check_out INTEGER,
  auto_out INTEGER DEFAULT 0, source TEXT DEFAULT 'punch', in_lat REAL, in_lng REAL, out_lat REAL, out_lng REAL,
  face_in REAL, face_out REAL, note TEXT, UNIQUE(user_id, date));
CREATE INDEX IF NOT EXISTS idx_att_date ON attendance(date);
CREATE TABLE IF NOT EXISTS holidays(id INTEGER PRIMARY KEY, date TEXT UNIQUE NOT NULL, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS leave_requests(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, type TEXT NOT NULL, from_date TEXT NOT NULL, to_date TEXT NOT NULL,
  days REAL NOT NULL, reason TEXT, status TEXT DEFAULT 'pending', decided_by INTEGER, created_at INTEGER);
CREATE TABLE IF NOT EXISTS regularizations(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, date TEXT NOT NULL, in_time TEXT NOT NULL, out_time TEXT,
  reason TEXT, status TEXT DEFAULT 'pending', decided_by INTEGER, created_at INTEGER);
CREATE TABLE IF NOT EXISTS overtime_requests(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, date TEXT NOT NULL, minutes INTEGER NOT NULL,
  status TEXT DEFAULT 'pending', decided_by INTEGER, UNIQUE(user_id, date));
CREATE TABLE IF NOT EXISTS comp_off(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, date TEXT NOT NULL, days REAL NOT NULL, expires TEXT NOT NULL,
  status TEXT DEFAULT 'pending', decided_by INTEGER, UNIQUE(user_id, date));
CREATE TABLE IF NOT EXISTS month_locks(month TEXT PRIMARY KEY, locked_by INTEGER, locked_at INTEGER);
CREATE TABLE IF NOT EXISTS notifications(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, text TEXT NOT NULL, created_at INTEGER, is_read INTEGER DEFAULT 0,
  uniq TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS audit_log(id INTEGER PRIMARY KEY, user_id INTEGER, action TEXT, detail TEXT, created_at INTEGER);
`);

// ---------- settings ----------
const DEFAULTS = {
  geo_enabled: '0', office_lat: '', office_lng: '', geo_radius: '200',
  face_required: '0', face_threshold: '0.5',
  late_marks_per_half: '3', ot_min: '30', compoff_expiry_days: '60',
  reg_limit: String(process.env.REG_LIMIT || 5), auto_out_grace_min: '120',
};
const S = key => { const r = get('SELECT value FROM settings WHERE key=?', key); return r ? r.value : DEFAULTS[key]; };
const setSetting = (k, v) => run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, String(v));
const RULES = {
  geo_enabled: v => v === '0' || v === '1', face_required: v => v === '0' || v === '1',
  office_lat: v => v === '' || (isFinite(+v) && Math.abs(+v) <= 90),
  office_lng: v => v === '' || (isFinite(+v) && Math.abs(+v) <= 180),
  geo_radius: v => +v >= 20 && +v <= 5000, face_threshold: v => +v >= 0.3 && +v <= 0.7,
  late_marks_per_half: v => Number.isInteger(+v) && +v >= 0 && +v <= 31,
  ot_min: v => Number.isInteger(+v) && +v >= 0 && +v <= 240,
  compoff_expiry_days: v => Number.isInteger(+v) && +v >= 1 && +v <= 365,
  reg_limit: v => Number.isInteger(+v) && +v >= 0 && +v <= 31,
  auto_out_grace_min: v => Number.isInteger(+v) && +v >= 0 && +v <= 720,
};

let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  if (PROD) { console.error('JWT_SECRET is required in production.'); process.exit(1); }
  const r = get("SELECT value FROM settings WHERE key='jwt_secret'");
  if (r) JWT_SECRET = r.value;
  else { JWT_SECRET = crypto.randomBytes(32).toString('hex'); setSetting('jwt_secret', JWT_SECRET); }
}

// ---------- time helpers (all punches stored as UTC epoch ms) ----------
const dtf = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const parts = ms => { const o = {}; for (const p of dtf.formatToParts(new Date(ms))) o[p.type] = p.value; return o; };
const localDate = ms => { const p = parts(ms); return `${p.year}-${p.month}-${p.day}`; };
const localMin = ms => { const p = parts(ms); return +p.hour * 60 + +p.minute; };
const tzOffsetMs = ms => { const p = parts(ms); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000; };
function localToUtcMs(date, hhmm) {
  const [y, m, d] = date.split('-').map(Number); const [h, mi] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const first = guess - tzOffsetMs(guess);
  return guess - tzOffsetMs(first);
}
const hm = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
const dayOf = d => new Date(d + 'T00:00:00Z').getUTCDay();
const addDays = (d, n) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const monthRange = m => { const [y, mo] = m.split('-').map(Number); const n = new Date(Date.UTC(y, mo, 0)).getUTCDate(); return Array.from({ length: n }, (_, i) => `${m}-${String(i + 1).padStart(2, '0')}`); };
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const isMonth = s => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
const isTime = s => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const httpErr = (code, msg) => Object.assign(new Error(msg), { status: code });
const str = (v, max = 200) => String(v == null ? '' : v).trim().slice(0, max);

function isWeeklyOff(shift, date) {
  const dw = dayOf(date);
  const offs = (shift.weekly_offs || '').split(',').filter(x => x !== '').map(Number);
  if (offs.includes(dw)) return true;
  if (dw === 6 && shift.alt_sat) return shift.alt_sat.split(',').map(Number).includes(Math.ceil(+date.slice(8, 10) / 7));
  return false;
}
const isLocked = date => !!get('SELECT 1 FROM month_locks WHERE month=?', date.slice(0, 7));
const assertUnlocked = (...dates) => { for (const d of dates) if (isLocked(d)) throw httpErr(403, `${d.slice(0, 7)} is locked by HR. Ask HR to unlock it.`); };

// ---------- notifications / audit ----------
const audit = (uid, action, detail = '') => run('INSERT INTO audit_log(user_id,action,detail,created_at) VALUES(?,?,?,?)', uid, action, detail, Date.now());
const notify = (uid, text, uniq = null) => run('INSERT OR IGNORE INTO notifications(user_id,text,created_at,uniq) VALUES(?,?,?,?)', uid, text, Date.now(), uniq);
function notifyManagers(user, text) {
  const ids = user.manager_id ? [user.manager_id]
    : all("SELECT id FROM users WHERE active=1 AND role IN ('manager','admin') AND id!=?", user.id).map(r => r.id);
  ids.forEach(id => notify(id, text));
}

// ---------- shifts / day status engine ----------
function buildCtx(from, to) {
  const shifts = {}; for (const s of all('SELECT * FROM shifts ORDER BY id')) shifts[s.id] = s;
  const holidays = {}; for (const h of all('SELECT * FROM holidays')) holidays[h.date] = h.name;
  const attBy = {}; for (const a of all('SELECT * FROM attendance WHERE date>=? AND date<=?', from, to)) (attBy[a.user_id] ||= {})[a.date] = a;
  const leaveBy = {}; for (const l of all("SELECT * FROM leave_requests WHERE status='approved' AND to_date>=? AND from_date<=?", from, to)) (leaveBy[l.user_id] ||= []).push(l);
  return { shifts, holidays, attBy, leaveBy, first: Object.values(shifts)[0] };
}
const shiftOf = (c, id) => c.shifts[id] || c.first;
const shiftEnd = sh => { const s = hm(sh.start_time); let e = hm(sh.end_time); if (e <= s) e += 1440; return e; };

function metrics(a, sh) {
  const inMin = localMin(a.check_in);
  const late = inMin > hm(sh.start_time) + sh.grace_min;
  let hours = null, ot = 0;
  if (a.check_out) {
    const worked = (a.check_out - a.check_in) / 60000;
    hours = worked / 60;
    ot = Math.max(0, Math.round(inMin + worked - shiftEnd(sh)));
  }
  return { late, hours, ot };
}

function dayFor(c, u, date, today) {
  const sh = shiftOf(c, u.shift_id);
  const hol = c.holidays[date] || null;
  const off = hol ? 'Holiday' : (isWeeklyOff(sh, date) ? 'Weekly Off' : null);
  const a = (c.attBy[u.id] || {})[date];
  const lv = off ? null : (c.leaveBy[u.id] || []).find(l => l.from_date <= date && date <= l.to_date);
  const r = { date, status: '', off, holiday: hol, leave: lv ? lv.type : null, in: null, out: null, auto: 0, hours: null, ot: 0, late: false, source: null, worked_off: false };
  if (a && a.check_in) {
    const m = metrics(a, sh);
    Object.assign(r, { in: a.check_in, out: a.check_out, auto: a.auto_out, hours: m.hours, ot: off ? 0 : m.ot, source: a.source, worked_off: !!off });
    if (!a.check_out) r.status = date < today ? 'Missed Punch' : (m.late ? 'Late' : 'Present');
    else if (m.hours < sh.half_hours) r.status = 'Half Day';
    else r.status = m.late ? 'Late' : 'Present';
    r.late = r.status === 'Late' && !off;
    return r;
  }
  if (date < (u.joined || '0000')) return r;
  if (lv) r.status = 'On Leave';
  else if (off) r.status = off;
  else if (date > today) r.status = '';
  else if (date === today) r.status = 'Not In Yet';
  else r.status = 'Absent';
  return r;
}

const PAID_LEAVE = ['Casual', 'Sick', 'Earned', 'Comp-off'];
function summarize(c, u, month, today) {
  const sh = shiftOf(c, u.shift_id);
  const t = { present: 0, late: 0, half_day: 0, absent: 0, missed_punch: 0, paid_leave: 0, unpaid_leave: 0, holidays: 0, weekly_offs: 0, offday_worked: 0, hours: 0, paid: 0, lop: 0, counted: 0 };
  for (const date of monthRange(month)) {
    if (date >= today || date < (u.joined || '0000')) continue;
    const d = dayFor(c, u, date, today);
    t.counted++; t.hours += d.hours || 0;
    if (d.off) {
      t.paid += 1; d.off === 'Holiday' ? t.holidays++ : t.weekly_offs++;
      if (d.worked_off) t.offday_worked++;
      continue;
    }
    switch (d.status) {
      case 'Present': t.present++; t.paid += 1; break;
      case 'Late': t.present++; t.late++; t.paid += 1; break;
      case 'Half Day': t.half_day++; t.paid += 0.5; t.lop += 0.5; break;
      case 'Missed Punch': t.missed_punch++; t.lop += 1; break;
      case 'On Leave': if (PAID_LEAVE.includes(d.leave)) { t.paid_leave++; t.paid += 1; } else { t.unpaid_leave++; t.lop += 1; } break;
      case 'Absent': t.absent++; t.lop += 1; break;
    }
  }
  const per = +S('late_marks_per_half');
  const late_deduction = per > 0 ? Math.floor(t.late / per) * 0.5 : 0;
  const ot = get("SELECT COALESCE(SUM(minutes),0) m FROM overtime_requests WHERE user_id=? AND status='approved' AND date LIKE ?", u.id, month + '%').m;
  const co = get("SELECT COALESCE(SUM(days),0) d FROM comp_off WHERE user_id=? AND status='approved' AND date LIKE ?", u.id, month + '%').d;
  const lop = Math.min(t.counted, t.lop + late_deduction);
  return {
    user_id: u.id, name: u.name, email: u.email, department: u.department, shift: sh ? sh.name : '',
    days_counted: t.counted, present: t.present, late: t.late, half_day: t.half_day, absent: t.absent, missed_punch: t.missed_punch,
    paid_leave: t.paid_leave, unpaid_leave: t.unpaid_leave, holidays: t.holidays, weekly_offs: t.weekly_offs,
    offday_worked: t.offday_worked, hours: +t.hours.toFixed(1), ot_hours: +(ot / 60).toFixed(1), compoff_earned: co,
    late_deduction: late_deduction, paid_days: Math.max(0, +(t.counted - lop).toFixed(1)), lop_days: +lop.toFixed(1),
  };
}

// after a check-out: raise overtime / comp-off requests
function afterCheckout(user, date) {
  const c = buildCtx(date, date);
  const a = (c.attBy[user.id] || {})[date];
  if (!a || !a.check_out) return;
  const sh = shiftOf(c, user.shift_id);
  const d = dayFor(c, user, date, '9999-12-31');
  const m = metrics(a, sh);
  if (d.off) {
    if (m.hours >= sh.half_hours) {
      const days = m.hours >= sh.full_hours ? 1 : 0.5;
      const exp = addDays(date, +S('compoff_expiry_days'));
      const r = run("INSERT INTO comp_off(user_id,date,days,expires) VALUES(?,?,?,?) ON CONFLICT(user_id,date) DO UPDATE SET days=excluded.days, expires=excluded.expires WHERE status='pending'", user.id, date, days, exp);
      if (r.changes) notifyManagers(user, `${user.name} worked on ${d.off.toLowerCase()} ${date}: comp-off of ${days} day(s) awaits approval.`);
    }
  } else if (m.ot >= +S('ot_min') && +S('ot_min') >= 0 && m.ot > 0) {
    const r = run("INSERT INTO overtime_requests(user_id,date,minutes) VALUES(?,?,?) ON CONFLICT(user_id,date) DO UPDATE SET minutes=excluded.minutes WHERE status='pending'", user.id, date, m.ot);
    if (r.changes) notifyManagers(user, `${user.name} has ${Math.floor(m.ot / 60)}h ${m.ot % 60}m overtime on ${date} awaiting approval.`);
  } else {
    run("DELETE FROM overtime_requests WHERE user_id=? AND date=? AND status='pending'", user.id, date);
  }
}

// ---------- background jobs ----------
function autoCheckoutJob() {
  const now = Date.now(), grace = +S('auto_out_grace_min');
  const rows = all('SELECT a.*, u.shift_id FROM attendance a JOIN users u ON u.id=a.user_id WHERE a.check_in IS NOT NULL AND a.check_out IS NULL');
  if (!rows.length) return;
  const c = { shifts: {}, first: null };
  for (const s of all('SELECT * FROM shifts ORDER BY id')) { c.shifts[s.id] = s; c.first ||= s; }
  for (const a of rows) {
    if (isLocked(a.date)) continue;
    const sh = shiftOf(c, a.shift_id); if (!sh) continue;
    const toEnd = Math.max(0, shiftEnd(sh) - localMin(a.check_in));
    if ((now - a.check_in) / 60000 >= toEnd + grace) {
      run('UPDATE attendance SET check_out=?, auto_out=1 WHERE id=?', a.check_in + toEnd * 60000, a.id);
      notify(a.user_id, `You did not check out on ${a.date}. The system closed your day at shift end. If this is wrong, check out today or send a regularization request.`, `auto:${a.user_id}:${a.date}`);
      afterCheckout(get('SELECT * FROM users WHERE id=?', a.user_id), a.date);
    }
  }
}
function reminderJob() {
  const now = Date.now(), today = localDate(now), nowMin = localMin(now);
  const c = buildCtx(today, today);
  for (const u of all("SELECT * FROM users WHERE active=1")) {
    const sh = shiftOf(c, u.shift_id); if (!sh) continue;
    const d = dayFor(c, u, today, today);
    if (d.status === 'Not In Yet' && nowMin >= hm(sh.start_time) + sh.grace_min + 30 && nowMin < shiftEnd(sh) && nowMin < 1440)
      notify(u.id, `You have not checked in today (${today}). If you forgot, request a regularization.`, `noin:${u.id}:${today}`);
  }
}

// ---------- seed ----------
if (!get('SELECT 1 FROM shifts LIMIT 1')) {
  const ins = db.prepare('INSERT INTO shifts(name,start_time,end_time,grace_min,half_hours,full_hours,weekly_offs,alt_sat) VALUES(?,?,?,?,?,?,?,?)');
  ins.run('General', process.env.OFFICE_START || '09:30', process.env.OFFICE_END || '18:30', +(process.env.GRACE_MIN || 15), +(process.env.HALF_DAY_HOURS || 4), 8, process.env.WEEKLY_OFFS || '0', '');
  ins.run('Morning', '06:00', '14:00', 10, 4, 7, '0', '');
  ins.run('Night', '22:00', '06:00', 10, 4, 7, '0', '');
}
if (!get('SELECT 1 FROM users LIMIT 1')) {
  const sh = get('SELECT id FROM shifts ORDER BY id LIMIT 1');
  run('INSERT INTO users(name,email,password_hash,role,shift_id,joined,created_at) VALUES(?,?,?,?,?,?,?)',
    'Admin', 'admin@office.com', bcrypt.hashSync('admin123', 10), 'admin', sh.id, localDate(Date.now()), Date.now());
  console.log('Created default admin: admin@office.com / admin123 (change it!)');
}

// ---------- app + auth ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '100kb' }));
app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' }); next(); });
app.use('/vendor/face-api', express.static(path.join(__dirname, 'node_modules/@vladmandic/face-api'), { index: false }));
app.use(express.static(path.join(__dirname, 'public')));

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  try {
    const p = jwt.verify(h.startsWith('Bearer ') ? h.slice(7) : '', JWT_SECRET);
    const u = get('SELECT * FROM users WHERE id=? AND active=1', p.id);
    if (!u) return res.status(401).json({ error: 'Session expired. Please log in again.' });
    req.user = u; next();
  } catch { res.status(401).json({ error: 'Please log in.' }); }
}
const role = (...r) => (req, res, next) => (r.includes(req.user.role) ? next() : res.status(403).json({ error: 'Not allowed' }));
const mgr = role('admin', 'manager');
const adm = role('admin');

const fails = new Map();
app.post('/api/login', (req, res) => {
  const email = str(req.body.email).toLowerCase(), pw = String(req.body.password || '');
  const key = email + '|' + req.ip, f = fails.get(key) || { n: 0, t: 0 }, fresh = Date.now() - f.t < 15 * 60e3;
  if (f.n >= 8 && fresh) throw httpErr(429, 'Too many attempts. Try again in 15 minutes.');
  const u = get('SELECT * FROM users WHERE email=? AND active=1', email);
  if (!u || !bcrypt.compareSync(pw, u.password_hash)) {
    fails.set(key, { n: (fresh ? f.n : 0) + 1, t: Date.now() });
    throw httpErr(401, 'Wrong email or password');
  }
  fails.delete(key);
  audit(u.id, 'login');
  res.json({ token: jwt.sign({ id: u.id }, JWT_SECRET, { expiresIn: '12h' }), warn_default_password: pw === 'admin123' });
});

const publicUser = u => ({ id: u.id, name: u.name, email: u.email, role: u.role, department: u.department, shift_id: u.shift_id, manager_id: u.manager_id, active: u.active, joined: u.joined, face_enrolled: !!u.face_descriptor });

app.get('/api/me', auth, (req, res) => {
  const u = req.user;
  res.json({
    ...publicUser(u), tz: TZ, shift: get('SELECT * FROM shifts WHERE id=?', u.shift_id),
    policy: { geo_enabled: S('geo_enabled') === '1', face_required: S('face_required') === '1', geo_radius: +S('geo_radius') },
    reg_limit: +S('reg_limit'),
  });
});
app.post('/api/me/password', auth, (req, res) => {
  const cur = String(req.body.current || ''), nw = String(req.body.password || '');
  if (!bcrypt.compareSync(cur, req.user.password_hash)) throw httpErr(400, 'Current password is wrong');
  if (nw.length < 6) throw httpErr(400, 'New password must be at least 6 characters');
  run('UPDATE users SET password_hash=? WHERE id=?', bcrypt.hashSync(nw, 10), req.user.id);
  audit(req.user.id, 'password_change'); res.json({ ok: true });
});

// ---------- punch verification (geo-fence + face) ----------
const distM = (a, b, c, d) => {
  const r = Math.PI / 180, dLat = (c - a) * r, dLng = (d - b) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(x));
};
function verifyPunch(user, body) {
  const out = { lat: null, lng: null, face: null };
  if (S('geo_enabled') === '1') {
    const olat = parseFloat(S('office_lat')), olng = parseFloat(S('office_lng'));
    if (isNaN(olat) || isNaN(olng)) throw httpErr(400, 'Office location is not set yet. Ask admin to set it in Settings.');
    const lat = Number(body.lat), lng = Number(body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw httpErr(400, 'Location is required. Allow location access in your browser.');
    const d = distM(olat, olng, lat, lng), rad = +S('geo_radius');
    if (d > rad) throw httpErr(403, `You are about ${Math.round(d)} m from the office. Allowed radius is ${rad} m.`);
    out.lat = lat; out.lng = lng;
  }
  if (S('face_required') === '1') {
    if (!user.face_descriptor) throw httpErr(403, 'Your face is not enrolled yet. Enroll it in the Account tab or ask HR.');
    const d = body.descriptor;
    if (!Array.isArray(d) || d.length !== 128 || d.some(x => typeof x !== 'number' || !isFinite(x))) throw httpErr(400, 'Face scan is required.');
    const ref = JSON.parse(user.face_descriptor);
    const dist = Math.sqrt(ref.reduce((s, v, i) => s + (v - d[i]) ** 2, 0));
    if (dist > +S('face_threshold')) throw httpErr(403, 'Face did not match. Try again facing the camera in good light.');
    out.face = dist;
  }
  return out;
}

// ---------- attendance ----------
app.get('/api/my/today', auth, (req, res) => {
  const now = Date.now(), today = localDate(now);
  const r = get('SELECT * FROM attendance WHERE user_id=? AND check_in IS NOT NULL ORDER BY check_in DESC LIMIT 1', req.user.id);
  let state = 'none';
  if (r && now - r.check_in < 36 * 3600e3) {
    if (!r.check_out || r.auto_out) state = 'in';
    else if (r.date === today) state = 'done';
  }
  res.json({ today, state, rec: state === 'none' ? null : { date: r.date, in: r.check_in, out: r.check_out, auto: r.auto_out } });
});

app.post('/api/checkin', auth, (req, res) => {
  const u = req.user, now = Date.now(), date = localDate(now);
  assertUnlocked(date);
  const open = get('SELECT * FROM attendance WHERE user_id=? AND check_in IS NOT NULL AND check_out IS NULL ORDER BY check_in DESC LIMIT 1', u.id);
  if (open && now - open.check_in < 24 * 3600e3) throw httpErr(400, 'You are already checked in. Please check out first.');
  if (get('SELECT 1 FROM attendance WHERE user_id=? AND date=?', u.id, date)) throw httpErr(400, 'You have already checked in today.');
  const v = verifyPunch(u, req.body);
  run('INSERT INTO attendance(user_id,date,check_in,in_lat,in_lng,face_in) VALUES(?,?,?,?,?,?)', u.id, date, now, v.lat, v.lng, v.face);
  res.json({ ok: true });
});

app.post('/api/checkout', auth, (req, res) => {
  const u = req.user, now = Date.now();
  const rec = get('SELECT * FROM attendance WHERE user_id=? AND check_in IS NOT NULL AND (check_out IS NULL OR auto_out=1) ORDER BY check_in DESC LIMIT 1', u.id);
  if (!rec || now - rec.check_in > 36 * 3600e3) throw httpErr(400, 'No open check-in found.');
  assertUnlocked(rec.date);
  const v = verifyPunch(u, req.body);
  run('UPDATE attendance SET check_out=?, auto_out=0, out_lat=?, out_lng=?, face_out=? WHERE id=?', now, v.lat, v.lng, v.face, rec.id);
  afterCheckout(u, rec.date);
  res.json({ ok: true });
});

app.get('/api/my/attendance', auth, (req, res) => {
  const today = localDate(Date.now());
  const month = isMonth(req.query.month) ? req.query.month : today.slice(0, 7);
  const days = monthRange(month), c = buildCtx(days[0], days[days.length - 1]);
  const rows = days.map(d => dayFor(c, req.user, d, today));
  res.json({ month, days: rows, summary: summarize(c, req.user, month, today) });
});

app.get('/api/team', auth, mgr, (req, res) => {
  const today = localDate(Date.now()), date = isDate(req.query.date) ? req.query.date : today;
  const c = buildCtx(date, date);
  const rows = all("SELECT * FROM users WHERE active=1 ORDER BY name").map(u => {
    const d = dayFor(c, u, date, today), sh = shiftOf(c, u.shift_id);
    return { user_id: u.id, name: u.name, department: u.department, shift: sh ? sh.name : '', ...d };
  });
  res.json({ date, rows });
});

app.post('/api/attendance/manual', auth, adm, (req, res) => {
  const uid = +req.body.user_id, date = req.body.date, tin = req.body.check_in, tout = req.body.check_out || null;
  const u = get('SELECT * FROM users WHERE id=?', uid);
  if (!u) throw httpErr(404, 'Employee not found');
  if (!isDate(date) || !isTime(tin) || (tout && !isTime(tout))) throw httpErr(400, 'Date and times are required (HH:MM)');
  assertUnlocked(date);
  const inMs = localToUtcMs(date, tin);
  let outMs = tout ? localToUtcMs(date, tout) : null;
  if (outMs !== null && outMs <= inMs) outMs += 86400000;
  run(`INSERT INTO attendance(user_id,date,check_in,check_out,source,note) VALUES(?,?,?,?, 'manual', ?)
       ON CONFLICT(user_id,date) DO UPDATE SET check_in=excluded.check_in, check_out=excluded.check_out, auto_out=0, source='manual', note=excluded.note`,
    uid, date, inMs, outMs, str(req.body.note));
  if (outMs) afterCheckout(u, date);
  audit(req.user.id, 'manual_attendance', `${u.email} ${date} ${tin}-${tout || ''}`);
  notify(uid, `HR entered/corrected your attendance for ${date}.`);
  res.json({ ok: true });
});

// ---------- leave ----------
const QUOTA = { Casual: 12, Sick: 6, Earned: 15 };
const LEAVE_TYPES = ['Casual', 'Sick', 'Earned', 'Comp-off', 'Unpaid'];
function leaveBalance(uid, year) {
  const used = {};
  for (const r of all("SELECT type, SUM(days) d FROM leave_requests WHERE user_id=? AND status IN ('pending','approved') AND substr(from_date,1,4)=? GROUP BY type", uid, String(year))) used[r.type] = r.d;
  const bal = {};
  for (const [t, q] of Object.entries(QUOTA)) bal[t] = { quota: q, used: used[t] || 0, left: q - (used[t] || 0) };
  const today = localDate(Date.now());
  const earned = get("SELECT COALESCE(SUM(days),0) d FROM comp_off WHERE user_id=? AND status='approved' AND expires>=?", uid, today).d;
  const usedC = get("SELECT COALESCE(SUM(days),0) d FROM leave_requests WHERE user_id=? AND type='Comp-off' AND status IN ('pending','approved') AND to_date>=?", uid, addDays(today, -(+S('compoff_expiry_days')))).d;
  bal['Comp-off'] = { quota: earned, used: usedC, left: earned - usedC };
  bal.Unpaid = { quota: null, used: used.Unpaid || 0, left: null };
  return bal;
}
app.get('/api/leave/balance', auth, (req, res) => res.json(leaveBalance(req.user.id, localDate(Date.now()).slice(0, 4))));
app.get('/api/leave/my', auth, (req, res) => res.json(all('SELECT * FROM leave_requests WHERE user_id=? ORDER BY id DESC LIMIT 100', req.user.id)));

app.post('/api/leave', auth, (req, res) => {
  const u = req.user, type = req.body.type, from = req.body.from_date, to = req.body.to_date;
  if (!LEAVE_TYPES.includes(type)) throw httpErr(400, 'Invalid leave type');
  if (!isDate(from) || !isDate(to) || to < from) throw httpErr(400, 'Choose valid dates (To must not be before From)');
  if (addDays(from, 90) < to) throw httpErr(400, 'Leave cannot be longer than 90 days');
  assertUnlocked(from, to);
  const c = buildCtx(from, to), sh = shiftOf(c, u.shift_id);
  let days = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) if (!c.holidays[d] && !isWeeklyOff(sh, d)) days++;
  if (!days) throw httpErr(400, 'These dates are all holidays or weekly offs. No leave needed.');
  if (get("SELECT 1 FROM leave_requests WHERE user_id=? AND status IN ('pending','approved') AND from_date<=? AND to_date>=?", u.id, to, from)) throw httpErr(400, 'You already have leave in this period');
  const b = leaveBalance(u.id, from.slice(0, 4))[type];
  if (b.left !== null && days > b.left) throw httpErr(400, `Not enough ${type} balance. You need ${days} day(s) but have ${b.left}.`);
  run('INSERT INTO leave_requests(user_id,type,from_date,to_date,days,reason,created_at) VALUES(?,?,?,?,?,?,?)', u.id, type, from, to, days, str(req.body.reason, 300), Date.now());
  notifyManagers(u, `${u.name} applied for ${days} day(s) ${type} leave (${from} to ${to}).`);
  let warning = null;
  if (u.department) {
    const n = get("SELECT COUNT(DISTINCT l.user_id) n FROM leave_requests l JOIN users x ON x.id=l.user_id WHERE x.department=? AND x.id!=? AND l.status IN ('pending','approved') AND l.from_date<=? AND l.to_date>=?", u.department, u.id, to, from).n;
    if (n) warning = `${n} colleague(s) in ${u.department} are also on leave in this period.`;
  }
  res.json({ ok: true, days, warning });
});
app.post('/api/leave/:id/cancel', auth, (req, res) => {
  const l = get('SELECT * FROM leave_requests WHERE id=? AND user_id=?', +req.params.id, req.user.id);
  if (!l || !['pending', 'approved'].includes(l.status)) throw httpErr(400, 'Cannot cancel this request');
  if (l.status === 'approved' && l.from_date <= localDate(Date.now())) throw httpErr(400, 'Leave that has already started cannot be cancelled. Ask HR.');
  assertUnlocked(l.from_date, l.to_date);
  run("UPDATE leave_requests SET status='cancelled' WHERE id=?", l.id);
  notifyManagers(req.user, `${req.user.name} cancelled leave ${l.from_date} to ${l.to_date}.`);
  res.json({ ok: true });
});

// ---------- regularization ----------
app.post('/api/regularize', auth, (req, res) => {
  const u = req.user, { date, check_in, check_out } = req.body;
  if (!isDate(date) || date > localDate(Date.now())) throw httpErr(400, 'Choose a valid date (not in the future)');
  if (!isTime(check_in) || (check_out && !isTime(check_out))) throw httpErr(400, 'Enter times as HH:MM');
  const reason = str(req.body.reason, 300);
  if (!reason) throw httpErr(400, 'Please give a reason');
  assertUnlocked(date);
  if (get("SELECT 1 FROM regularizations WHERE user_id=? AND date=? AND status='pending'", u.id, date)) throw httpErr(400, 'A request for this date is already pending');
  const n = get("SELECT COUNT(*) n FROM regularizations WHERE user_id=? AND date LIKE ? AND status!='rejected'", u.id, date.slice(0, 7) + '%').n;
  if (n >= +S('reg_limit')) throw httpErr(400, `Monthly limit of ${S('reg_limit')} regularization requests reached`);
  run('INSERT INTO regularizations(user_id,date,in_time,out_time,reason,created_at) VALUES(?,?,?,?,?,?)', u.id, date, check_in, check_out || null, reason, Date.now());
  notifyManagers(u, `${u.name} requested attendance correction for ${date}.`);
  res.json({ ok: true });
});
app.get('/api/regularize/my', auth, (req, res) => res.json(all('SELECT * FROM regularizations WHERE user_id=? ORDER BY id DESC LIMIT 100', req.user.id)));
app.get('/api/overtime/my', auth, (req, res) => res.json({
  overtime: all('SELECT * FROM overtime_requests WHERE user_id=? ORDER BY date DESC LIMIT 60', req.user.id),
  compoff: all('SELECT * FROM comp_off WHERE user_id=? ORDER BY date DESC LIMIT 60', req.user.id),
}));

// ---------- approvals ----------
const TABLES = { leave: 'leave_requests', regularize: 'regularizations', overtime: 'overtime_requests', compoff: 'comp_off' };
app.get('/api/approvals', auth, mgr, (req, res) => {
  const scope = req.user.role === 'admin' ? '' : ' AND (u.manager_id IS NULL OR u.manager_id=?)';
  const args = req.user.role === 'admin' ? [req.user.id] : [req.user.id, req.user.id];
  const q = t => all(`SELECT r.*, u.name FROM ${t} r JOIN users u ON u.id=r.user_id WHERE r.status='pending' AND r.user_id!=?${scope} ORDER BY r.id`, ...args);
  res.json({ leave: q('leave_requests'), regularize: q('regularizations'), overtime: q('overtime_requests'), compoff: q('comp_off') });
});
app.post('/api/approvals/:type/:id', auth, mgr, (req, res) => {
  const table = TABLES[req.params.type];
  if (!table) throw httpErr(404, 'Unknown request type');
  const r = get(`SELECT * FROM ${table} WHERE id=?`, +req.params.id);
  if (!r || r.status !== 'pending') throw httpErr(400, 'Request is not pending');
  if (r.user_id === req.user.id) throw httpErr(403, 'You cannot decide your own request');
  const owner = get('SELECT * FROM users WHERE id=?', r.user_id);
  if (req.user.role === 'manager' && owner.manager_id && owner.manager_id !== req.user.id) throw httpErr(403, 'This employee reports to another manager');
  assertUnlocked(r.from_date || r.date, r.to_date || r.date);
  const approve = !!req.body.approve;
  if (approve && req.params.type === 'regularize') {
    const inMs = localToUtcMs(r.date, r.in_time);
    let outMs = r.out_time ? localToUtcMs(r.date, r.out_time) : null;
    if (outMs !== null && outMs <= inMs) outMs += 86400000;
    run(`INSERT INTO attendance(user_id,date,check_in,check_out,source,note) VALUES(?,?,?,?, 'regularized', ?)
         ON CONFLICT(user_id,date) DO UPDATE SET check_in=excluded.check_in, check_out=excluded.check_out, auto_out=0, source='regularized', note=excluded.note`,
      r.user_id, r.date, inMs, outMs, r.reason);
    if (outMs) afterCheckout(owner, r.date);
  }
  run(`UPDATE ${table} SET status=?, decided_by=? WHERE id=?`, approve ? 'approved' : 'rejected', req.user.id, r.id);
  const label = { leave: 'Leave', regularize: 'Regularization', overtime: 'Overtime', compoff: 'Comp-off' }[req.params.type];
  notify(r.user_id, `Your ${label.toLowerCase()} request for ${r.from_date || r.date} was ${approve ? 'approved' : 'rejected'} by ${req.user.name}.`);
  audit(req.user.id, `${req.params.type}_${approve ? 'approved' : 'rejected'}`, `id ${r.id} user ${owner.email}`);
  res.json({ ok: true });
});

// ---------- reports, month lock ----------
function monthReport(month, user) {
  const days = monthRange(month), c = buildCtx(days[0], days[days.length - 1]), today = localDate(Date.now());
  return all('SELECT * FROM users WHERE active=1 ORDER BY name').map(u => summarize(c, u, month, today));
}
app.get('/api/report', auth, mgr, (req, res) => {
  const month = isMonth(req.query.month) ? req.query.month : localDate(Date.now()).slice(0, 7);
  res.json({ month, locked: isLocked(month + '-01'), rows: monthReport(month) });
});
const CSV_COLS = [['name', 'Employee'], ['email', 'Email'], ['department', 'Department'], ['shift', 'Shift'], ['days_counted', 'Days Counted'], ['present', 'Present'], ['late', 'Late'], ['half_day', 'Half Day'], ['absent', 'Absent'], ['missed_punch', 'Missed Punch'], ['paid_leave', 'Paid Leave'], ['unpaid_leave', 'Unpaid Leave'], ['holidays', 'Holidays'], ['weekly_offs', 'Weekly Offs'], ['offday_worked', 'Off-day Worked'], ['hours', 'Hours Worked'], ['ot_hours', 'Approved OT Hours'], ['compoff_earned', 'Comp-off Earned'], ['late_deduction', 'Late Deduction (days)'], ['paid_days', 'Paid Days'], ['lop_days', 'LOP Days']];
const csvCell = v => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
app.get('/api/report.csv', auth, mgr, (req, res) => {
  const month = isMonth(req.query.month) ? req.query.month : localDate(Date.now()).slice(0, 7);
  const lines = [CSV_COLS.map(c => c[1]).join(',')];
  for (const r of monthReport(month)) lines.push(CSV_COLS.map(c => csvCell(r[c[0]])).join(','));
  audit(req.user.id, 'export_payroll', month);
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="payroll-${month}.csv"` }).send('\ufeff' + lines.join('\r\n'));
});
app.post('/api/locks/:month/:action', auth, adm, (req, res) => {
  if (!isMonth(req.params.month)) throw httpErr(400, 'Invalid month');
  if (req.params.action === 'lock') {
    if (req.params.month >= localDate(Date.now()).slice(0, 7)) throw httpErr(400, 'You can lock a month only after it has ended.');
    run('INSERT OR REPLACE INTO month_locks(month,locked_by,locked_at) VALUES(?,?,?)', req.params.month, req.user.id, Date.now());
  } else if (req.params.action === 'unlock') run('DELETE FROM month_locks WHERE month=?', req.params.month);
  else throw httpErr(400, 'Invalid action');
  audit(req.user.id, 'month_' + req.params.action, req.params.month); res.json({ ok: true });
});

// ---------- employees, shifts, holidays, settings ----------
app.get('/api/users', auth, mgr, (req, res) => res.json(all('SELECT * FROM users ORDER BY active DESC, name').map(publicUser)));
app.post('/api/users', auth, adm, (req, res) => {
  const name = str(req.body.name, 100), email = str(req.body.email, 120).toLowerCase(), pw = String(req.body.password || '');
  const roleV = ['employee', 'manager', 'admin'].includes(req.body.role) ? req.body.role : 'employee';
  if (!name || !/^\S+@\S+\.\S+$/.test(email)) throw httpErr(400, 'Name and a valid email are required');
  if (pw.length < 6) throw httpErr(400, 'Password must be at least 6 characters');
  if (get('SELECT 1 FROM users WHERE email=?', email)) throw httpErr(400, 'Email already exists');
  const shift = get('SELECT id FROM shifts WHERE id=?', +req.body.shift_id) || get('SELECT id FROM shifts ORDER BY id LIMIT 1');
  const mid = get("SELECT id FROM users WHERE id=? AND role IN ('manager','admin')", +req.body.manager_id);
  const r = run('INSERT INTO users(name,email,password_hash,role,department,shift_id,manager_id,joined,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    name, email, bcrypt.hashSync(pw, 10), roleV, str(req.body.department, 60), shift.id, mid ? mid.id : null, isDate(req.body.joined) ? req.body.joined : localDate(Date.now()), Date.now());
  audit(req.user.id, 'user_create', email); res.json({ ok: true, id: Number(r.lastInsertRowid) });
});
app.put('/api/users/:id', auth, adm, (req, res) => {
  const u = get('SELECT * FROM users WHERE id=?', +req.params.id);
  if (!u) throw httpErr(404, 'Employee not found');
  const b = req.body, active = b.active === undefined ? u.active : (b.active ? 1 : 0);
  const roleV = b.role === undefined ? u.role : b.role;
  if (!['employee', 'manager', 'admin'].includes(roleV)) throw httpErr(400, 'Invalid role');
  if (u.id === req.user.id && (!active || roleV !== 'admin')) throw httpErr(400, 'You cannot deactivate or demote yourself');
  const shiftId = b.shift_id === undefined ? u.shift_id : (get('SELECT id FROM shifts WHERE id=?', +b.shift_id) || { id: u.shift_id }).id;
  let mid = b.manager_id === undefined ? u.manager_id : (get("SELECT id FROM users WHERE id=? AND role IN ('manager','admin')", +b.manager_id) || {}).id || null;
  if (mid === u.id) mid = null;
  run('UPDATE users SET name=?, department=?, role=?, shift_id=?, manager_id=?, active=?, joined=? WHERE id=?',
    str(b.name === undefined ? u.name : b.name, 100) || u.name, b.department === undefined ? u.department : str(b.department, 60), roleV, shiftId, mid, active,
    isDate(b.joined) ? b.joined : u.joined, u.id);
  audit(req.user.id, 'user_update', u.email); res.json({ ok: true });
});
app.post('/api/users/:id/password', auth, adm, (req, res) => {
  const pw = String(req.body.password || '');
  if (pw.length < 6) throw httpErr(400, 'Password must be at least 6 characters');
  const r = run('UPDATE users SET password_hash=? WHERE id=?', bcrypt.hashSync(pw, 10), +req.params.id);
  if (!r.changes) throw httpErr(404, 'Employee not found');
  audit(req.user.id, 'password_reset', 'user ' + req.params.id); res.json({ ok: true });
});
app.post('/api/users/:id/face', auth, (req, res) => {
  const id = +req.params.id, d = req.body.descriptor;
  const target = get('SELECT * FROM users WHERE id=?', id);
  if (!target) throw httpErr(404, 'Employee not found');
  if (req.user.role !== 'admin' && !(id === req.user.id && !target.face_descriptor)) throw httpErr(403, 'Only HR can re-enroll a face');
  if (!Array.isArray(d) || d.length !== 128 || d.some(x => typeof x !== 'number' || !isFinite(x))) throw httpErr(400, 'Invalid face data');
  run('UPDATE users SET face_descriptor=? WHERE id=?', JSON.stringify(d), id);
  audit(req.user.id, 'face_enroll', target.email); res.json({ ok: true });
});
app.delete('/api/users/:id/face', auth, adm, (req, res) => {
  run('UPDATE users SET face_descriptor=NULL WHERE id=?', +req.params.id);
  audit(req.user.id, 'face_remove', 'user ' + req.params.id); res.json({ ok: true });
});

const cleanList = (s, min, max) => [...new Set(String(s || '').split(',').map(x => x.trim()).filter(x => /^\d$/.test(x) && +x >= min && +x <= max))].sort().join(',');
function shiftFields(b) {
  const name = str(b.name, 40);
  if (!name) throw httpErr(400, 'Shift name is required');
  if (!isTime(b.start_time) || !isTime(b.end_time)) throw httpErr(400, 'Start and end must be HH:MM (24-hour)');
  const grace = +b.grace_min, half = +b.half_hours, full = +b.full_hours;
  if (!(grace >= 0 && grace <= 120) || !(half > 0 && half <= 12) || !(full >= half && full <= 24)) throw httpErr(400, 'Check grace minutes, half-day hours and full-day hours');
  return [name, b.start_time, b.end_time, Math.round(grace), half, full, cleanList(b.weekly_offs, 0, 6), cleanList(b.alt_sat, 1, 5)];
}
app.get('/api/shifts', auth, (req, res) => res.json(all('SELECT * FROM shifts ORDER BY id')));
app.post('/api/shifts', auth, adm, (req, res) => {
  try { run('INSERT INTO shifts(name,start_time,end_time,grace_min,half_hours,full_hours,weekly_offs,alt_sat) VALUES(?,?,?,?,?,?,?,?)', ...shiftFields(req.body)); }
  catch (e) { if (/UNIQUE/.test(e.message)) throw httpErr(400, 'A shift with this name exists'); throw e; }
  audit(req.user.id, 'shift_create', req.body.name); res.json({ ok: true });
});
app.put('/api/shifts/:id', auth, adm, (req, res) => {
  const f = shiftFields(req.body);
  try { run('UPDATE shifts SET name=?,start_time=?,end_time=?,grace_min=?,half_hours=?,full_hours=?,weekly_offs=?,alt_sat=? WHERE id=?', ...f, +req.params.id); }
  catch (e) { if (/UNIQUE/.test(e.message)) throw httpErr(400, 'A shift with this name exists'); throw e; }
  audit(req.user.id, 'shift_update', f[0]); res.json({ ok: true });
});
app.delete('/api/shifts/:id', auth, adm, (req, res) => {
  if (get('SELECT 1 FROM users WHERE shift_id=?', +req.params.id)) throw httpErr(400, 'Employees are assigned to this shift. Move them first.');
  if (get('SELECT COUNT(*) n FROM shifts').n <= 1) throw httpErr(400, 'Keep at least one shift');
  run('DELETE FROM shifts WHERE id=?', +req.params.id); res.json({ ok: true });
});

app.get('/api/holidays', auth, (req, res) => res.json(all('SELECT * FROM holidays ORDER BY date')));
app.post('/api/holidays', auth, adm, (req, res) => {
  const name = str(req.body.name, 80);
  if (!isDate(req.body.date) || !name) throw httpErr(400, 'Date and name are required');
  assertUnlocked(req.body.date);
  if (get('SELECT 1 FROM holidays WHERE date=?', req.body.date)) throw httpErr(400, 'A holiday already exists on this date');
  run('INSERT INTO holidays(date,name) VALUES(?,?)', req.body.date, name);
  audit(req.user.id, 'holiday_add', req.body.date + ' ' + name); res.json({ ok: true });
});
app.delete('/api/holidays/:id', auth, adm, (req, res) => {
  const h = get('SELECT * FROM holidays WHERE id=?', +req.params.id);
  if (h) { assertUnlocked(h.date); run('DELETE FROM holidays WHERE id=?', h.id); audit(req.user.id, 'holiday_remove', h.date); }
  res.json({ ok: true });
});

app.get('/api/settings', auth, adm, (req, res) => res.json(Object.fromEntries(Object.keys(DEFAULTS).map(k => [k, S(k)]))));
app.put('/api/settings', auth, adm, (req, res) => {
  for (const [k, v] of Object.entries(req.body || {})) {
    if (!RULES[k]) continue;
    if (!RULES[k](String(v))) throw httpErr(400, `Invalid value for ${k}`);
  }
  for (const [k, v] of Object.entries(req.body || {})) if (RULES[k]) setSetting(k, String(v));
  audit(req.user.id, 'settings_update', Object.keys(req.body || {}).join(',')); res.json({ ok: true });
});
app.get('/api/audit', auth, adm, (req, res) => res.json(all('SELECT a.*, u.name FROM audit_log a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 100')));

app.get('/api/notifications', auth, (req, res) => res.json({
  unread: get('SELECT COUNT(*) n FROM notifications WHERE user_id=? AND is_read=0', req.user.id).n,
  items: all('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 30', req.user.id),
}));
app.post('/api/notifications/read', auth, (req, res) => { run('UPDATE notifications SET is_read=1 WHERE user_id=?', req.user.id); res.json({ ok: true }); });

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {
  if (!err.status) console.error(err);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Server error' });
});

if (require.main === module) {
  setInterval(() => { try { autoCheckoutJob(); } catch (e) { console.error('autoCheckout', e); } }, 60e3);
  setInterval(() => { try { reminderJob(); } catch (e) { console.error('reminder', e); } }, 300e3);
  setTimeout(() => { try { autoCheckoutJob(); } catch (e) { console.error(e); } }, 3000);
  app.listen(PORT, () => console.log(`Attendance system running at http://localhost:${PORT}`));
}
module.exports = { app, autoCheckoutJob, reminderJob };
