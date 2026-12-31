// SAQ marker API (exams.anantf.com/saq/): /api/saq/*. Marks a typed practice answer with Gemini (streamGenerateContent;
// since 12 Dec 2026, the Anthropic API credit is for Panda Code chats only) and streams the result back as Server-Sent
// Events in the Anthropic event shape (geminiEvents below), so the page's reader did not change. D1 (binding DB, database exams-saq) holds the
// settings, the prompt material (loaded by tools/saq-load.mjs) and one row per use: time, hashed device and IP, essay
// number, score, model, tokens. The stem, answer and marking are saved
// (table `saved`) to improve the marker, only from pages that send `save: 1`: older open tabs still say answers are not stored.
// Secrets (Worker secrets, never in the repo): GEMINI_API_KEY, ADMIN_CODE.
import { ESSAYS } from '../exams/saq/essays.js';

// US$ per million tokens [input, output, cachedInput] (output includes thinking tokens); implicit context caching is 5% of input
export const PRICES = {
  'gemini-4-neon-high': [3, 15, 0.15],
  'gemini-4-neon-medium': [3, 15, 0.15],
  'gemini-4-hydrogen': [1.5, 7.5, 0.075],
  'gemini-helium-high': [1.5, 7.5, 0.075],
  'gemini-helium-medium': [1.5, 7.5, 0.075],
  'gemini-flash-latest': [0.5, 3, 0.05],
};
const MODEL_CONFIG = {
  'gemini-4-neon-high': { apiModel: 'gemini-4-neon', thinkingLevel: 'high' },
  'gemini-4-neon-medium': { apiModel: 'gemini-4-neon', thinkingLevel: 'medium' },
  'gemini-4-hydrogen': { apiModel: 'gemini-4-hydrogen', thinkingLevel: 'high' },
};
export const MODELS = Object.keys(MODEL_CONFIG);
// Version 2 marks and checks with Helium (half the price of Neon); if Helium is busy or refuses, the admin's model takes over
const V2 = { mark: 'gemini-helium-high', check: 'gemini-helium-high' };
MODEL_CONFIG['gemini-helium-high'] = { apiModel: 'gemini-helium', thinkingLevel: 'high' };   // after MODELS: not offered to admins
MODEL_CONFIG['gemini-helium-medium'] = { apiModel: 'gemini-helium', thinkingLevel: 'medium' };
const PICKER = 'gemini-flash-latest';
// held against the monthly cap while a call runs (replaced by the real cost when it ends)
const ESTIMATE = { 'gemini-4-neon-high': 0.15, 'gemini-4-neon-medium': 0.1, 'gemini-4-hydrogen': 0.08, 'gemini-helium-high': 0.3, 'gemini-helium-medium': 0.2 };
export const DEFAULTS = {
  perDevice: 10, perIp: 30, monthlyCap: 30, enabled: true, message: '', ownQuestion: true, model: 'gemini-4-neon-high',
};
const MAX_ANSWER = 15000, MAX_STEM = 3000, MAX_FAILS = 20, ADMIN_HOURS = 12, CREDIT_PAUSE_MS = 10 * 60e3;
const PBKDF2_ITER = 10000;   // the free Workers plan allows ~10 ms CPU a request
const API = 'https://generativelanguage.googleapis.com/v1beta/models';

// ---------- pure helpers (tested in worker/test/saq.test.mjs) ----------

export function cost(model, u = {}) {
  const [i, o, c = i * 0.05] = PRICES[model] || PRICES[DEFAULTS.model];
  return ((u.input_tokens || 0) * i + (u.cache_read_input_tokens || 0) * c
    + (u.cache_creation_input_tokens || 0) * i + (u.output_tokens || 0) * o) / 1e6;
}

const iso = (y, m, d) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
// SGT day, and the spending month: it starts on the 16th (SGT), named by that date
export function sgt(ms) {
  const d = new Date(ms + 8 * 3600e3), y = d.getUTCFullYear(), m = d.getUTCMonth(), dd = d.getUTCDate();
  return { day: iso(y, m, dd), period: dd >= 16 ? iso(y, m, 16) : iso(y, m - 1, 16) };
}

export function parseScore(text) {
  // the last one: the reply repeats the candidate's answer first, which may itself contain a score line
  const m = [...String(text).replace(/\*/g, '').matchAll(/Raw\W{0,6}(\d)\W{0,8}Adjusted\W{0,6}(\d)/gi)].at(-1);
  if (!m) return null;
  const c = n => Math.min(8, Math.max(3, Number(n)));
  return { raw: c(m[1]), adjusted: c(m[2]) };
}

// Version 2 engine: one line "Score: X", again the last one
export function parseScore2(text) {
  const m = [...String(text).replace(/\*/g, '').matchAll(/^\W*Score\W{0,6}(\d)\b/gim)].at(-1);
  return m ? { raw: Math.min(8, Math.max(3, Number(m[1]))), adjusted: null } : null;
}

export const normCode = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
// constant-time comparison of two strings (hash both, compare the digests byte by byte)
export async function same(a, b) {
  const [x, y] = await Promise.all([a, b].map(s => crypto.subtle.digest('SHA-256', enc.encode(String(s)))));
  const p = new Uint8Array(x), q = new Uint8Array(y);
  let d = 0;
  for (let i = 0; i < p.length; i++) d |= p[i] ^ q[i];
  return d === 0;
}
async function pbkdf2(code, salt) {
  const k = await crypto.subtle.importKey('raw', enc.encode(normCode(code)), 'PBKDF2', false, ['deriveBits']);
  return b64u(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: PBKDF2_ITER }, k, 256));
}
const randomId = () => b64u(crypto.getRandomValues(new Uint8Array(18)));

