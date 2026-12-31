# exams: status

## Now
- 1 Jan 2027 (SGT): Version 2 shows the easiest marks missed first and folds away comments not needed for a pass; it marks with Gemini Helium, falling back to the admin's model.
- 31 Dec 2026 (SGT): Version 2 marks can end with up to 3 "Read more" papers from a checked reference list.
- 15 Dec 2026 (SGT): SAQ marker defaults to Gemini 4 Neon High (`gemini-4-neon-high`, `thinkingLevel: 'high'`), with Gemini 4 Neon Medium (`gemini-4-neon-medium`, `thinkingLevel: 'medium'`) and Gemini 4 Hydrogen (`gemini-4-hydrogen`, `thinkingLevel: 'high'`) selectable in `/saq/admin/`. Fixed `admin/stats` `keySet` to check `GEMINI_API_KEY` and normalized stale model settings to the default.
- 12 Dec 2026 (SGT): SAQ marker now marks with Gemini (`gemini-pro-latest`; `gemini-flash-latest` picks the library essay for own questions), secret `GEMINI_API_KEY`, instead of Claude. Same made-up answers marked by both: raw scores 3/3, 4/4 and 6 vs 7 (adjusted 6/6), so within one mark; one live mark on the deployed Worker returned raw 6, adjusted 6. The page is unchanged (the Worker turns Gemini's stream into the same events). The old `ANTHROPIC_API_KEY` secret is left on the Worker for now.
- 26 Nov 2026: SAQ marker live at /saq/ (admin at /saq/admin/), not yet announced: no links from the Exam Prep pages until it is calibrated.
- Imported from the NTF site repo on 24 Oct 2026; Worker `exams` serves exams.anantf.com.

## Waiting on the owners
- SAQ marker: calibration (sample answers in each band) and a read of real marks before residents get the code; a dedicated API key with its own spend limit; whether to link it from Exam Prep and essays.html.

## Next
1. Check the live host after the first deploy.

## Recently done
- 26 Nov 2026: SAQ marker (pages, Worker API, D1 `exams-saq`, admin page).
- Repo created and the exams pages moved here.

## Decisions
- 24 Oct 2026: one Worker per repo; the old `anantf.com/exams/` and `exams.html` redirect here.
