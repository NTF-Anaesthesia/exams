# exams: notes

Lasting rules live in `AGENTS.md`. Points worth remembering (how to test, gotchas, why something is the way it is) go here.

- Installable web apps stay installable but are never prompted (see `AGENTS.md`).
- Pages use paths relative to `exams/` (`assets/`, `fonts/`, logo); links to other NTF pages are absolute https://anantf.com/ addresses.
- The Worker serves only `exams/` (root host); the repo's tools, worker code and config are never served (`.assetsignore`).
- Test: `node tools/check.mjs`; local Worker: `npx wrangler@4 dev --local --port 8799`, then curl the pages.

## SAQ marker (`exams/saq/`, `worker/saq.js`), added 26 Nov 2026

- Residents: one shared access code (entered once per device), pick one of the 29 sample essays or paste their own stem, write, get examiner-style marking streamed back (`Raw: X | Adjusted: Y` on the 3–8 scale). The model answer for a sample essay is its PDF; for an own stem one is generated on request (counts as a mark).
- Admins: `/saq/admin/`, admin code = Worker secret `ADMIN_CODE` (12-hour token, this tab only). Settings live in D1 and apply at once: marks per device and per IP per day, monthly US$ cap (the month starts on the 16th, SGT), marker on/off with a message, own questions on/off, resident code (stored as a salted hash), model.
- Version 2 engine (31 Dec 2026): a tick box by "Mark my answer", off by default, remembered per device. It uses the D1 doc `mark_rules_v2` instead of `mark_rules` + `rubric`: a folded list of the points counted, comments labelled Good / To pass / Extra (the page hides Extras behind a button), a short list "Easiest marks you missed" that the page moves to the top, one score (`Score: X`, stored in `raw` with `adjusted` empty, `marks.engine` = 2). It also looks up the closest past exam questions (`report_index`, `report:N`) and gives the marker what the published examiner reports said. The box shows only when that doc is loaded, so deleting the row hides it. The original engine is unchanged. "Read more" (31 Dec 2026): when `source_index` and `source:N` are loaded (`--sources`), a small model picks up to 3 papers after the mark; titles and links are copied from the list, the marker never sees them, and a failure just shows none. Delete `source_index` to hide it. Comment check: when `check_rules_v2` is loaded (`--check-rules-v2`), a second pass reviews the numbered comments and returns edits as JSON; the page shows the first draft with a notice, then swaps in the checked text (`saq_done.text`). It can also correct the label of a comment and the easiest-marks list. It cannot change the answer, points or score, and a failure keeps the draft. Version 2 marks and checks with Gemini Helium (`V2` in `worker/saq.js`; half the price of Neon); if Helium refuses, the model set in admin takes over. Delete the row to switch it off.
- The Worker answers `/api/*` before the GET/HEAD-only rule and before `resolve()`; every other address is unchanged.
- D1 database `exams-saq` (binding `DB`), schema in `migrations/`. One row per use: time, hashed device and IP, essay number, score, model, tokens, estimated US$. Answers and stems are never stored.
- Prompt material (marking rules, rubric, model answer library) is in D1 only, loaded with `node tools/saq-load.mjs … --remote`; the files are in the private pair repo, never here (`tools/check.mjs` fails if the library appears).
- Secrets: `GEMINI_API_KEY`, `ADMIN_CODE` (`wrangler secret put`). Out of credit (Google Cloud credit, since 12 Dec 2026 Gemini replaces Anthropic here): residents see "marker paused" for 10 minutes after each failed call; the admin page flags it.
- Local test: put `ADMIN_CODE` and `GEMINI_API_KEY` in `.dev.vars` (ignored), then `npx wrangler@4 d1 migrations apply exams-saq --local`, load the docs with `--local`, `npx wrangler@4 dev --local --port 8799`; pages at `http://localhost:8799/exams/saq/`. `worker/test/saq.test.mjs` covers the API with an in-memory SQLite and a fake Gemini API.

## Sign-in for the SAQ marker (added 6 Dec 2026)

- Service binding `ID` = the shared sign-in Worker `ntf-id` (https://github.com/NTF-Anaesthesia/ntf-id). `whoIs()` in `worker/saq.js` asks `env.ID.sessionAndCookie(cookie)` (only when a cookie came with the request); a failure, an answer slower than 5 s or a missing binding counts as signed out, so the code path always works. When ntf-id renewed the session, its `Set-Cookie` is passed on with the API answer, so the browser's cookie is renewed too.
- Marker: a signed-in member at Resident level or above (`rank >= 1`) is in without the code; signed in with level `none`, or signed out, gets the code screen (the page says "signed in, not added yet"). Admin page: anyone `admin` in ntf-id (any level, never an ntf-id test-door bot) or the old admin code. Caps (per device, per IP, monthly) apply the same to both paths; no per-person cap.
- A cookie rides on its own, so a changing request (POST) is accepted on the cookie only with `Sec-Fetch-Site: same-origin` (or an `Origin` on this host); bearer tokens are unchanged.
- The code, the resident code in D1 and `ADMIN_CODE` stay until the owner retires them (Settings page: no resident code set = code path off).
- Test: `worker/test/saq.test.mjs` ("with the anantf sign-in") uses a fake `ID`.
- Accepted: a member has no per-person cap; the per-device cap trusts the browser's device id, so one member could use many ids until the per-IP and monthly caps stop them (as with the shared code).