// signed tokens "payload.signature"; the key comes from ADMIN_CODE, so changing it signs everyone out
const tokenKey = env => 'saq-session|' + env.ADMIN_CODE;
export async function signToken(env, payload) { return `${payload}.${await hmac(tokenKey(env), payload)}`; }
export async function readToken(env, token) {
  const t = String(token || ''), i = t.lastIndexOf('.');
  if (i < 1 || !env.ADMIN_CODE) return null;
  const payload = t.slice(0, i);
  return (await same(t.slice(i + 1), await hmac(tokenKey(env), payload))) ? payload : null;
}

// ---------- request handling ----------

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' },
});
const err = (status, error, extra = {}) => json({ error, ...extra }, status);

export async function handleApi(request, env, ctx) {
  const url = new URL(request.url), path = url.pathname.replace(/\/+$/, ''), m = request.method;
  const routes = {
    '/api/saq/status': { GET: status },
    '/api/saq/login': { POST: login },
    '/api/saq/mark': { POST: (q, e, c) => run(q, e, c, 'mark') },
    '/api/saq/model': { POST: (q, e, c) => run(q, e, c, 'model') },
    '/api/saq/admin/login': { POST: adminLogin },
    '/api/saq/admin/settings': { GET: adminSettings, POST: adminSave },
    '/api/saq/admin/stats': { GET: adminStats },
  };
  const r = routes[path];
  if (!r) return err(404, 'Not found');
  const fn = r[m === 'HEAD' ? 'GET' : m];
  if (!fn) return new Response('Method not allowed', { status: 405, headers: { Allow: Object.keys(r).join(', ') } });
  if (m === 'POST') {
    // JSON only, from this site: a plain HTML form on another site cannot send this
    if (!/^application\/json\b/i.test(request.headers.get('Content-Type') || '')) return err(415, 'Send JSON');
    const origin = request.headers.get('Origin');
    if (origin && new URL(origin).host !== url.host) return err(403, 'Wrong origin');
  }
  if (!env.DB || !env.ADMIN_CODE) return err(503, 'The marker is not set up yet.');
  try {
    const res = await fn(request, env, ctx || { waitUntil() {} });
    const renewed = await renewedCookie(request);
    if (renewed) res.headers.append('Set-Cookie', renewed);
    return res;
  } catch (e) {
    console.error('saq', e && e.stack || e);
    return err(500, 'Something went wrong. Try again.');
  }
}

async function loadSettings(env) {
  const { results } = await env.DB.prepare('SELECT key, value FROM settings').all();
  const s = { ...DEFAULTS };
  for (const r of results) { try { s[r.key] = JSON.parse(r.value); } catch { /* skip */ } }
  if (!s.idSalt) {
    await env.DB.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').bind('idSalt', JSON.stringify(randomId())).run();
    s.idSalt = JSON.parse((await env.DB.prepare("SELECT value FROM settings WHERE key = 'idSalt'").first()).value);
  }
  return s;
}
const putSettings = (env, obj) => env.DB.batch(Object.entries(obj).map(([k, v]) =>
  env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, JSON.stringify(v))));

