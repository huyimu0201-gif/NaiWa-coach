# NaiWa Coach

[简体中文](README_CN.md) · [使用手册](使用手册.md) · [Agent guide](AGENT_GUIDE.md) · [GitHub](https://github.com/huyimu0201-gif/NaiWa-coach) · [MIT](LICENSE)

https://github.com/user-attachments/assets/5d64b509-2c54-4fe4-b297-691346f0916b

**Open your notes, see what to practice next, and check every answer against its source.** NaiWa Coach is a local-first study workspace for exam preparation. It turns your own lecture files and past papers into a daily queue, step-by-step lessons, timed exams and spaced reviews. The core study loop runs on your computer without an account or an API key.

[**Download for Windows x64**](https://github.com/huyimu0201-gif/NaiWa-coach/releases/download/v7.2.1-prism/NaiWa-Coach.exe) · [Release notes and SHA-256](https://github.com/huyimu0201-gif/NaiWa-coach/releases/tag/v7.2.1-prism)

![The new NaiWa Coach home screen on Windows with file, folder and offline lesson options](docs/assets/welcome-v63-zh.jpg)

## What's new in v7.2.1-prism

Choice grading now distinguishes option labels from references in the question and scientific names. LAN pairing requires HTTPS with a certificate trusted by the phone.

## What's new in v7.2.0-prism

- **Read with fewer distractions.** Today, lessons and mock exams use spacing and typography in place of nested cards. Select the label under the question box to check which model will receive your next question.
- **Add a lecture without starting over.** Incremental indexing merges new pages into the existing outline and preserves study history when a source changes. Batched progress updates and a lighter activity indicator address stalls during indexing.
- **Resume while Today loads.** Open your last lesson while the next practice set loads. The course cache now refreshes only the views affected by a change. SQLite reuses idle connections, and daily backup checks run in the background.
- **Know when `agy` is ready.** A reachable command and a model that answered now have distinct statuses. Slow replies get time to arrive, and the local lesson stays available on timeout.
- **Keep your latest draft.** If you keep typing while a save conflict resolves, a delayed reload can no longer replace those edits. Switching topics also discards late lesson responses.
- **Move through a lesson at your pace.** Apple-inspired motion gives buttons, panels and lesson steps consistent timing. Rapid navigation preserves focus and scroll position. Reduced motion follows your system preference.
- **Choose a Prism theme.** Alabaster, Obsidian, Crystal and Parchment use distinct glass tints, shadows and focus rings to separate reading text from floating controls.

![AI teacher settings with the Qwen recommendation list open and no credentials entered](docs/assets/teacher-v63-zh.jpg)

**Today**, **Courses** and **Review** still organize the study loop. Use held-out questions and cross-chapter blind tests to check recall, revisit mistakes in the repair queue and share a course as a three-layer `.naiwa` package. Personal progress is optional. [See the v6.2 study features](docs/V6_2_RELEASE.md).

## Download and try the demo

**Windows desktop.** Double-click `NaiWa-Coach.exe`. The app includes Python and uses WebView2. Select the offline lesson on the cover to begin. To try all bundled courses in a separate library, run `.\NaiWa-Coach.exe desktop --demo --data-dir .\demo-library` in PowerShell. Back up your library and quit the old version before upgrading. Closing the window keeps the lesson and background work running in the system tray. Click the frog or launch the same library again to resume. Right-click the frog and choose **Quit NaiWa Coach** to exit.

**Python 3.11 or later.** Run these commands in a virtual environment at the root of the source checkout to use the web app.

```sh
python -m pip install .
naiwa-coach serve --demo
```

The server opens [the local workspace](http://127.0.0.1:8765). `--demo` adds missing sample courses and preserves existing names. Choose **Orbit**, take the quick placement check and start your first lesson. To keep the demo separate, append `--data-dir ./demo-library` to the command and use the same flag each time. Keep library directories outside any source or import folder.

- For a normal session use `naiwa-coach serve`. Use `--port 0` to pick a free port or `--no-open` to skip opening a browser.
- From a checkout, install with `python -m pip install .`. Upgrade a Git installation with `python -m pip install --upgrade "git+https://github.com/huyimu0201-gif/NaiWa-coach.git"` after saving a separate copy of the library.
- **`naiwa-coach` is the primary command.** `cram-coach` remains a compatible alias. Both use `cram_coach.cli:main`. Reinstall the package to refresh the launchers. The module entry point remains `python -m cram_coach`.

## Live tutor and course compiler

This guide covers v7.2.1-prism.

1. Preview your folders. Keep lectures, past questions and references together. Administrative notes are excluded by default. Local rules work offline. AI indexing first builds a subject outline, then maps excerpts and individual questions into it. You can change indexing providers and resume saved batches from **Re-index**.
2. Start on **Today**. Rate up to five concepts, set the exam date and daily budget, and check each chapter for missing lectures or questions. In the final three days the core path and mock exam stay in reach.
3. Pick **Finals cram** for prerequisites and high-value topics or **Deep study** for three interactive sections. In **Adjust study plan**, enter the exam date, hours left, starting point, goal and optional focus. Each course keeps its own plan locally.
4. Read the offline handout and check its sources. When you ask the AI teacher, the selected provider receives your plan, relevant excerpts, linked questions, recent mistakes and discussion. Ask follow-ups or use **Save and adapt with AI** to change pace mid-lesson. Generate checks on demand. A failed request leaves the lesson and existing checks available. Saved objective questions work offline.
5. New courses start in free mode. You can consult the lecture, ask for help on bank questions or reveal the solution. Strict mode requires two hints before revealing a solution. Four confidence choices and a mistake tag guide the next explanation. Closed-book verification is tracked separately. Opening a source page uses up the unseen status of questions on that page.

## A study session

| What you need | Where to start |
| --- | --- |
| A short break before class | Choose **10 min** on **Today** to prioritize a missed topic or due review. Longer sessions offer 30, 60 and 120 minutes. |
| A plan for the week | Set an exam date and daily hours. Inspect the calendar and the course breakdown. Priority reflects source importance, frequency, points, recurrence and forgetting risk. Moving an item in the current set keeps related tasks together. |
| Help without the answer | **Review → Practice** walks you through the given information, keywords, intuition and derivation before grading. |
| Honest feedback | **Practice** records your prediction before grading. Check your answer beside the reference, open the cited page and label the mistake. A guess, an open book or an early reveal counts against independent recall. |
| A realistic rehearsal | **Mock exam** can lock access to study aids during a closed paper. Resume autosaved answers after a refresh, flag items and reopen the graded report. The default submission grades text locally. Photo transcription and model assistance are separate choices. |
| A prerequisite you keep missing | **Knowledge graph** connects weak topics, red cards and FSRS lapses. Follow a path back to the original page. Use the study sheet for a printable index or a targeted review. |

**Read the forecast with its coverage.** Current and projected retention cover reviewed cards. The exam forecast assumes no more reviews before the exam. Readiness also includes unseen cards in its denominator. An unavailable estimate is shown as a dash. A positive calibration gap means confidence ran higher than observed accuracy. Local FSRS fitting uses eligible reviews from this course and applies changes only after both training and held-out performance improve.

**Clear a T0 red card** by answering the original question correctly twice in succession, closed-book and without help, with at least four elapsed hours before the retest. Sprint mode preserves the interval. A shuffled choice still maps to its original answer key.

| Guided reasoning in Parchment | Answer comparison in Crystal |
| --- | --- |
| [![Current prompt and a hint from Tutor](docs/assets/shot-tutor.webp)](docs/assets/shot-tutor.webp) | [![A perimeter question with the submitted answer and source key](docs/assets/shot-practice.webp)](docs/assets/shot-practice.webp) |

## From a missed question to the next review in v6.0

1. Open **Practice → Scratchpad** to work through the steps on blank paper or a question image. Ink and undo history stay in this browser. Drawing leaves your answer and review history unchanged.
2. Follow a citation such as `[Circuit Notes.pdf p.2]` or check the original page after grading. Select text or drag a rectangle on the PDF to make an excerpt or image card. Reopen the selection from the reviewed card, or pick a linked card on the page.
3. Under **Due cards → Image occlusion**, paste or choose a PNG/JPEG. Hide all labels and recall one, or hide just the target. Each box has its own FSRS schedule. Enter a label for local answer checking, or leave it blank to self-rate visually. Outside text fields, **Space** reveals and **0–5** rates. An early reveal or failed check cannot count as an independent pass.
4. In **Knowledge graph → Trace mistakes**, select the missed topic to see the formula, the conditions in the source and related exam questions. Follow a prerequisite or choose a repair set, 3 minutes or 15 minutes. Suggested links are marked separately.

| Check the page and select a passage | Draw masks and preview each target |
| --- | --- |
| [![A selection on a voltage-divider handout](docs/assets/shot-pdf.webp)](docs/assets/shot-pdf.webp) | [![Editing two independent recall targets](docs/assets/shot-occlusion-editor.webp)](docs/assets/shot-occlusion-editor.webp) |
| [![Working through a question on the scratchpad](docs/assets/shot-scratchpad.webp)](docs/assets/shot-scratchpad.webp) | [![Tracing prerequisite conditions to an exam question](docs/assets/shot-graph.webp)](docs/assets/shot-graph.webp) |

**Commute without a connection.** Open **Library → Audio brief** and choose **Course** or **Due now**. A local script asks each question, pauses for recall and explains a common mistake. Aim for 3–5 minutes with enough material. Short queues yield shorter scripts. Download [the script with sources](docs/assets/shot-brief.webp) as Markdown or save plain text for offline reading. Playback matches English and Chinese passages to voices marked local by the browser. Source text stays in its original language. If a required voice is missing, save the script instead. Listening adds no reviews.

```sh
naiwa-coach audio_brief -c Orbit --source course --lang en -o audio_brief.md
naiwa-coach audio_brief -c Orbit --source today --lang en --format txt
```

**Anki** exports one `NaiWa Coach::<course>` deck. Each [image target](docs/assets/shot-occlusion.webp) becomes a standard note with two rendered faces. Sibling masks stay covered on the answer side in hide-all mode. Keep the original course for editable geometry and scheduling history. Treat exported files as private.

## Bring in your material

Use **Choose folder** on Windows to keep a source folder available for later sync. Dropped files and folders, individual file selections and browser folder imports create local copies. Add revised copies again when the originals change. Review skipped files and source tiers before importing. Use T0 for past papers and required content, T1 for lecture notes and T2 for further reading. A question paper and a separate answer document can be split together. Scanned papers require an explicit recognition choice.

```sh
naiwa-coach ingest_preview ./notes
naiwa-coach ingest ./notes -c Workshop --template stem_formula --mode closed
naiwa-coach issues -c Workshop
naiwa-coach sync -c Workshop
naiwa-coach search "area" -c Workshop
naiwa-coach priority_queue -c Workshop --energy minimum --json
naiwa-coach cheatsheet -c Workshop --mode open --format html > study-sheet.html
```

Use `domain_anchor` for rules and procedures. Import several directories in one call with `ingest lectures exercises -c Workshop`. Sync preserves prior references and deduplicates identical content within the course. `--verify-hash` checks file contents again. By default the importer skips files over 50 MiB and short logs below 300 characters. Review encrypted, damaged, sparse or duplicate files in the import log. Only point it at folders you are authorized to process.

Markdown, TXT, CSV and JSON are read as text. The [Orbit example](cram_coach/demo/Orbit/questions.md) shows page anchors, questions and answers. To make a small source file, save this as `notes.md`.

```md
## Page 8
Anchor: Area = length × width
Q: 3 × 4 = ?
Answer: 12
Analysis: Count three rows of four.
```

Keep originals for page verification. A matching image such as `notes.p8.png` beside the Markdown can supply the page view. A saved question is searchable by its prompt. **Ctrl+V** outside an editor opens a preview for pasted text or a PNG/JPEG. Add a reference answer to create a self-test. Saving a clip uses the local index. Image interpretation is a separate action.

## Pocket practice

<table>
<tr>
<td width="28%"><img src="docs/assets/shot-pocket.webp" width="260" alt="Offline question with an answer waiting to sync"></td>
<td width="28%"><img src="docs/assets/shot-pocket-review.webp" width="260" alt="Revealed answer and thumb-accessible rating controls"></td>
<td valign="top">

1. On trusted Wi-Fi, run `naiwa-coach serve --lan --cert chain.pem --key key.pem` with a certificate trusted by the phone that matches the address. Open **Pair a phone** on the desktop. Use the displayed address and six-digit PIN.
2. On the phone, choose a course and wait until the day's pack is saved. Write or select an answer, reveal the reference, then tap a rating or swipe left for a miss and right for a pass. Undo is available while the event is still local and unsent.
3. Return to the same server and open Pocket. Verify the pending count clears. Interrupted uploads can be retried by event ID. Unmatched events stay separate for inspection.

</td>
</tr>
</table>

**For a cold start without a network**, keep the HTTPS address, port and browser profile stable. Load the app online first and check offline readiness. LAN pairing requires TLS. Keep the private key on your computer.

Select **Mine** to review due excerpts and image cards. The pack carries rendered faces, up to 48 custom cards and 8 MiB of encoded images per course. Deferred cards remain on the desktop. Neither ink nor editable masks go to a vision service. A disconnected phone learns about an exam lock when it reconnects.

The phone stores the pack and pending progress in IndexedDB. Sync sends the result, confidence, elapsed time and identifiers. Typed answers stay on the phone. Avoid clearing site data, switching browser profiles or restoring the library before syncing. A replacement library can invalidate the old queue. Export any isolated pending records from Pocket before clearing them.

## Data and models

- **Library.** New profiles use `~/.naiwa-coach`. When there is no new `study.sqlite`, an existing `~/.cram-coach` library is used in place. If both exist the new library wins. Use `--data-dir` to select another. Keep SQLite, cached pages, exports, browser data and `config.toml` private. Windows Settings saves new API keys with current-user DPAPI protection. The rest of the library, manually configured keys and previous plaintext copies remain unencrypted.
- **Recovery.** In **Library**, rename or archive a course, undo a deletion for seven days, or inspect backup health. Time Machine retains today and the preceding six local calendar days. A full restore replaces **all courses**, clears stale browser drafts and returns an undo checkpoint. Verify recovery before resuming work. Keep a separate off-device backup. A same-disk snapshot cannot cover disk loss.
- **Portability.** Export a course bundle, an Anki deck, an Obsidian vault or the full library. Review the scope before importing. Keep model settings, keys and caches outside shared bundles. For a full ZIP replacement sync all phones first.
- **Scoring limits.** Text matching can miss paraphrases, negation and partly correct explanations. Verify subjective grades on the cited page. Generated explanations and variants require review. A recall estimate describes the model’s expectation and cannot predict an exam score.

### Pick a connection

Start with local rules. Check **Settings → AI teacher** for the current destination. Review **Advanced → Task overrides** and **Advanced → Connections** before enabling a service. The desktop server listens on loopback by default. Keep it for a single trusted user and avoid exposing it through public proxies.

| Route | What can leave the computer |
| --- | --- |
| Full-text search, local grading, local FSRS fitting | These paths require no external model. |
| Local Ollama | Auto-discovery checks the configured loopback service for installed models. It does not download a model. |
| Image input | Compatible connections enable image input by default. You can switch it off in settings. Select **Check my handwritten work** for feedback on the original images. Sealed exams require separate approval. |
| Custom OpenAI or Anthropic API | Configure the URL, endpoint-specific key and model ID. Enabled tasks can send prompts, excerpts and answers. Check overrides for each role. |
| CLI | Rescan tools to find Gemini CLI, Qwen Code, OpenCode, Aider, Kimi CLI and existing clients. A local executable can forward prompts to its signed-in service. Choose a trusted executable and review its account and permissions. |
| Law and standard checks | Citation detection is local. Each lookup requires consent. Only the regulation title or GB identifier is queried. Article and edition comparisons run locally. Use the course syllabus switch to keep the original version. |
| External embeddings | Configure this independently of chat. In the command palette, consent is scoped to the query, course selection and endpoint. External indexing can include course passages. Choose full-text only to disable embeddings. |

Use `naiwa-coach doctor` to inspect available commands. A connection test can contact its provider. For disconnected use, disable external routes, select local full-text retrieval and keep scan recognition off. Model output and embedding caches can contain sensitive derivatives. Protect the whole profile. New `NAIWA_COACH_*` environment variables take precedence over corresponding `CRAM_COACH_*` values.

## Keyboard and appearance

Use **Ctrl+K** for cross-course search and commands, `> ` for commands alone, **Alt+1**, **Alt+2** and **Alt+3** for Today, Courses and Review, **Esc** to close the current layer and **Ctrl+Enter** to submit supported editors. In practice, **Space** advances the current step or flips a card. Use **0–5** after reveal to rate. Choose Alabaster, Obsidian, Crystal or Parchment, comfortable or compact density, sound and motion in Appearance.

## MCP and development

Open **Settings → Advanced → Developer tools** to copy setup instructions for your assistant or inspect the developer configuration. Use `naiwa-coach mcp` as the local stdio server. The [agent guide](AGENT_GUIDE.md) covers planning, gates and side effects. The [companion skill](skills/cram-coach/SKILL.md) retains its existing directory.

```json
{"mcpServers":{"naiwa-coach":{"command":"naiwa-coach","args":["mcp"]}}}
```

From a checkout with Python and Bun, install development dependencies, rebuild the packaged web assets and verify the release.

```sh
python -m pip install -e ".[dev]"
cd web
bun install --frozen-lockfile
bun test
bun run build
cd ..
ruff check .
python -m pytest -q
python tests/audit_release.py
```

Run `python -m pytest -q -s tests/test_course_scale.py` to report cold latency, the 95th percentile of 40 warm HTTP reads per endpoint, JSON sizes and SQL plan checks for a 20-file course with 1,000 pages and 2,000 questions. With Playwright and Chromium available, run `python tests/browser_study_modes.py` after building the frontend. It uses disposable libraries and loopback OpenAI and Anthropic fixtures.

For browser checks, use a Python environment with Playwright and Chromium. Pass `--python` to select the server interpreter when needed. Run `python tests/browser_live.py`, `python tests/browser_wave2.py` and `python tests/browser_pocket.py`. Regenerate these screenshots with `python tests/capture_readme.py --output ./gallery` in a separate output folder. They use the bundled demo, a temporary library and 2× browser rendering. Run the [Wave 3 checks](docs/WAVE3_HANDOFF.md) for canvas, PDF, graph, audio and offline recovery. The five `tests/browser_wave3*.py` scripts use temporary synthetic courses. The HTTPS test also needs `cryptography` in the browser test environment. See the [Wave 1 contracts](docs/WAVE1_HANDOFF.md) and [Wave 2 handoff](docs/WAVE2_HANDOFF.md) for earlier workflows.

## Credits

[Obsidian Prism](https://github.com/RMvdesi/obsidian-prism), [Codex Prism](https://github.com/XiGuaOhh/codex-prism) and [Transitions.dev](https://transitions.dev/) informed earlier palettes and motion. All workspace styles were implemented independently.

[ZhehanLiu0916](https://github.com/ZhehanLiu0916/final-exam-review-skill) informed self-ratings, six-part teaching, quick checks and time planning. [asukaneko](https://github.com/asukaneko/university-final-review-skill) (MIT) inspired subject-specific explanations, priority estimates and recall. [Fy1ng](https://github.com/Fy1ng/FinalExam-Reviewer-SKILL) informed dependency ordering, completeness checks and confidence states at a conceptual level only. No code, prompts or templates from these repositories were copied. [KaTeX](https://katex.org/) 0.19.1 (MIT) is bundled with its [license](cram_coach/static/vendor/katex/LICENSE).

[ZeKaiNie/universal-examprep-skill](https://github.com/ZeKaiNie/universal-examprep-skill) (MIT) inspired the six stages, provenance, material fences and progress line. [HKUDS/DeepTutor](https://github.com/HKUDS/DeepTutor) (Apache-2.0) informed guided study and provider settings.

Design references over the life of this project include emilkowalski/skills, dip/cmdk, emilkowalski/sonner, barvian/number-flow, Jakubantalik/thinking-orbs, ibelick/prompt-kit and assistant-ui/assistant-ui (MIT), vercel/streamdown (Apache-2.0), siteboon/claudecodeui and midday-ai/midday (AGPL-3.0). See [NOTICE](NOTICE) for attribution. Original code and illustration under [MIT](LICENSE).
