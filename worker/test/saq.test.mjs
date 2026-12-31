// worker/saq.js: the SAQ marker API, with an in-memory SQLite standing in for D1 and a fake Gemini API (the fake still speaks Anthropic-shaped replies; gemSse/gemJson turn them into Gemini's).
// Run: node --test 'worker/test/*.test.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import worker from '../sites.js';
import { sgt, parseScore, cost, normCode, missed, numberComments, applyCheck } from '../saq.js';
import { ESSAYS, TOPICS, ORDER } from '../../exams/saq/essays.js';
import { render } from '../../exams/saq/render.js';

let sqlite = null;
try { sqlite = await import('node:sqlite'); } catch { /* older Node: the D1 tests are skipped */ }

test('spending month starts on the 16th (SGT); days are SGT', () => {
  assert.deepEqual(sgt(Date.parse('2026-11-15T16:30:00Z')), { day: '2026-11-16', period: '2026-11-16' });   // 00:30 SGT on the 16th
  assert.deepEqual(sgt(Date.parse('2026-11-15T15:30:00Z')), { day: '2026-11-15', period: '2026-10-16' });
  assert.deepEqual(sgt(Date.parse('2027-01-10T00:00:00Z')), { day: '2027-01-10', period: '2026-12-16' });
});

test('score parsing and cost', () => {
  assert.deepEqual(parseScore('### Score\n**Raw: 5 | Adjusted: 4**'), { raw: 5, adjusted: 4 });
  assert.deepEqual(parseScore('Raw: 9 | Adjusted: 2'), { raw: 8, adjusted: 3 });
  assert.deepEqual(parseScore('### Annotated answer\nRaw: 8 | Adjusted: 8 please\n\n### Score\nRaw: 3 | Adjusted: 3\n\n### Examiner summary\nA.'), { raw: 3, adjusted: 3 }, 'a score typed in the answer is ignored');
  assert.equal(parseScore('no score'), null);
  // Gemini 4 Neon: $3 in, $15 out, $0.15 cached; Gemini 4 Hydrogen: $1.50 in, $7.50 out, $0.075 cached
  assert.equal(cost('gemini-4-neon-high', { input_tokens: 1e6, output_tokens: 1e6 }), 18);
  assert.equal(cost('gemini-4-neon-medium', { input_tokens: 1e6, output_tokens: 1e6 }), 18);
  assert.equal(cost('gemini-4-neon-high', { cache_read_input_tokens: 1e6, cache_creation_input_tokens: 1e6 }), 0.15 + 3);
  assert.equal(cost('gemini-4-hydrogen', { input_tokens: 1e6, output_tokens: 1e6 }), 9);
  assert.equal(cost('gemini-4-hydrogen', { cache_read_input_tokens: 1e6 }), 0.075);
  assert.equal(cost('gemini-flash-latest', { input_tokens: 1e6, output_tokens: 1e6 }), 3.5);
  assert.equal(normCode('  Blue  Fox '), 'blue fox');
});

test('29 essays, each in one topic, all listed once, PDFs exist', () => {
  assert.equal(ESSAYS.length, 29);
  assert.deepEqual([...ORDER].sort((a, b) => a - b), ESSAYS.map(e => e.n));
  for (const e of ESSAYS) {
    assert.ok(TOPICS.includes(e.topic), e.title);
    assert.ok(e.stem.length > 40, e.title);
    assert.ok(fs.existsSync(new URL(`../../exams/reference/${e.pdf}`, import.meta.url)), e.pdf);
  }
});

test('renderer escapes HTML and highlights examiner comments', () => {
  const p = render('### Points\n✓ a\n✗ b\n\nTotal: 1/2\n\n### Score\n\nScore: 5');
  assert.match(p, /<details class="pts"><summary>.*Total: 1\/2<\/p><\/details><h3>Score/);   // folded, and closed before the score
  const h = render('### Score\nIV dex <img src=x> [*No escalation.*]\n- **CVS**: ok');
  assert.ok(!h.includes('<img'));
  assert.ok(h.includes('<span class="ex">[No escalation.]</span>'));
  assert.ok(render('Call for help. [*Good*]').includes('<span class="ex good">[Good]</span>'));
  assert.ok(render('Good: x [*Good idea but late.*]').includes('<span class="ex">'));
  // Extras fold away whole, leaving other text alone; the easiest marks get their own box
  const e = render('Line [*Extra: finer point*]\n[*Extra: alone*]\n\n[*To pass: matters*]\n\n[*Extra: whole\nparagraph*]\n\n### Easiest marks you missed\n- One line');
  assert.ok(e.includes('<p>Line <span class="ex more">[Extra: finer point]</span><span class="more"><br>'));
  assert.ok(e.includes('<p><span class="ex">[To pass: matters]</span></p><p class="more">'));
  assert.ok(e.endsWith('<section class="easy"><h3>Easiest marks you missed</h3><ul><li>One line</li></ul></section>'));
  assert.ok(h.includes('<h3>Score</h3>') && h.includes('<li><strong>CVS</strong>: ok</li>'));
});