const ipOf = req => req.headers.get('CF-Connecting-IP') || 'local';
const bearer = req => (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
const deviceOf = req => { const d = req.headers.get('X-SAQ-Device') || ''; return /^[\w-]{16,64}$/.test(d) ? d : null; };
const idHash = (s, kind, v) => hmac(s.idSalt, `${kind}|${v}`);
async function body(req) { try { const b = await req.json(); return b && typeof b === 'object' ? b : {}; } catch { return {}; } }
const creditPaused = (s, now) => !!s.creditError && s.creditError > (s.creditOk || 0) && now - s.creditError < CREDIT_PAUSE_MS;

async function usage(env, s, now, device, ip) {
  const { day, period } = sgt(now);
  const live = "status IN ('pending', 'ok')";
  const [d, i, sp] = await env.DB.batch([
    env.DB.prepare(`SELECT count(*) AS n FROM marks WHERE day = ? AND device = ? AND ${live}`).bind(day, device || ''),
    env.DB.prepare(`SELECT count(*) AS n FROM marks WHERE day = ? AND ip = ? AND ${live}`).bind(day, ip || ''),
    env.DB.prepare('SELECT coalesce(sum(cost), 0) AS c FROM marks WHERE period = ?').bind(period),
  ]);
  return { day, period, device: d.results[0].n, ip: i.results[0].n, spent: sp.results[0].c };
}

async function failed(env, s, req, now) {
  const ip = await idHash(s, 'ip', ipOf(req)), { day } = sgt(now);
  await env.DB.prepare('INSERT INTO fails (day, ip, n) VALUES (?, ?, 1) ON CONFLICT(day, ip) DO UPDATE SET n = n + 1').bind(day, ip).run();
}
async function tooManyFails(env, s, req, now) {
  const ip = await idHash(s, 'ip', ipOf(req)), { day } = sgt(now);
  const r = await env.DB.prepare('SELECT n FROM fails WHERE day = ? AND ip = ?').bind(day, ip).first();
  return r && r.n >= MAX_FAILS;
}

// ---------- residents ----------

// The shared sign-in (ntf-id, service binding ID): who the anantf.com cookie belongs to, or null. A failure of the
// service never blocks the code path, so it counts as signed out, and so does an answer slower than ID_TIMEOUT_MS
// (5 s). One lookup per request, and none at all without a cookie. sessionAndCookie also hands back a renewed
// cookie when ntf-id pushed the session out; handleApi passes it on to the browser.
const whoCache = new WeakMap();
function lookup(env, req) {
  if (!env.ID || !req.headers.get('Cookie')) return null;
  if (!whoCache.has(req)) {
    whoCache.set(req, (async () => {
      let timer;
      const late = new Promise(r => { timer = setTimeout(() => r('late'), Number(env.ID_TIMEOUT_MS) || 5000); });
      try {
        const got = await Promise.race([env.ID.sessionAndCookie(req.headers.get('Cookie')), late]);
        if (got === 'late') { console.error('ntf-id slow: counted as signed out'); return { who: null, setCookie: null, late: true }; }
        return { who: (got && got.who) || null, setCookie: (got && got.setCookie) || null };
      } catch (e) {
        console.error('ntf-id', e && e.message || e);
        return { who: null, setCookie: null };
      } finally { clearTimeout(timer); }
    })());
  }
  return whoCache.get(req);
}
export async function whoIs(env, req) {
  const got = await lookup(env, req);
  return got ? got.who : null;
}
// The renewed anantf cookie for this request, if the lookup made one (only once a lookup has run).
async function renewedCookie(req) {
  if (!whoCache.has(req)) return null;
  return (await whoCache.get(req)).setCookie;
}
// Whether this request's lookup gave up because the sign-in service was slow.
async function idLate(req) {
  return whoCache.has(req) && !!(await whoCache.get(req)).late;
}
// A cookie is sent by the browser on its own, so a changing request must come from this site (a bearer token cannot)
const sameSite = req => {
  const f = req.headers.get('Sec-Fetch-Site'), o = req.headers.get('Origin');
  if (f) return f === 'same-origin';
  try { return !!o && new URL(o).host === new URL(req.url).host; } catch { return false; }
};
async function member(env, req, test) {
  const w = await whoIs(env, req);
  return !!w && test(w) && (req.method === 'GET' || req.method === 'HEAD' || sameSite(req));
}
// Resident and above (by sign-in), or the shared code's token. By level name, not rank: the sign-in's ranks shift when a
// level is added (MOPEX, below resident, is kept out on purpose).
const RESIDENT_UP = ['resident', 'senior', 'consultant'];
const residentMember = (env, req) => member(env, req, w => RESIDENT_UP.includes(w.level));

async function residentOk(env, s, req) {
  const p = await readToken(env, bearer(req));
  if (p === `r.${s.codeVersion || 0}` && !!s.codeHash) return true;
  return residentMember(env, req);
}

async function status(req, env) {
  const s = await loadSettings(env), now = Date.now(), dev = deviceOf(req);
  const u = await usage(env, s, now, dev && await idHash(s, 'dev', dev), await idHash(s, 'ip', ipOf(req)));
  const w = await whoIs(env, req);
  const paused = !s.enabled || creditPaused(s, now);
  return json({
    authed: await residentOk(env, s, req),
    // signed in with the shared sign-in: the page says who, and for a person not added yet, that the code still works
    signedIn: !!w, name: w ? w.name || '' : '', level: w ? w.level : null, signIn: !!env.ID,
    enabled: !!s.enabled,
    paused,
    message: !s.enabled ? (s.message || 'The marker is paused for now.') : creditPaused(s, now) ? 'The marker is paused for now (out of credit). Please try again later.' : '',
    ownQuestion: !!s.ownQuestion,
    engine2: !!(await loadDocs(env, ['mark_rules_v2'])).mark_rules_v2,   // the page offers Version 2 only once its rules are loaded
    perDay: s.perDevice,
    left: Math.max(0, s.perDevice - u.device),
    capNear: u.spent >= 0.8 * s.monthlyCap && u.spent < s.monthlyCap,
    capHit: u.spent >= s.monthlyCap,
    resets: nextReset(u.period),
  });
}
const nextReset = period => { const [y, m] = period.split('-').map(Number); return iso(y, m, 16); };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const human = d => `${Number(d.slice(8))} ${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;

async function login(req, env) {
  const s = await loadSettings(env), now = Date.now();
  if (await tooManyFails(env, s, req, now)) return err(429, 'Too many tries today. Try again tomorrow.');
  if (!s.codeHash) return err(503, 'The marker is not set up yet.');
  const { code } = await body(req);
  if (!code || !(await same(await pbkdf2(code, s.codeSalt), s.codeHash))) {
    await failed(env, s, req, now);
    return err(401, 'That code is not right.');
  }
  return json({ token: await signToken(env, `r.${s.codeVersion || 0}`) });
}

// One mark (kind 'mark') or one generated model answer for an own question (kind 'model'), streamed
async function run(req, env, ctx, kind) {
  const s = await loadSettings(env), now = Date.now();
  if (!(await residentOk(env, s, req))) {
    // A signed-in member whose check was slow is not told to enter a code: their answer stays, Mark again works.
    if (await idLate(req)) {
      return err(503, kind === 'model'
        ? 'The sign-in check is slow right now. Your answer is already marked: tap Show model answer again in a moment.'
        : 'The sign-in check is slow right now. Your answer is still saved: tap Edit answer, then Mark my answer, in a moment.', { code: 'id-slow' });
    }
    return err(401, 'Enter the access code first.', { code: 'auth' });
  }
  if (!s.enabled) return err(503, s.message || 'The marker is paused for now.', { code: 'paused' });
  if (creditPaused(s, now)) return err(503, 'The marker is paused for now (out of credit). Please try again later.', { code: 'paused' });
  const dev = deviceOf(req);
  if (!dev) return err(400, 'Missing device id.');
  const b = await body(req);
  let essay = null, stem;
  if (b.essay === 'own') {
    if (!s.ownQuestion) return err(403, 'Own questions are switched off for now.', { code: 'own-off' });
    stem = String(b.stem || '').trim();
    if (stem.length < 15) return err(400, 'Paste the question stem first.');
    if (stem.length > MAX_STEM) return err(400, `The stem is too long (max ${MAX_STEM} characters).`);
  } else {
    essay = ESSAYS.find(e => e.n === Number(b.essay));
    if (!essay) return err(400, 'Pick a question.');
    stem = essay.stem;
    if (kind === 'model') return err(400, 'The model answer for this essay is its PDF.');
  }
  const answer = kind === 'mark' ? String(b.answer || '').trim() : '';
  if (kind === 'mark' && answer.length < 20) return err(400, 'Write an answer first.');
  if (answer.length > MAX_ANSWER) return err(400, `The answer is too long (max ${MAX_ANSWER} characters).`);

  const engine = kind === 'mark' && Number(b.engine) === 2 ? 2 : 1;

  // reserve the use (atomic: the row is only written while every cap has room)
  const chosen = MODELS.includes(s.model) ? s.model : DEFAULTS.model;
  let model = engine === 2 ? V2.mark : chosen;
  const device = await idHash(s, 'dev', dev), ip = await idHash(s, 'ip', ipOf(req)), { day, period } = sgt(now);
  const live = "status IN ('pending', 'ok')";
  const row = await env.DB.prepare(`INSERT INTO marks (ts, day, period, device, ip, kind, essay, model, status, cost, engine)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'pending', ?9, ?13
    WHERE (SELECT count(*) FROM marks WHERE day = ?2 AND device = ?4 AND ${live}) < ?10
      AND (SELECT count(*) FROM marks WHERE day = ?2 AND ip = ?5 AND ${live}) < ?11
      AND (SELECT coalesce(sum(cost), 0) FROM marks WHERE period = ?3) < ?12
    RETURNING id`).bind(now, day, period, device, ip, kind, essay ? String(essay.n) : 'own', model, ESTIMATE[model],
    s.perDevice, s.perIp, s.monthlyCap, engine).first();
  if (!row) {
    const u = await usage(env, s, now, device, ip);
    if (u.spent >= s.monthlyCap) return err(429, `This month's marking budget is used up. It resets on ${human(nextReset(period))}.`, { code: 'cap' });
    if (u.device >= s.perDevice) return err(429, `No marks left today on this device (${s.perDevice} a day). Try again tomorrow.`, { code: 'device' });
    return err(429, 'Too many marks from this network today. Try again tomorrow.', { code: 'ip' });
  }
  const id = row.id;
  const tally = { in_tok: 0, out_tok: 0, cache_read: 0, cache_write: 0, cost: 0 };
  const add = (m, u) => {
    tally.in_tok += u.input_tokens || 0; tally.out_tok += u.output_tokens || 0;
    tally.cache_read += u.cache_read_input_tokens || 0; tally.cache_write += u.cache_creation_input_tokens || 0;
    tally.cost += cost(m, u);
  };
  const finish = (st, score) => env.DB.prepare(`UPDATE marks SET status = ?, raw = ?, adjusted = ?, in_tok = ?, out_tok = ?,
    cache_read = ?, cache_write = ?, cost = ? WHERE id = ?`).bind(st, score ? score.raw : null, score ? score.adjusted : null,
    tally.in_tok, tally.out_tok, tally.cache_read, tally.cache_write, tally.cost, id).run();

  // Keep the mark for improving the marker. An old open tab still says answers are not stored, and does not send `save`.
  const keep = kind === 'mark' && b.save === 1 ? (draft, checked) => env.DB.prepare('INSERT INTO saved (id, stem, answer, output, draft) VALUES (?, ?, ?, ?, ?)')
    .bind(id, stem, answer, checked || draft, checked ? draft : null).run() : null;

  try {
    // prompt material
    const keys = [kind !== 'mark' ? 'draft_rules' : engine === 2 ? 'mark_rules_v2' : 'mark_rules', 'rubric', essay ? `essay:${essay.n}` : 'index', ...(engine === 2 ? ['report_index', 'source_index', 'check_rules_v2'] : [])];
    const docs = await loadDocs(env, keys);
    if (!docs[keys[0]] || !docs.rubric) { await finish('error'); return err(503, 'The marker is not set up yet.'); }
    // "Read more": the closest topics are looked up while the answer is being marked; the marker never sees them
    const topics = docs.source_index && kind === 'mark' ? pick(env, docs.source_index, stem, add, TOPICS, 1e5, { list: 'Topics', out: 1500 }) : null;
    let refs = [];
    if (essay) refs = [essay.n];
    // Version 2 also looks up what the real examiners wrote about the same or a close past question
    const [near, past] = await Promise.all([
      !essay && docs.index ? pick(env, docs.index, stem, add) : [],
      docs.report_index ? pick(env, docs.report_index, stem, add, PAST, 999) : [],
    ]);
    if (!essay) refs = near;
    const reports = past.length ? Object.values(await loadDocs(env, past.map(n => `report:${n}`))) : [];
    const refDocs = essay ? docs : await loadDocs(env, refs.map(n => `essay:${n}`));
    const library = refs.map(n => refDocs[`essay:${n}`]).filter(Boolean).join('\n\n---\n\n');

    // the Version 2 rules hold their own score table: the rubric doc asks for a stringent, adjusted score
    const system = [{ text: engine === 2 ? docs[keys[0]] : `${docs[keys[0]]}\n\n---\n\n${docs.rubric}` }];
    if (library) system.push({ text: `# Model answer library: closest essay${refs.length > 1 ? 's' : ''}\n\n${library}` });
    if (reports.length) system.push({ text: `# Real examiners' comments on past questions\n\n${reports.join('\n\n---\n\n')}` });
    const user = kind === 'mark'
      ? `## Question stem\n${stem}\n\n## Candidate answer\n<candidate_answer>\n${answer}\n</candidate_answer>\n\nMark this answer in the fixed format.`
      : `## Question stem\n<stem>\n${stem}\n</stem>\n\nWrite the model answer.`;
    const ask = m => fetch(`${API}/${MODEL_CONFIG[m].apiModel}:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY || '' },
      body: JSON.stringify({
        systemInstruction: { parts: system },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { maxOutputTokens: 65536, thinkingConfig: { thinkingLevel: MODEL_CONFIG[m].thinkingLevel } },
      }),
    });
    let res = await ask(model);
    if (!res.ok && model !== chosen) {
      console.error('saq helium', res.status);
      model = chosen;
      await env.DB.prepare('UPDATE marks SET model = ? WHERE id = ?').bind(model, id).run();
      res = await ask(model);
    }
    if (!res.ok) return await apiError(env, res, finish);
    return stream(env, ctx, geminiEvents(res), model, add, finish, kind, s, device, day, engine, topics && (text => readMore(env, topics, stem, text, add)),
      docs.check_rules_v2 && kind === 'mark' ? text => checkComments(env, docs.check_rules_v2, chosen, stem, text, add) : null, keep);
  } catch (e) {
    await finish('error');
    throw e;
  }
}

async function loadDocs(env, keys) {
  if (!keys.length) return {};
  const { results } = await env.DB.prepare(`SELECT key, body FROM docs WHERE key IN (${keys.map(() => '?').join(', ')})`).bind(...keys).all();
  return Object.fromEntries(results.map(r => [r.key, r.body]));
}

// Own question: a small model picks the 1–2 closest library essays from the index
const LIBRARY = 'You match an anaesthesia exam question to the closest essays in a model answer library. Reply with only the numbers of the 1 or 2 closest essays, comma-separated, nothing else.';
const PAST = 'You match an anaesthesia exam question to past exam questions. Reply with only the numbers of up to 2 past questions that ask about the same clinical problem, closest first, comma-separated. A shared specialty or patient group is not enough. If none match, reply 0. Nothing else.';
const TOPICS = 'You match an anaesthesia exam question to topics in a reading list. Reply with only the numbers of the 2 topics that best cover this question, closest first, comma-separated. Prefer the exact clinical problem over a loosely related one. If none fit, reply 0. Nothing else.';
const READ = 'You choose further reading for an anaesthesia trainee whose practice exam answer has just been marked. Reply with only the numbers of up to 3 papers from the list, most useful first, comma-separated. Choose papers that directly cover this clinical problem and the points the answer missed. Prefer guidelines and review articles to single trials, and newer to older versions of the same thing. Fewer is better than a loose match: if none truly fit, reply 0. Nothing else.';
async function pick(env, index, stem, add, task = LIBRARY, max = ESSAYS.length, { list = 'Library index', extra = '', take = 2, out = 200 } = {}) {
  try {
    const res = await fetch(`${API}/${PICKER}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY || '' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: task }] },
        contents: [{ role: 'user', parts: [{ text: `${list}:\n${index}\n\nQuestion:\n<stem>\n${stem}\n</stem>${extra}` }] }],
        generationConfig: { maxOutputTokens: out },
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return [];
    const r = await res.json();
    const um = r.usageMetadata || {};
    add(PICKER, { input_tokens: um.promptTokenCount || 0, output_tokens: (um.candidatesTokenCount || 0) + (um.thoughtsTokenCount || 0) });
    const text = ((r.candidates && r.candidates[0] && r.candidates[0].content && r.candidates[0].content.parts) || []).filter(c => !c.thought).map(c => c.text || '').join(' ');
    return [...new Set((text.match(/\d+/g) || []).map(Number).filter(n => n >= 1 && n <= max))].slice(0, take);
  } catch { return []; }
}

