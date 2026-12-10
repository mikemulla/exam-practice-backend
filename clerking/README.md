# Clerking practice: cases and consultants

Students pick a posting, then a case. The AI plays the patient (or a relative) using only the facts in the case file, then one of the two consultants hears the presentation and marks it against the case checklist.

## Files

- `consultants.js`: Prof. Kolawole Durojaiye ("Thunder", strict) and Dr. Ngozi Amadi ("Aunty Ngozi", gentle), plus the rules both must follow.
- `format.js`: postings, marks per section, and which postings each level sees (400L medicine and surgery, 500L paediatrics and O&G, 600L medicine and surgery; earlier postings stay open).
- `validate.js`: checks every case before the server starts. A broken case stops the server, so mistakes are caught before students see them.
- `cases/`: one file per case. Ids are neutral (`med-01`, `sur-01`, `paed-01`, `obg-01`) because the id appears in the app's web address.
- `plan.js`: the cases still to be written (posting, level, intended diagnosis, patient hint, who gives the history).
- `drafts/`: working files of the case generator (progress, held cases, report). Not committed.

## Writing more cases

`npm run cases:generate` writes every case in `plan.js` that doesn't exist yet, in one run, through Claude's Batch API (half price): Sonnet writes all of them, the validator checks the format, Opus reviews each one like an examiner, and Sonnet fixes what was flagged (up to 2 rounds). Cases that pass go straight into `cases/`; the rest wait in `drafts/held/` with the reasons. Read `drafts/report.md`, run `npm test`, then push.

- Key: `ANTHROPIC_API_KEY` in `.env`, or `ANTHROPIC_API_KEY_FILE` pointing to a text file with the key.
- Budget: stops before any step that could take spending past `CASES_BUDGET_USD` (default $20). About 25 cents a case is normal.
- Stopped halfway (laptop slept, internet dropped)? Run the same command again: it picks up where it stopped and never pays for a step twice.
- `--dry-run` shows what would run and the most it could cost; `--only sur-01,obg-03` writes just those.
- To add a case: add a line to `plan.js` and run the command.

## What a case contains

| Part | What it is | Shown to the student? |
|---|---|---|
| `title`, `complaint`, `ward`, `minutes` | What the case picker shows. Must not give the diagnosis away. | Yes |
| `speaker` | Who answers (patient, mother, daughter…), how they talk, opening line in English and Pidgin | Opening line only |
| `history.facts` | Everything the patient knows. The AI reveals a fact only when the student asks about it. | Only when asked |
| `examination` | Findings by system. Given only for the system the student examines. | Only when examined |
| `investigations` | Results. Given only when the student requests that test. | Only when requested |
| `testAliases` | Short names students type for a test that isn't a standard one (e.g. "MP", "SBR", "genotype") | No |
| `answer` | Diagnosis, differentials, management, and `hiddenWords` that must never appear in the title or complaint | After presenting |
| `checklist` | Marked items. Must add up to history 25, examination 20, summary 10, differentials 15, investigations 15, management 15 (total 100). | After presenting |
| `viva`, `teaching` | Questions the consultant may ask, and the take-home point | After presenting |

## Doctor review checklist (for each case)

1. Is the story realistic for a Nigerian teaching hospital, and are the findings consistent with each other?
2. Are the investigation results and units correct?
3. Is the diagnosis right, and are the differentials the ones an examiner would expect?
4. Does management match current Nigerian practice and the drugs actually available?
5. Would the checklist marks feel fair to a finals examiner?