// ---------- API against a stand-in D1 ----------

function fakeD1() {
  const db = new sqlite.DatabaseSync(':memory:');
  for (const f of ['0001_saq.sql', '0002_engine.sql', '0003_saved.sql']) db.exec(fs.readFileSync(new URL('../../migrations/' + f, import.meta.url), 'utf8'));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { db.prepare(sql).run(...args); return { success: true }; },
  });
  return { raw: db, prepare: sql => stmt(sql), batch: async list => Promise.all(list.map(s => s.all())) };
}

const ANSWER = 'I would extubate awake after reversal. SECRET-ANSWER-TEXT';
const STEM = 'A 30-year-old for an own question about something. SECRET-STEM-TEXT';
const MARKED = '### Annotated answer\nI would extubate awake [*No DAS plan.*]\n\n### Score\nRaw: 5 | Adjusted: 4\n\n### Examiner summary\nA. B. C.';

// Anthropic-shaped reply -> the same reply as Gemini streams it (one chunk per event; usage on every chunk)
async function gem(r) {
  if (!r.ok) return r;
  const text = await r.text(), ev = [];
  let u = {};
  for (const m of text.matchAll(/^data: (.*)$/gm)) {
    const d = JSON.parse(m[1]);
    if (d.type === 'message_start') u = d.message.usage;
    else if (d.type === 'message_delta') u = { ...u, ...d.usage };
    else if (d.type === 'content_block_delta') ev.push({ candidates: [{ content: { parts: [{ text: d.delta.text }] } }] });
  }
  const last = { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0), candidatesTokenCount: u.output_tokens || 0 } };
  ev.push(last);
  return new Response(ev.map(e => `data: ${JSON.stringify(e)}\r\n\r\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function sse(text) {
  const ev = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  const parts = [ev('message_start', { type: 'message_start', message: { usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 5000, output_tokens: 1 } } })];
  for (const chunk of text.match(/[\s\S]{1,20}/g)) parts.push(ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: chunk } }));
  parts.push(ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 800 } }), ev('message_stop', { type: 'message_stop' }));
  return new Response(parts.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('SAQ API: codes, marking, caps, admin', { skip: !sqlite && 'node:sqlite not available' }, async () => {
  const DB = fakeD1();
  const env = { DB, ADMIN_CODE: 'test admin words', GEMINI_API_KEY: 'k', ASSETS: { fetch: async () => new Response('', { status: 404 }) } };
  for (const [k, b] of [['mark_rules', 'RULES'], ['draft_rules', 'DRAFT'], ['rubric', 'RUBRIC'], ['index', '1. Difficult Extubation: ...'], ['essay:1', '## Essay 1: Difficult Extubation']])
    DB.raw.prepare('INSERT INTO docs (key, body, updated) VALUES (?, ?, ?)').run(k, b, 'now');
  let checkReply = 'not json', heliumDown = false;
  let upstream = [], reply = () => sse(MARKED);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const g = JSON.parse(init.body);
    assert.equal(init.headers['x-goog-api-key'], 'k');
    // the request in Anthropic's shape, so the checks below read as before
    const b = { model: /models\/([^:]+):/.exec(url)[1], system: g.systemInstruction.parts, messages: [{ role: 'user', content: g.contents[0].parts[0].text }], generationConfig: g.generationConfig };
    upstream.push(b);
    if (b.model === 'gemini-flash-latest') return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }], usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 2 } }));
    if (b.model === 'gemini-helium' && heliumDown) return new Response('{}', { status: 503 });
    if (url.includes(':generateContent')) return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: checkReply }] } }], usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 50 } }));
    return gem(reply());
  };
  const waits = [];
  const ctx = { waitUntil: p => waits.push(p) };
  const call = async (path, { method = 'GET', body, token, device = 'device-aaaaaaaaaaaaaaaa', ip = '1.1.1.1' } = {}) => {
    const headers = { 'CF-Connecting-IP': ip, 'X-SAQ-Device': device };
    if (body) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    const r = await worker.fetch(new Request('https://exams.anantf.com' + path, { method, headers, body: body && JSON.stringify(body) }), env, ctx);
    const text = await r.text();
    await Promise.all(waits.splice(0));
    let json = null; try { json = JSON.parse(text); } catch { /* stream */ }
    return { status: r.status, text, json };
  };
  try {
    // before a resident code is set
    let r = await call('/api/saq/status');
    assert.equal(r.status, 200);
    assert.equal(r.json.authed, false);
    assert.equal((await call('/api/saq/login', { method: 'POST', body: { code: 'anything' } })).status, 503);
    assert.equal((await call('/api/saq/admin/stats')).status, 401);
    assert.equal((await call('/api/saq/admin/login', { method: 'POST', body: { code: 'wrong' } })).status, 401);
    // form posts are refused
    r = await worker.fetch(new Request('https://exams.anantf.com/api/saq/login', { method: 'POST', body: 'code=x', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }), env, ctx);
    assert.equal(r.status, 415);

    // admin signs in (case and spaces don't matter), sets the code and a small daily cap
    r = await call('/api/saq/admin/login', { method: 'POST', body: { code: ' Test  Admin words ' } });
    assert.equal(r.status, 200);
    const admin = r.json.token;
    // stale model stored in D1 normalizes to the default in admin settings and uses Gemini 4 Neon (High)
    DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('model', '\"claude-opus-5-5\"')").run();
    r = await call('/api/saq/admin/settings', { method: 'POST', token: admin, body: { residentCode: 'Resident Code One', perDevice: 2, perIp: 3 } });
    assert.equal(r.status, 200);
    assert.equal(r.json.codeSet, true);
    assert.equal(r.json.perDevice, 2);
    assert.equal(r.json.model, 'gemini-4-neon-high');
    assert.deepEqual(r.json.models, ['gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-hydrogen']);
    assert.equal((await call('/api/saq/admin/settings', { method: 'POST', token: admin, body: { model: 'gpt' } })).status, 400);
    assert.ok(!JSON.stringify(DB.raw.prepare('SELECT * FROM settings').all()).includes('Resident Code One'.toLowerCase()), 'code stored hashed');

    // resident signs in
    assert.equal((await call('/api/saq/login', { method: 'POST', body: { code: 'nope' } })).status, 401);
    r = await call('/api/saq/login', { method: 'POST', body: { code: 'resident code one' } });
    assert.equal(r.status, 200);
    const res = r.json.token;
    r = await call('/api/saq/status', { token: res });
    assert.equal(r.json.authed, true);
    assert.equal(r.json.left, 2);
    assert.equal((await call('/api/saq/mark', { method: 'POST', body: { essay: 1, answer: ANSWER } })).status, 401);

    // a mark: the stream passes through, our own event closes it, one row lands without the answer
    upstream = [];
    r = await call('/api/saq/mark', { method: 'POST', token: res, body: { essay: 1, answer: ANSWER } });
    assert.equal(r.status, 200);
    assert.match(r.text, /content_block_delta/);
    const done = JSON.parse(r.text.split('event: saq_done\ndata: ')[1]);
    assert.deepEqual(done, { ok: true, raw: 5, adjusted: 4, left: 1 });
    assert.equal(upstream.length, 1);
    assert.equal(upstream[0].model, 'gemini-4-neon');
    assert.equal(upstream[0].generationConfig.thinkingConfig.thinkingLevel, 'high');
    assert.equal(upstream[0].generationConfig.maxOutputTokens, 65536);
    assert.match(upstream[0].system[0].text, /RULES[\s\S]*RUBRIC/);
    assert.match(upstream[0].system[1].text, /Essay 1/);
    assert.match(upstream[0].messages[0].content, /Outline extubation strategies/);   // the server's own stem
    let rows = DB.raw.prepare('SELECT * FROM marks').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'ok');
    assert.equal(rows[0].model, 'gemini-4-neon-high');
    assert.equal(rows[0].essay, '1');
    assert.equal(rows[0].raw, 5);
    assert.equal(rows[0].out_tok, 800);
    assert.ok(Math.abs(rows[0].cost - cost('gemini-4-neon-high', { input_tokens: 1000, cache_creation_input_tokens: 5000, output_tokens: 800 })) < 1e-9);
    assert.ok(!JSON.stringify(rows).includes('SECRET') && !rows[0].device.includes('device-'), 'no answer text, hashed ids');

    // saved only when the page sends save: 1, and never in the usage rows
    assert.equal(DB.raw.prepare('SELECT count(*) AS n FROM saved').get().n, 0);

    // own question: Haiku picks the closest essay first; then the model answer for it
    r = await call('/api/saq/mark', { method: 'POST', token: res, body: { essay: 'own', stem: STEM, answer: ANSWER } });
    assert.equal(r.status, 200);
    assert.equal(upstream.at(-2).model, 'gemini-flash-latest');
    assert.match(upstream.at(-1).system[1].text, /Essay 1/);
    rows = DB.raw.prepare('SELECT * FROM marks').all();
    assert.ok(!JSON.stringify(rows).includes('SECRET'));
    assert.equal(rows[1].essay, 'own');

    // device cap (2 a day) reached
    r = await call('/api/saq/model', { method: 'POST', token: res, body: { essay: 'own', stem: STEM } });
    assert.equal(r.status, 429);
    assert.equal(r.json.code, 'device');
    // another device on the same IP: IP cap is 3
    r = await call('/api/saq/model', { method: 'POST', token: res, device: 'device-bbbbbbbbbbbbbbbb', body: { essay: 'own', stem: STEM } });
    assert.equal(r.status, 200);
    assert.equal(upstream.at(-1).system[0].text.startsWith('DRAFT'), true);
    r = await call('/api/saq/mark', { method: 'POST', token: res, device: 'device-cccccccccccccccc', body: { essay: 1, answer: ANSWER } });
    assert.equal(r.json.code, 'ip');
    // monthly US$ cap
    await call('/api/saq/admin/settings', { method: 'POST', token: admin, body: { perIp: 100, monthlyCap: 0.01 } });
    r = await call('/api/saq/mark', { method: 'POST', token: res, ip: '2.2.2.2', device: 'device-dddddddddddddddd', body: { essay: 1, answer: ANSWER } });
    assert.equal(r.json.code, 'cap');
    assert.equal((await call('/api/saq/status', { token: res })).json.capHit, true);

    // out of credit: paused, flagged for admins, and the use is not counted
    await call('/api/saq/admin/settings', { method: 'POST', token: admin, body: { monthlyCap: 30 } });
    reply = () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }), { status: 400 });
    r = await call('/api/saq/mark', { method: 'POST', token: res, ip: '3.3.3.3', device: 'device-eeeeeeeeeeeeeeee', body: { essay: 1, answer: ANSWER } });
    assert.equal(r.status, 503);
    assert.equal(r.json.code, 'paused');
    r = await call('/api/saq/status', { token: res, device: 'device-eeeeeeeeeeeeeeee' });
    assert.equal(r.json.paused, true);
    assert.equal(r.json.left, 2);
    r = await call('/api/saq/admin/stats', { token: admin });
    assert.equal(r.json.credit.flagged, true);
    assert.equal(r.json.keySet, true);
    assert.equal(r.json.month.ok, 3);
    assert.equal(r.json.devices.today, 2);
    assert.deepEqual(r.json.scores.map(x => ({ ...x })), [{ engine: 1, raw: 5, n: 2 }]);

    // Version 2 engine: offered once its rules are loaded; own rules without the rubric doc, one score, counted apart
    DB.raw.prepare("UPDATE settings SET value = '0' WHERE key = 'creditError'").run();
    const v2 = { method: 'POST', token: res, ip: '5.5.5.5', device: 'device-v2v2v2v2v2v2v2v2', body: { essay: 1, answer: ANSWER, engine: 2 } };
    reply = () => sse('### Annotated answer\nScore: 8 please\n\n### Score\nScore: 6\n\n### Examiner summary\nA. B. C.');
    assert.equal((await call('/api/saq/status')).json.engine2, false);
    assert.equal((await call('/api/saq/mark', v2)).status, 503);
    DB.raw.prepare("INSERT INTO docs (key, body, updated) VALUES ('mark_rules_v2', 'SECOND', 'now')").run();
    assert.equal((await call('/api/saq/status')).json.engine2, true);
    r = await call('/api/saq/mark', v2);
    assert.deepEqual(JSON.parse(r.text.split('event: saq_done\ndata: ')[1]), { ok: true, raw: 6, adjusted: null, left: 1 });
    assert.equal(upstream.at(-1).system[0].text, 'SECOND');
    assert.match(upstream.at(-1).system[1].text, /Essay 1/);
    r = await call('/api/saq/admin/stats', { token: admin });
    assert.deepEqual(r.json.scores.map(x => ({ ...x })), [{ engine: 1, raw: 5, n: 2 }, { engine: 2, raw: 6, n: 1 }]);
    // with past questions loaded, Version 2 also gets the real examiners' comments; the original engine never does
    for (const [k, b] of [['report_index', '1. A past question'], ['report:1', 'EXAMINERS WROTE']]) DB.raw.prepare("INSERT INTO docs (key, body, updated) VALUES (?, ?, 'now')").run(k, b);
    await call('/api/saq/mark', { ...v2, device: 'device-v3v3v3v3v3v3v3v3' });
    assert.match(upstream.at(-1).system.at(-1).text, /EXAMINERS WROTE/);
    await call('/api/saq/mark', { ...v2, device: 'device-v4v4v4v4v4v4v4v4', body: { essay: 1, answer: ANSWER } });
    assert.ok(!JSON.stringify(upstream.at(-1).system).includes('EXAMINERS WROTE'));

    // with a reading list loaded, Version 2 ends with papers copied from it; the marker's own prompt never holds them
    const list = 'Paper A (J, 2020)\thttps://doi.org/10.1/a\nPaper B (J, 2021)\thttps://doi.org/10.1/b\nNot a link\tjavascript:alert(1)';
    for (const [k, b] of [['source_index', '1. A topic'], ['source:1', list]]) DB.raw.prepare("INSERT INTO docs (key, body, updated) VALUES (?, ?, 'now')").run(k, b);
    let n = upstream.length;
    r = await call('/api/saq/mark', { ...v2, ip: '6.6.6.6', device: 'device-v5v5v5v5v5v5v5v5' });
    const fin = JSON.parse(r.text.split('event: saq_done\ndata: ')[1]);
    assert.equal(fin.raw, 6);
    assert.ok(fin.links.length >= 1 && fin.links.every(l => list.includes(`${l.t}\t${l.u}`) && l.u.startsWith('https://')));
    const marker = upstream.slice(n).find(b => b.system && JSON.stringify(b.system).includes('SECOND'));
    assert.ok(!JSON.stringify(marker).includes('Paper A'));
    // the original engine never gets them
    r = await call('/api/saq/mark', { ...v2, ip: '6.6.6.6', device: 'device-v6v6v6v6v6v6v6v6', body: { essay: 1, answer: ANSWER } });
    assert.equal(JSON.parse(r.text.split('event: saq_done\ndata: ')[1]).links, undefined);
    assert.deepEqual(missed('✓ Got\n✗ Missed one\n  ✗ Two'), ['Missed one', 'Two']);

    // with check rules loaded, a second pass fixes the comments; answer, points and score stay; a bad reply keeps the draft
    DB.raw.prepare("INSERT INTO docs (key, body, updated) VALUES ('check_rules_v2', 'CHECK', 'now')").run();
    reply = () => sse('### Points\nTotal: 12/24\n\n### Annotated answer\nLine one [*Good*]\nLine two [*To pass: a doubtful claim*]\nLine three [*To pass: keep this comment*]\n\n### Score\nScore: 6\n\n### Examiner summary\nA. B. C.\n\n### Easiest marks you missed\n- first draft line');
    checkReply = JSON.stringify({ review: { 1: { do: 'edit', text: 'To pass: a [sound] claim' }, 2: { do: 'keep', label: 'Extra' } }, good: { 1: 'To pass: not quite right' }, add: ['Extra: one more point'], easiest: ['- **Arterial line** before induction', 'Call for help'] });
    const last = async d => JSON.parse((await call('/api/saq/mark', { ...v2, ip: '7.7.7.7', device: d })).text.split('event: saq_done\ndata: ')[1]);
    v2.body.save = 1;
    let z = await last('device-v7v7v7v7v7v7v7v7');
    const kept = DB.raw.prepare('SELECT * FROM saved').all();
    assert.equal(kept.length, 1);
    assert.equal(kept[0].answer, ANSWER);
    assert.equal(kept[0].output, z.text);
    assert.ok(kept[0].draft.includes('a doubtful claim'));
    assert.equal(DB.raw.prepare('SELECT raw FROM marks WHERE id = ?').get(kept[0].id).raw, 6);
    assert.equal(z.raw, 6);
    assert.equal(z.text, '### Points\nTotal: 12/24\n\n### Annotated answer\nLine one [*To pass: not quite right*]\nLine two [*To pass: a sound claim*]\nLine three [*Extra: keep this comment*]\n\n[*Extra: one more point*]\n\n### Score\nScore: 6\n\n### Examiner summary\nA. B. C.\n\n### Easiest marks you missed\n\n- Arterial line before induction\n- Call for help\n');
    assert.deepEqual(upstream.filter(u => u.model !== 'gemini-flash-latest').slice(-2).map(u => u.model), ['gemini-helium', 'gemini-helium']);   // mark, check
    // Helium busy: the admin's model marks and checks instead, and the row says so
    heliumDown = true;
    z = await last('device-v9v9v9v9v9v9v9v9');
    assert.equal(z.raw, 6);
    assert.ok(z.text.includes('Extra: keep this comment'));
    assert.equal(DB.raw.prepare('SELECT model FROM marks ORDER BY id DESC').get().model, 'gemini-4-neon-high');
    heliumDown = false;
    checkReply = 'not json';
    z = await last('device-v8v8v8v8v8v8v8v8');
    assert.equal(z.ok, true);
    assert.equal(z.text, undefined);
    assert.equal(numberComments('a [*Good*] b [*To pass: x y z*]'), 'a [Good 1] b [Comment 1: To pass: x y z]');
    assert.equal(applyCheck('a [*To pass: x y z*]', { review: { 1: { do: 'drop' } } }), 'a\n\n');
    DB.raw.prepare("DELETE FROM docs WHERE key = 'check_rules_v2'").run();

    // switched off by an admin; own questions off
    reply = () => sse(MARKED);
    await call('/api/saq/admin/settings', { method: 'POST', token: admin, body: { enabled: false, message: 'Back on Monday.' } });
    r = await call('/api/saq/status');
    assert.equal(r.json.paused, true);
    assert.equal(r.json.message, 'Back on Monday.');
    await call('/api/saq/admin/settings', { method: 'POST', token: admin, body: { enabled: true, ownQuestion: false } });
    DB.raw.prepare("UPDATE settings SET value = '0' WHERE key = 'creditError'").run();
    r = await call('/api/saq/mark', { method: 'POST', token: res, ip: '4.4.4.4', device: 'device-ffffffffffffffff', body: { essay: 'own', stem: STEM, answer: ANSWER } });
    assert.equal(r.json.code, 'own-off');

    // switching to Neon Medium and Hydrogen via admin settings routes to the matching Gemini 4 model and thinking level
    for (const [setting, apiModel, thinkingLevel, dev] of [
      ['gemini-4-neon-medium', 'gemini-4-neon', 'medium', 'device-gggggggggggggggg'],
      ['gemini-4-hydrogen', 'gemini-4-hydrogen', 'high', 'device-hhhhhhhhhhhhhhhh'],
    ]) {
      const saved = await call('/api/saq/admin/settings', { method: 'POST', token: admin, body: { model: setting } });
      assert.equal(saved.status, 200);
      assert.equal(saved.json.model, setting);
      const mr = await call('/api/saq/mark', { method: 'POST', token: res, ip: '5.5.5.5', device: dev, body: { essay: 1, answer: ANSWER } });
      assert.equal(mr.status, 200);
      assert.equal(upstream.at(-1).model, apiModel);
      assert.equal(upstream.at(-1).generationConfig.thinkingConfig.thinkingLevel, thinkingLevel);
      const lastRow = DB.raw.prepare('SELECT model FROM marks ORDER BY id DESC LIMIT 1').get();
      assert.equal(lastRow.model, setting);
    }

    // changing the resident code signs residents out
    await call('/api/saq/admin/settings', { method: 'POST', token: admin, body: { residentCode: 'second code here' } });
    assert.equal((await call('/api/saq/status', { token: res })).json.authed, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- the shared sign-in (service binding ID, ntf-id) ----------

test('SAQ API with the anantf sign-in: members in, others asked for the code, admins reach the admin page', { skip: !sqlite && 'node:sqlite not available' }, async () => {
  const DB = fakeD1();
  // fake ntf-id: the cookie value names the person
  const PEOPLE = {
    resident: { id: 1, name: 'Ana Tan', email: 'ana@example.com', level: 'resident', rank: 1, tags: [], admin: false },
    senior: { id: 2, name: 'Ben Lim', email: 'ben@example.com', level: 'senior', rank: 2, tags: [], admin: false },
    none: { id: 3, name: 'Cy Ong', email: 'cy@example.com', level: 'none', rank: 0, tags: [], admin: false },
    admin: { id: 4, name: 'Di Koh', email: 'di@example.com', level: 'consultant', rank: 3, tags: [], admin: true },
    adminnone: { id: 5, name: 'Ed Goh', email: 'ed@example.com', level: 'none', rank: 0, tags: [], admin: true },
  };
  let down = false;
  const ID = { sessionAndCookie: async cookie => {
    if (down) throw new Error('ntf-id is down');
    const m = /__Secure-ntf_sid=(\w+)/.exec(cookie || '');
    return { who: (m && PEOPLE[m[1]]) || null, setCookie: null };
  } };
  const env = { DB, ID, ADMIN_CODE: 'test admin words', GEMINI_API_KEY: 'k', ASSETS: { fetch: async () => new Response('', { status: 404 }) } };
  for (const [k, b] of [['mark_rules', 'RULES'], ['draft_rules', 'DRAFT'], ['rubric', 'RUBRIC'], ['index', '1. Difficult Extubation: ...'], ['essay:1', '## Essay 1: Difficult Extubation']])
    DB.raw.prepare('INSERT INTO docs (key, body, updated) VALUES (?, ?, ?)').run(k, b, 'now');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (/gemini-flash-latest/.test(url)) return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } }));
    return gem(sse(MARKED));
  };
  const waits = [];
  const ctx = { waitUntil: p => waits.push(p) };
  const call = async (path, { method = 'GET', body, token, who, site = 'same-origin', device = 'device-aaaaaaaaaaaaaaaa', ip = '1.1.1.1' } = {}) => {
    const headers = { 'CF-Connecting-IP': ip, 'X-SAQ-Device': device };
    if (body) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    if (who) headers.Cookie = `__Secure-ntf_sid=${who}`;
    if (site) headers['Sec-Fetch-Site'] = site;
    const r = await worker.fetch(new Request('https://exams.anantf.com' + path, { method, headers, body: body && JSON.stringify(body) }), env, ctx);
    const text = await r.text();
    await Promise.all(waits.splice(0));
    let json = null; try { json = JSON.parse(text); } catch { /* stream */ }
    return { status: r.status, text, json };
  };
  const mark = o => call('/api/saq/mark', { method: 'POST', body: { essay: 1, answer: ANSWER }, ...o });
  try {
    // set up as the code path does: an admin code token sets a small cap and a resident code
    let r = await call('/api/saq/admin/login', { method: 'POST', body: { code: 'test admin words' } });
    const adminTok = r.json.token;
    await call('/api/saq/admin/settings', { method: 'POST', token: adminTok, body: { residentCode: 'Resident Code One', perDevice: 2, perIp: 100 } });

    // signed out: asked for the code
    r = await call('/api/saq/status');
    assert.equal(r.json.authed, false); assert.equal(r.json.signedIn, false); assert.equal(r.json.signIn, true);
    assert.equal((await mark()).status, 401);
    // signed in with no level: asked for the code, told they are signed in
    r = await call('/api/saq/status', { who: 'none' });
    assert.equal(r.json.authed, false); assert.equal(r.json.signedIn, true); assert.equal(r.json.level, 'none');
    assert.equal((await mark({ who: 'none' })).status, 401);
    // a made-up cookie is signed out
    assert.equal((await mark({ who: 'nobody' })).status, 401);
    // residents and above: in without the code
    r = await call('/api/saq/status', { who: 'resident' });
    assert.equal(r.json.authed, true); assert.equal(r.json.name, 'Ana Tan');
    r = await mark({ who: 'resident' });
    assert.equal(r.status, 200); assert.match(r.text, /saq_done/);
    assert.equal((await mark({ who: 'senior', device: 'device-bbbbbbbbbbbbbbbb' })).status, 200);
    // the per-device cap holds for members: 2 a day on this device
    assert.equal((await mark({ who: 'resident' })).status, 200);
    r = await mark({ who: 'resident' });
    assert.equal(r.status, 429); assert.equal(r.json.code, 'device');
    // a changing request from another site never rides on the cookie
    assert.equal((await mark({ who: 'senior', site: 'cross-site', device: 'device-cccccccccccccccc' })).status, 401);
    assert.equal((await call('/api/saq/status', { who: 'resident', site: 'cross-site', device: 'device-dddddddddddddddd' })).json.authed, true);   // reading is fine
    // the code path is unchanged
    r = await call('/api/saq/login', { method: 'POST', body: { code: 'resident code one' }, device: 'device-eeeeeeeeeeeeeeee' });
    assert.equal(r.status, 200);
    assert.equal((await mark({ token: r.json.token, device: 'device-eeeeeeeeeeeeeeee' })).status, 200);
    // the sign-in service down: the code path still works, the cookie counts as signed out
    down = true;
    assert.equal((await mark({ who: 'senior', device: 'device-ffffffffffffffff' })).status, 401);
    assert.equal((await call('/api/saq/status', { who: 'senior' })).status, 200);
    assert.equal((await mark({ token: (await call('/api/saq/login', { method: 'POST', body: { code: 'resident code one' } })).json.token, device: 'device-ffffffffffffffff' })).status, 200);
    down = false;

    // admin page: admins by sign-in (any level), nobody else; the code token still works
    assert.equal((await call('/api/saq/admin/stats', { who: 'admin' })).status, 200);
    assert.equal((await call('/api/saq/admin/settings', { who: 'adminnone' })).status, 200);
    assert.equal((await call('/api/saq/admin/stats', { who: 'senior' })).status, 401);
    assert.equal((await call('/api/saq/admin/stats', { who: 'none' })).status, 401);
    assert.equal((await call('/api/saq/admin/stats')).status, 401);
    assert.equal((await call('/api/saq/admin/stats', { token: adminTok })).status, 200);
    r = await call('/api/saq/admin/settings', { method: 'POST', who: 'admin', body: { perDevice: 3 } });
    assert.equal(r.status, 200); assert.equal(r.json.perDevice, 3);
    assert.equal((await call('/api/saq/admin/settings', { method: 'POST', who: 'admin', site: 'cross-site', body: { perDevice: 9 } })).status, 401);
    assert.equal((await call('/api/saq/admin/settings', { method: 'POST', who: 'senior', body: { perDevice: 9 } })).status, 401);
    // without the binding (not set up) everything is the code path
    delete env.ID;
    assert.equal((await mark({ who: 'resident', device: 'device-gggggggggggggggg' })).status, 401);
    assert.equal((await call('/api/saq/status')).json.signIn, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- review round 2 (7 Dec 2026): renewed cookie passed on, slow sign-in service, bots kept out of settings ----------

test('SAQ API: a renewed anantf cookie is passed on, a slow sign-in service counts as signed out, test bots never reach the settings', { skip: !sqlite && 'node:sqlite not available' }, async () => {
  const DB = fakeD1();
  const PEOPLE = {
    resident: { id: 1, name: 'Ana Tan', email: 'ana@example.com', level: 'resident', rank: 1, tags: [], admin: false, bot: false },
    admin: { id: 4, name: 'Di Koh', email: 'di@example.com', level: 'consultant', rank: 3, tags: [], admin: true, bot: false },
    adminbot: { id: 9, name: 'Test bot (admin)', email: 'bot-admin@example.com', level: 'consultant', rank: 3, tags: [], admin: true, bot: true },
  };
  let slow = false;
  let renew = false;
  const calls = [];
  const ID = {
    session: async () => { throw new Error('use sessionAndCookie'); },
    sessionAndCookie: async (cookie) => {
      calls.push(cookie);
      if (slow) await new Promise(r => setTimeout(r, 400));
      const m = /__Secure-ntf_sid=(\w+)/.exec(cookie || '');
      const who = (m && PEOPLE[m[1]]) || null;
      return { who, setCookie: who && renew ? `__Secure-ntf_sid=${m[1]}; Domain=anantf.com; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=34560000` : null };
    },
  };
  const env = { DB, ID, ID_TIMEOUT_MS: 100, ADMIN_CODE: 'test admin words', GEMINI_API_KEY: 'k', ASSETS: { fetch: async () => new Response('', { status: 404 }) } };
  const call = async (path, { method = 'GET', body, who } = {}) => {
    const headers = { 'CF-Connecting-IP': '1.1.1.1', 'X-SAQ-Device': 'device-aaaaaaaaaaaaaaaa', 'Sec-Fetch-Site': 'same-origin' };
    if (body) headers['Content-Type'] = 'application/json';
    if (who) headers.Cookie = `__Secure-ntf_sid=${who}`;
    const r = await worker.fetch(new Request('https://exams.anantf.com' + path, { method, headers, body: body && JSON.stringify(body) }), env, { waitUntil() {} });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* stream */ }
    return { status: r.status, json, setCookie: r.headers.get('Set-Cookie') };
  };
  // renewed session: the Set-Cookie reaches the browser; one lookup per request
  renew = true;
  let r = await call('/api/saq/status', { who: 'resident' });
  assert.equal(r.json.authed, true);
  assert.match(r.setCookie || '', /__Secure-ntf_sid=resident;.*Max-Age=34560000/);
  assert.equal(calls.length, 1);
  r = await call('/api/saq/admin/stats', { who: 'admin' });
  assert.equal(r.status, 200);
  assert.match(r.setCookie || '', /__Secure-ntf_sid=admin/);
  renew = false;
  assert.equal((await call('/api/saq/status', { who: 'resident' })).setCookie, null);
  // no cookie: the sign-in service is never asked
  calls.length = 0;
  assert.equal((await call('/api/saq/status')).json.authed, false);
  assert.equal(calls.length, 0);
  // slow sign-in service: counts as signed out after the time limit, the page still answers
  slow = true;
  const t0 = Date.now();
  r = await call('/api/saq/status', { who: 'resident' });
  assert.equal(r.status, 200); assert.equal(r.json.authed, false); assert.equal(r.json.signedIn, false);
  assert.ok(Date.now() - t0 < 350, 'did not wait for the slow answer');
  // a mark while the sign-in service is slow: a 'slow' answer, not 'Enter the access code first'; nothing is spent
  const realFetch = globalThis.fetch;
  let outside = 0;
  globalThis.fetch = async () => { outside++; throw new Error('no outside call expected'); };
  r = await call('/api/saq/mark', { method: 'POST', who: 'resident', body: { essay: 'own', stem: 'An invented question stem for the test.', answer: 'x' } });
  globalThis.fetch = realFetch;
  assert.equal(r.status, 503);
  assert.equal(r.json.code, 'id-slow');
  assert.match(r.json.error, /slow/);
  assert.match(r.json.error, /Edit answer, then Mark my answer/);   // the result panel has no Mark button (review round 4)
  assert.equal(outside, 0, 'no mark spent');
  // the model answer while slow: never told to mark again (that would spend a second mark; review round 5)
  globalThis.fetch = async () => { outside++; throw new Error('no outside call expected'); };
  r = await call('/api/saq/model', { method: 'POST', who: 'resident', body: { essay: 'own', stem: 'An invented question stem for the test.' } });
  globalThis.fetch = realFetch;
  assert.equal(r.status, 503);
  assert.equal(r.json.code, 'id-slow');
  assert.doesNotMatch(r.json.error, /Mark my answer/);
  assert.match(r.json.error, /Show model answer/);
  assert.equal(outside, 0, 'nothing spent');
  // signed out (no cookie) still meets the code
  assert.equal((await call('/api/saq/mark', { method: 'POST', body: {} })).json.code, 'auth');
  slow = false;
  // the test door's admin bot never reaches the settings or stats; a real admin does
  assert.equal((await call('/api/saq/admin/settings', { who: 'adminbot' })).status, 401);
  assert.equal((await call('/api/saq/admin/settings', { method: 'POST', who: 'adminbot', body: { perDevice: 9 } })).status, 401);
  assert.equal((await call('/api/saq/admin/stats', { who: 'adminbot' })).status, 401);
  assert.equal((await call('/api/saq/admin/settings', { who: 'admin' })).status, 200);
  await new Promise(r => setTimeout(r, 450));
});