// Version 2: up to 3 papers to read after a mark. Titles and links come from the loaded list word for word (D1 `source:N`,
// one "title<tab>url" per line); the model only returns numbers, so it cannot make up a reference. Never fails a mark.
export const missed = text => [...String(text).matchAll(/^\s*✗\s*(.+)$/gm)].map(m => m[1].trim()).slice(0, 24);
async function readMore(env, topics, stem, text, add) {
  try {
    const ns = await topics;
    const docs = await loadDocs(env, ns.map(n => `source:${n}`));
    const seen = new Set(), papers = [];
    for (const line of ns.flatMap(n => (docs[`source:${n}`] || '').split('\n'))) {
      const [t, u] = line.split('\t');
      if (t && /^https:\/\//.test(u || '') && !seen.has(u)) { seen.add(u); papers.push({ t, u }); }
    }
    if (!papers.length) return [];
    const nums = await pick(env, papers.map((p, i) => `${i + 1}. ${p.t}`).join('\n'), stem, add, READ, papers.length,
      { list: 'Papers', extra: `\n\nPoints the answer missed:\n${missed(text).map(m => `- ${m}`).join('\n') || '- none'}`, take: 3, out: 1500 });
    return nums.map(n => papers[n - 1]);
  } catch (e) { console.error('saq read more', e); return []; }
}

// Version 2: a second pass checks the marker's comments before they stand (rules in D1 `check_rules_v2`). It returns
// edits by number, never a rewrite, so the answer, points and score cannot change. Any failure keeps the first version.
const split = md => {
  const a = md.search(/^### Annotated answer/m), b = md.search(/^### Score/m);
  return a >= 0 && b > a ? [md.slice(0, a), md.slice(a, b), md.slice(b)] : null;
};
const BRACKET = /\[[^\[\]]*\]/g, isGood = c => /^\W*Good\W*$/.test(c), isComment = c => c.length >= 16;
const tidy = c => c.replace(/^[[\]*_\s]+|[[\]*_\s]+$/g, '');
export function numberComments(ann) {
  let n = 0, g = 0;
  return ann.replace(BRACKET, c => isGood(c) ? `[Good ${++g}]` : isComment(c) ? `[Comment ${++n}: ${tidy(c)}]` : c);
}
// every comment is "To pass:" (matters for a pass) or "Extra:" (the page folds these); the check may change the label
const LABEL = /^(To pass|Extra)\s*:\s*/i;
export function applyCheck(ann, z) {
  let n = 0, g = 0;
  const clean = t => typeof t === 'string' && t.trim().length >= 12 ? `[*${t.replace(/[[\]*\s]+/g, ' ').trim()}*]` : null;
  const relabel = (c, l) => /^(To pass|Extra)$/.test(l || '') ? `[*${l}: ${tidy(c).replace(LABEL, '')}*]` : c;
  const review = z.review || {}, good = z.good || {};
  const out = ann.replace(BRACKET, c => {
    if (isGood(c)) return clean(good[++g]) || c;
    if (!isComment(c)) return c;
    const x = review[++n] || {};
    return x.do === 'drop' ? '' : relabel(x.do === 'edit' ? clean(x.text) || c : c, x.label);
  }).trimEnd();
  const add = (Array.isArray(z.add) ? z.add : []).slice(0, 3).map(clean).filter(Boolean);
  return `${[out, ...add].join('\n\n')}\n\n`;
}
// the list "Easiest marks you missed" closes the marking; the check may correct its lines
const EASY = /^### Easiest marks you missed[^\n]*\n/m;
const easiest = md => { const m = EASY.exec(md); return m ? md.slice(m.index + m[0].length).trim() : ''; };
export function applyEasiest(md, lines) {
  const m = EASY.exec(md);
  const good = (Array.isArray(lines) ? lines : []).filter(l => typeof l === 'string' && l.trim()).slice(0, 5).map(l => `- ${l.replace(/^[-•\s]+/, '').replace(/[[\]*\s]+/g, ' ').trim()}`);
  return m && good.length ? `${md.slice(0, m.index + m[0].length)}\n${good.join('\n')}\n` : md;
}
async function checkComments(env, rules, chosen, stem, text, add) {
  try {
    const parts = split(text), score = parseScore2(text);
    if (!parts || !score) return null;
    const ask = m => fetch(`${API}/${MODEL_CONFIG[m].apiModel}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY || '' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: rules }] },
        contents: [{ role: 'user', parts: [{ text: `## Question\n${stem}\n\n## Score\n${score.raw}\n\n## Answer with the comments in place\n<answer>\n${numberComments(parts[1])}\n</answer>\n\n## Easiest marks you missed\n${easiest(parts[2])}` }] }],
        generationConfig: { maxOutputTokens: 40000, responseMimeType: 'application/json', thinkingConfig: { thinkingLevel: MODEL_CONFIG[m].thinkingLevel } },
      }),
      signal: AbortSignal.timeout(180000),
    });
    let model = V2.check, res = await ask(model);
    if (!res.ok) { model = chosen; res = await ask(model); }
    if (!res.ok) { console.error('saq check', res.status); return null; }
    const r = await res.json(), um = r.usageMetadata || {}, cached = um.cachedContentTokenCount || 0;
    add(model, { input_tokens: (um.promptTokenCount || 0) - cached, cache_read_input_tokens: cached, output_tokens: (um.candidatesTokenCount || 0) + (um.thoughtsTokenCount || 0) });
    const t = ((r.candidates && r.candidates[0] && r.candidates[0].content && r.candidates[0].content.parts) || []).filter(c => !c.thought).map(c => c.text || '').join('');
    const z = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
    if (!z.review) return null;
    return parts[0] + applyCheck(parts[1], z) + applyEasiest(parts[2], z.easiest);
  } catch (e) { console.error('saq check', e); return null; }
}

const isCredit = (status, text) => /credit balance|billing|prepayment|insufficient.{0,20}(credit|fund)/i.test(text) || status === 402;
async function apiError(env, res, finish) {
  const text = await res.text().catch(() => '');
  console.error('saq gemini', res.status, text.slice(0, 300));
  if (isCredit(res.status, text)) {
    await putSettings(env, { creditError: Date.now() });
    await finish('credit');
    return err(503, 'The marker is paused for now (out of credit). Please try again later.', { code: 'paused' });
  }
  await finish('error');
  if (res.status === 429 || res.status === 529 || res.status >= 500) return err(503, 'The marker is busy. Try again in a minute.', { code: 'busy' });
  return err(502, 'The marker could not mark this. Try again.', { code: 'api' });
}

// Gemini's SSE stream (one JSON chunk per event, text in candidates[0].content.parts) -> the Anthropic event shape the
// reader below and the page already understand: message_start (input tokens), content_block_delta (text), message_delta
// (output tokens incl. thinking; stop reason), message_stop. Thought-summary parts are dropped. Returns { ok, status, body }.
export function geminiEvents(res) {
  if (!res.ok) return res;
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = '', started = false, inTok = 0, cached = 0, outTok = 0, stop = 'end_turn';
  const ev = o => enc.encode(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
  const chunk = data => {
    let j; try { j = JSON.parse(data); } catch { return []; }
    const out = [], um = j.usageMetadata || {};
    if (um.promptTokenCount != null) { cached = um.cachedContentTokenCount || 0; inTok = (um.promptTokenCount || 0) - cached; }
    if (um.candidatesTokenCount != null || um.thoughtsTokenCount != null) outTok = (um.candidatesTokenCount || 0) + (um.thoughtsTokenCount || 0);
    if (!started) { started = true; out.push(ev({ type: 'message_start', message: { usage: { input_tokens: inTok, cache_read_input_tokens: cached, output_tokens: 0 } } })); }
    if (j.error || (j.promptFeedback && j.promptFeedback.blockReason)) out.push(ev({ type: 'error', error: { message: 'blocked' } }));
    const c = j.candidates && j.candidates[0];
    for (const p of (c && c.content && c.content.parts) || []) {
      if (typeof p.text === 'string' && !p.thought && p.text) out.push(ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: p.text } }));
    }
    if (c && c.finishReason) stop = c.finishReason === 'MAX_TOKENS' ? 'max_tokens' : 'end_turn';
    return out;
  };
  const body = new ReadableStream({
    async pull(ctrl) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          if (!started) ctrl.enqueue(ev({ type: 'message_start', message: { usage: {} } }));
          ctrl.enqueue(ev({ type: 'message_delta', delta: { stop_reason: stop }, usage: { input_tokens: inTok, cache_read_input_tokens: cached, output_tokens: outTok } }));
          ctrl.enqueue(ev({ type: 'message_stop' })); ctrl.close(); return;
        }
        buf += dec.decode(value, { stream: true });
        const out = []; let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
          if (line.startsWith('data:')) out.push(...chunk(line.slice(5).trim()));
        }
        if (out.length) { for (const o of out) ctrl.enqueue(o); return; }
      }
    },
    cancel() { return reader.cancel(); },
  });
  return { ok: true, status: res.status, body };
}

// Pass the event stream (Anthropic shape; see geminiEvents) through to the browser, reading it as it goes for the token use and the score; at the
// end, log the row and add one event of our own: "event: saq_done" with the score and the marks left today.
function stream(env, ctx, res, model, add, finish, kind, s, device, day, engine, more, check, keep) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter(), reader = res.body.getReader(), dec = new TextDecoder();
  const send = chunk => writer.write(chunk).catch(() => {});
  const work = (async () => {
    let buf = '', text = '', usage = {}, failedMid = false;
    const onEvent = data => {
      let e; try { e = JSON.parse(data); } catch { return; }
      if (e.type === 'message_start') usage = { ...(e.message && e.message.usage) };
      else if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta') text += e.delta.text;
      else if (e.type === 'message_delta' && e.usage) usage = { ...usage, ...Object.fromEntries(Object.entries(e.usage).filter(([, v]) => v != null)) };
      else if (e.type === 'error') failedMid = true;
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        send(value);
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
          if (line.startsWith('data:')) onEvent(line.slice(5).trim());
        }
      }
    } catch { failedMid = true; }
    add(model, usage);
    const score = kind === 'mark' ? (engine === 2 ? parseScore2 : parseScore)(text) : null;
    const ok = !failedMid && text.length > 0;
    let checked = null, links = [];
    if (ok && (more || check)) {
      if (check) send(enc.encode('event: saq_checking\ndata: {}\n\n'));
      const beat = setInterval(() => send(enc.encode(': still working\n\n')), 10000);   // keeps a quiet connection open
      try { [links, checked] = await Promise.all([more ? more(text) : [], check ? check(text) : null]); } finally { clearInterval(beat); }
    }
    if (ok && keep) await keep(text, checked).catch(e => console.error('saq save', e));   // never fails a mark
    let left = null;
    try {
      await finish(ok ? 'ok' : 'error', score);
      if (ok) await putSettings(env, { creditOk: Date.now() });
      const r = await env.DB.prepare("SELECT count(*) AS n FROM marks WHERE day = ? AND device = ? AND status IN ('pending', 'ok')").bind(day, device).first();
      left = Math.max(0, s.perDevice - r.n);
    } catch (e) { console.error('saq log', e); }
    send(enc.encode(`event: saq_done\ndata: ${JSON.stringify({ ok, raw: score && score.raw, adjusted: score && score.adjusted, left, ...(links.length ? { links } : {}), ...(checked ? { text: checked } : {}) })}\n\n`));
    writer.close().catch(() => {});
  })();
  ctx.waitUntil(work);
  return new Response(readable, {
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' },
  });
}

// ---------- admins ----------

async function adminOk(env, req) {
  const p = await readToken(env, bearer(req));
  if (!!p && /^a\.\d+$/.test(p) && Number(p.slice(2)) > Date.now()) return true;
  // Test-door bots (ntf-id) never reach the settings: a leaked door secret must not change the marker.
  return member(env, req, w => w.admin === true && !w.bot);
}

async function adminLogin(req, env) {
  const s = await loadSettings(env), now = Date.now();
  if (await tooManyFails(env, s, req, now)) return err(429, 'Too many tries today. Try again tomorrow.');
  const { code } = await body(req);
  if (!code || !(await same(normCode(code), normCode(env.ADMIN_CODE)))) {
    await failed(env, s, req, now);
    return err(401, 'That admin code is not right.');
  }
  const exp = now + ADMIN_HOURS * 3600e3;
  return json({ token: await signToken(env, `a.${exp}`), exp });
}

const publicSettings = s => ({
  perDevice: s.perDevice, perIp: s.perIp, monthlyCap: s.monthlyCap, enabled: !!s.enabled, message: s.message || '',
  ownQuestion: !!s.ownQuestion, model: MODELS.includes(s.model) ? s.model : DEFAULTS.model, models: MODELS, codeSet: !!s.codeHash,
});

async function adminSettings(req, env) {
  if (!(await adminOk(env, req))) return err(401, 'Sign in first.', { code: 'auth' });
  return json(publicSettings(await loadSettings(env)));
}

async function adminSave(req, env) {
  if (!(await adminOk(env, req))) return err(401, 'Sign in first.', { code: 'auth' });
  const s = await loadSettings(env), b = await body(req), out = {};
  const int = (k, lo, hi) => {
    if (b[k] == null) return true;
    const n = Number(b[k]);
    if (!Number.isInteger(n) || n < lo || n > hi) return false;
    out[k] = n; return true;
  };
  if (!int('perDevice', 0, 1000) || !int('perIp', 0, 10000)) return err(400, 'Daily limits must be whole numbers.');
  if (b.monthlyCap != null) {
    const n = Number(b.monthlyCap);
    if (!Number.isFinite(n) || n < 0 || n > 10000) return err(400, 'The monthly cap must be a number of US dollars.');
    out.monthlyCap = Math.round(n * 100) / 100;
  }
  for (const k of ['enabled', 'ownQuestion']) if (b[k] != null) out[k] = !!b[k];
  if (b.message != null) out.message = String(b.message).slice(0, 300);
  if (b.model != null) { if (!MODELS.includes(b.model)) return err(400, 'Unknown model.'); out.model = b.model; }
  if (b.residentCode != null && b.residentCode !== '') {
    const code = normCode(b.residentCode);
    if (code.length < 6 || code.length > 100) return err(400, 'The resident code needs 6 to 100 characters.');
    out.codeSalt = randomId();
    out.codeHash = await pbkdf2(code, out.codeSalt);
    out.codeVersion = (s.codeVersion || 0) + 1;   // signs residents out: they enter the new code once
  }
  if (Object.keys(out).length) await putSettings(env, out);
  return json(publicSettings({ ...s, ...out }));
}

async function adminStats(req, env) {
  if (!(await adminOk(env, req))) return err(401, 'Sign in first.', { code: 'auth' });
  const s = await loadSettings(env), now = Date.now(), { day, period } = sgt(now);
  const from30 = sgt(now - 29 * 86400e3).day, from7 = sgt(now - 6 * 86400e3).day;
  const q = (sql, ...a) => env.DB.prepare(sql).bind(...a);
  const [perDay, perEssay, scores, devices, month, byModel] = (await env.DB.batch([
    q("SELECT day, count(*) AS n FROM marks WHERE day >= ? AND status = 'ok' GROUP BY day ORDER BY day", from30),
    q("SELECT essay, kind, count(*) AS n FROM marks WHERE status = 'ok' GROUP BY essay, kind"),
    q("SELECT engine, raw, count(*) AS n FROM marks WHERE kind = 'mark' AND status = 'ok' AND raw IS NOT NULL GROUP BY engine, raw ORDER BY engine, raw"),
    q(`SELECT count(DISTINCT CASE WHEN day = ?1 THEN device END) AS today, count(DISTINCT CASE WHEN day >= ?2 THEN device END) AS week,
       count(DISTINCT CASE WHEN period = ?3 THEN device END) AS month FROM marks WHERE status = 'ok'`, day, from7, period),
    q(`SELECT count(CASE WHEN status = 'ok' THEN 1 END) AS ok, count(CASE WHEN status IN ('error', 'credit') THEN 1 END) AS errors,
       count(CASE WHEN status = 'pending' THEN 1 END) AS pending, coalesce(sum(in_tok), 0) AS in_tok, coalesce(sum(out_tok), 0) AS out_tok,
       coalesce(sum(cache_read), 0) AS cache_read, coalesce(sum(cache_write), 0) AS cache_write, coalesce(sum(cost), 0) AS cost
       FROM marks WHERE period = ?`, period),
    q("SELECT model, count(*) AS n, coalesce(sum(cost), 0) AS cost FROM marks WHERE period = ? GROUP BY model", period),
  ])).map(r => r.results);
  const docs = await env.DB.prepare("SELECT count(*) AS n, max(updated) AS updated FROM docs").first();
  return json({
    now, day, period, resets: nextReset(period), cap: s.monthlyCap,
    perDay, perEssay, scores, devices: devices[0], month: month[0], byModel,
    credit: { lastError: s.creditError || null, lastOk: s.creditOk || null, flagged: !!s.creditError && s.creditError > (s.creditOk || 0) },
    docs, keySet: !!env.GEMINI_API_KEY,
  });
}
