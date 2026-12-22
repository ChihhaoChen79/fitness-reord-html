# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A zh-TW fitness workout tracker delivered as a single self-contained `index.html` (no backend, no build step, no npm). All data lives in the browser's IndexedDB/localStorage — there is no sync, so exported/imported JSON backups are the only durable copy. See `README.md` for the full user-facing feature list and deployment instructions (GitHub Pages + "Add to Home Screen" on iOS Safari is the primary target).

## Commands

There is no package.json or build step — this is a static site served as-is. To develop:

```bash
python3 -m http.server 8934   # serve the repo root
# open http://localhost:8934/index.html
```

There is exactly one automated test: `node --test test/golden.test.js`, which checks the video-analysis math (`lib/lift-analysis.js`) against fixtures captured from the original Python prototype (`test/gen_golden.py`) — angles, rep detection, stall detection need to match to a tight tolerance, and "looks right by eye" isn't good enough for that, hence an actual test. It must stay green; run it after touching anything under `lib/`. Everything else in the app is still verified manually in a browser (or drive it with Playwright against the local server above) — click through: add a custom exercise, build a routine, run a live session, run a backfill session, check stats charts render, export/import a backup, run a video analysis. Watch the browser console for errors; there should be none.

## Architecture

Everything that isn't video-analysis-related lives in `index.html` inside one IIFE — that part of the rule still holds. The repo as a whole now ships more than that, because video analysis needs real assets that don't fit in one HTML file:
- `index.html` — markup, CSS, and all JS for the rest of the app
- `vendor/chart.umd.js` — Chart.js, vendored locally on purpose (no CDN scripts)
- `lib/lift-analysis.js` — pure-JS video-analysis math, loaded eagerly via a plain `<script>` tag (tiny, no reason to lazy-load)
- `lib/pose-runner.mjs` + `vendor/mediapipe/**` (~23MB: wasm runtime + pose model) — **lazy-loaded only**, via `import('./lib/pose-runner.mjs')`, and only at the moment the user presses "開始分析" on a picked video, never at app startup
- `sw.js` — service worker, see "Offline caching" below
- `test/` — the golden test and its fixtures

Tailwind was replaced by a small hand-written utility-class layer in the `<style>` block. **Do not reintroduce CDN `<script>`/`<link>` dependencies** — the app must keep working fully offline once loaded, since it's meant to be added to the iOS home screen and used at the gym. Vendor real files locally instead, same as Chart.js and MediaPipe already are.

### Data layer
- IndexedDB (`fitnessTrackerDB`, currently `DB_VERSION = 4`) has object stores, all keyed by `id`: `exercises`, `templates`, `records`, `bodyMetrics`, `tags`, `students`, `aiSuggestions`, `videoAnalyses`. Thin promise wrappers (`dbGet`, `dbGetAll`, `dbPut`, `dbBulkPut`, `dbDelete`, `dbClear`) wrap the raw IDB calls — always go through these rather than opening transactions directly. Adding a store later means bumping `DB_VERSION` again; `onupgradeneeded` creates whatever's missing from `STORES`, which is what upgrades existing users in place.
- `localStorage` holds only two things: app settings (`ft_settings`) and the in-progress workout draft (`ft_draft_session`, autosaved via the debounced `persistDraft()` so a session survives a browser reload).
- On first load, `seedIfEmpty()` inserts the built-in exercise library (`buildSeedExercises()`, ~67 exercises) and default tags if the stores are empty.
- Records/templates snapshot exercise names at save time (`exerciseNameSnapshot`, `templateNameSnapshot`) so renaming/deleting an exercise or template later never changes historical records.

### App state and rendering
- `State` (module-level, **not** exposed on `window`) is the single source of truth: cached DB reads (`State.exercises`, `State.templates`, `State.records`, `State.bodyMetrics`, `State.tags`), per-tab UI state (`State.exercisesView`, `State.templatesView`, `State.historyView`, `State.statsView`, `State.analysisView`), and `State.session` for the active/in-progress workout. Live DOM/API handles that can't be serialized or meaningfully re-rendered (Chart.js instances, the video-analysis player) live in their own module-level variables instead (`chartInstances`, `analysisPlayer`) — not in `State`.
- `App` (exposed as `window.App` so inline `onclick="App.foo(...)"` handlers work) holds every action/handler. There is no framework — `App.render()` picks a `render<Tab>Tab()` function by `State.tab` and replaces `#app.innerHTML` wholesale; `State.session` truthy overrides all tabs and renders the full-screen workout session view instead.
- Reload the DB cache after any write with `await App.reloadAll()` before re-rendering, so `State.*` stays consistent with IndexedDB.

### Important gotcha: full re-render vs. text inputs
Because `App.render()` replaces the whole tab's `innerHTML`, any text/number input whose value is only read from the DOM at submit time will be **silently wiped** if something else (e.g. opening the exercise picker modal) triggers a full re-render while the user is mid-typing. This bit us once with the template-name field. The fix, and the pattern to follow for any new input: give it an `oninput`/`onchange` handler that writes straight into `State` on every change (e.g. `App.tplUpdateName`, `App.sessUpdateSet`, `App.sessUpdateOverallNotes`), and render the input's `value` from that same state. Never rely on reading `document.getElementById(...).value` only at save time.

### Units
Internally everything is stored metric (kg / km). `State.settings.unit` (`metric`/`imperial`) only affects display: `toDisplayWeight`/`toDisplayDistance` convert for rendering, `toStoreWeight`/`toStoreDistance` convert user input back to metric before it's saved. Never store imperial values.

### Tracking types (per-exercise set fields)
`TRACKING_TYPES` lists the four field combinations a set row can have: `weight_reps` (重量×次數), `distance_reps` (距離 in km/mi × 時間(分), unit-converted like weight), `distance_m_reps` (距離 in **raw meters, never unit-converted** × 時間(秒) — for sprints, where km/mi would be silly), and `reps_only` (just 次數, for things like jump rope with no weight or distance dimension). A set is still just `{setNumber, weight?, distance?, reps, completed}` regardless of type — `distance_m_reps` reuses the `distance` field but stores a literal meter value instead of a unit-converted one, and `reps_only` simply never populates `weight`/`distance`.

Any place that renders a set row's inputs or writes to a set from one should go through the shared helpers rather than re-implementing the weight/distance/reps branching: `renderTrackingInputs(trackingType, set, updateFnName, idx, si)` returns the right `<input>`(s) for a type (used by the routine editor, live/backfill session, and History's edit view), `applySetFieldUpdate(set, field, val)` handles the write side (field is `'weight'`, `'distance'`, `'distanceMeters'`, or defaults to reps), and `formatSetSummary(trackingType, set)` renders the "previous value" hint text. Records snapshot `trackingType` per exercise at `finishSession` time (alongside the existing name/template snapshots) so a record's field layout in History stays correct even if the source exercise is later edited or deleted.

### Workout sessions (live vs. backfill)
`State.session` represents both a live, "started now" workout and a backfilled past workout — they share one render/save path (`renderSession()`, `App.finishSession()`), branching on `session.isBackfill`:
- Live sessions get a running `#sessionTimer` (via `App.startSessionTimer()` / `attachSessionTimerDisplay()`), and `finishSession()` uses `nowISO()` as `endTime`.
- Backfill sessions (started from the History tab's "+ 補記錄" button, via `App.startBackfillFromTemplate`/`App.startBackfillBlank`) instead show editable date/time/duration fields (`App.sessUpdateBackfillDate/Time/Duration`), and `finishSession()` derives `endTime` from `startTime + backfillDurationMinutes`.

When finishing a session started from a template, `templateDiffersFromSession()` decides whether to prompt "update the routine?"; when finishing a blank session, the user is prompted to optionally save it as a new template. Both prompts reuse `App.showConfirm`/`App.showModalHtml`.

### Coach mode (multi-profile)
When `State.settings.coachMode` is on, a "學員" (students) tab appears and `records`/`bodyMetrics` become scoped to a profile. There is no `profiles` store — only real students live in the `students` IndexedDB store; the self profile is a synthetic, hardcoded `{id:'self', name:'我自己'}` prepended by `getAllProfiles()`. `State.currentProfileId` (persisted in `localStorage['ft_current_profile']`) is the single global "who" dimension:
- Every record and bodyMetrics row carries `profileId`; `(row.profileId || 'self')` is the read pattern everywhere, so pre-coach-mode data with no `profileId` at all is automatically treated as the self profile — no migration needed.
- `recordsForCurrentProfile()` / `bodyMetricsForCurrentProfile()` are the only functions that should read `State.records`/`State.bodyMetrics` for display (Home's stats, History, Stats tab, `lastRecordForExercise`'s "previous value" hint all go through them). Reading `State.records` directly bypasses the scoping and leaks data across profiles.
- New records/bodyMetrics are tagged with `State.currentProfileId` at creation time (`App.finishSession`, `App.saveBodyMetric`). A session locks in whatever profile was selected when it started, since the profile selector (`renderProfileSelector()`, shown on Home/History/Stats when coach mode is on) is unreachable once a session is active (bottom nav is hidden).
- Templates, exercises, and tags stay global/unscoped by design — only workout history and body metrics are per-profile.
- Deleting a student (`App.deleteStudent`) cascade-deletes their records and bodyMetrics rather than leaving orphaned rows with no profile to view them under.
- Turning coach mode off resets `State.currentProfileId` to `'self'` (`App.setCoachMode`), so the single-user experience is never left mid-scoped to a hidden student.

### AI 訓練建議 (the one deliberate exception to "fully offline, no network")
Everything else in this app works with zero network access. This one feature doesn't, by necessity: there's no backend to hold a secret API key, and the only workable way to get genuine (not hand-coded-heuristic) AI output is bring-your-own-key — the user pastes their own free-tier Google Gemini API key into Settings, and the browser calls `generativelanguage.googleapis.com` directly (one of the few major LLM APIs that supports direct CORS calls from a static page with a user-supplied key).
- **The API key must never end up in `State.settings`/`ft_settings`** — those get serialized wholesale into `App.exportData()`'s backup JSON and restored by `App.importData()`. The key lives in its own `localStorage['ft_gemini_api_key']` (via `loadGeminiApiKey`/`saveGeminiApiKey`, mirrored at runtime in `State.geminiApiKey`), deliberately outside that object, so it's structurally excluded from every backup rather than relying on an exclusion check someone could forget to update. Model name (`settings.aiModel`) and the monthly usage cap (`settings.aiMonthlyLimit`) aren't sensitive and do live in `State.settings` normally.
- A client-side-only monthly counter (`localStorage['ft_ai_usage']`, via `getAiUsageInfo`/`incrementAiUsage`) throttles calls against the free-tier quota. It's an honest best-effort nudge, not a real enforcement boundary (clearing localStorage resets it) — that's an accepted trade-off for a single-user local app with no backend to enforce anything harder.
- `buildTrainingSummaryText(profileId)` turns that profile's last 60 days into a readable zh-TW text summary (reusing the same aggregation patterns as `renderMonthlyReview()` and the stats charts — muscle-group counts, max-weight-trend math), not a raw data dump. `App.generateAiSuggestion()` always shows that exact text in a confirm modal before sending it anywhere, every time (not just once) — the data sent changes per call, so consent has to be per call too.
- Results persist per-profile in the `aiSuggestions` IndexedDB store (`{id, profileId, createdAt, summaryText, suggestionText}`), read through `aiSuggestionsForCurrentProfile()` — same profile-scoping convention as records/bodyMetrics. This store *is* included in backups (it's just generated text, not a secret).
- `callGeminiApi()` is the only `fetch()` call anywhere in the app. If this pattern is ever extended (another provider, another feature), keep going through a single call site like this one so error handling (invalid key, quota/429, network failure, empty/safety-filtered response) and the key's storage isolation stay centralized rather than re-implemented per call site.

### Video analysis (squat/deadlift form check)
The analysis math itself (`lib/lift-analysis.js`, `window.LiftAnalysis`) is a verbatim port of a Python prototype and is pure/stateless — `analyze(seq, lift)` in, a result object out, no DOM/browser dependency, which is what makes it independently testable (see `test/golden.test.js`). Everything else is this app's integration layer:
- **Lazy loading is the load-bearing constraint, not a nice-to-have.** `vendor/mediapipe/**` is ~23MB. `import('./lib/pose-runner.mjs')` must only ever fire from inside `App.startAnalysisRun()`, triggered by the user explicitly starting an analysis — never from `renderAnalysisTab()`/`renderAnalysisList()`/`renderAnalysisNewForm()`, which must stay import-free so simply visiting the tab costs nothing.
- **Per-frame processing is genuinely slow and there's no fast path around it.** `runPose()` seeks the video and runs a full MediaPipe inference per sampled frame — real-device-tested at roughly 1 frame/sec even with GPU delegate on modest hardware, so a 20-second clip is a couple of minutes, not seconds. `App.startAnalysisRun()` calls `runPose(file, { sampleFps: 15, maxWidth: 480, ... })` instead of the kit's own defaults (30fps/720px) specifically to cut that time roughly in half — rep timing/bottom-angle accuracy doesn't need more temporal resolution than that for this use case, so don't raise these back toward the defaults without a real reason. The progress screen (`renderAnalysisProgress()`) exists because of this: a 1-second ticker updates the progress text continuously from the moment the user presses "開始分析" (first during model-load/video-decode, before the per-frame loop even starts, then with live frame-count + elapsed-seconds once it does) — the UI must never go quiet for more than ~1s during a run, since silence reads as "frozen" at these durations, not "working." `App.analysisFileSelected()` also estimates and displays frame count/duration *before* the user commits to starting, for the same reason.
- **No video file is ever stored** (`videoAnalyses` IndexedDB rows hold only numbers/angles/skeleton coordinates/rep metadata, matching the row shape used by `App.startAnalysisRun`) — iOS can evict site storage and a video is huge. Re-viewing the skeleton overlay for a past analysis requires re-picking the same file (`App.analysisReplayFileSelected`), sanity-checked against the stored `videoDuration`/`videoWidth`/`videoHeight` (warns on mismatch, doesn't block).
- **The results page is the one place in the app where `App.render()` must not run during normal operation.** Everywhere else, state change → full `innerHTML` replace is the whole rendering model (see the gotcha above). A live `<video>` + Chart.js instance + `requestVideoFrameCallback` loop cannot survive that. So: `App.render()`'s switch renders the static shell once, then calls `App.initAnalysisPlayer()` afterward (same two-step pattern `App.initStatsCharts()` already uses for Stats) — and from then on, playback-driven UI (overlay skeleton, rep badge) updates by calling canvas/video APIs directly from the frame-callback loop (`App.analysisDrawOverlay`), never by touching `State` + re-rendering. `App.initAnalysisPlayer()` itself always calls `App.teardownAnalysisPlayer()` first, so *if* something does force a re-render of this view (e.g. after linking a record), the player cleanly rebuilds instead of leaking a second video/chart/rAF-loop — but avoid triggering that during playback on purpose.
- `App.teardownAnalysisPlayer()` (cancels the rVFC/rAF handle, destroys the chart, revokes the object URL) is wired into `App.setTab` (leaving the `analysis` tab) and into opening a different analysis — the same places a `State.session`-style "don't lose this silently" guard also lives: `App.setTab` confirms before cancelling an in-progress analysis run (`State.analysisView.run`), exactly like it already does for `State.session`.
- Analyses are profile-scoped the same way records/bodyMetrics/aiSuggestions are (`analysesForCurrentProfile()`, tagged with `State.currentProfileId` at creation, cascade-deleted in `App.deleteStudent`). The optional link to a workout record (`videoAnalyses.link = {recordId, exerciseId, setNumber}`) is stored on the analysis row, not the record — `renderHistoryDetail()` looks it up by scanning `State.videoAnalyses` for a match rather than the record carrying a back-reference.

### Offline caching (`sw.js`)
Every other feature relies on HTTP caching alone, which isn't reliable enough for ~23MB of MediaPipe assets on iOS. `sw.js` keeps two separate caches: the app shell (`index.html`, `vendor/chart.umd.js`, `lib/*`) is cache-first and populated at `install`; `vendor/mediapipe/**` is cache-first but populated lazily on first fetch (i.e. the first time someone actually runs an analysis), never at install, so visiting the app for the first time doesn't force a 23MB download. Cross-origin requests (the Gemini API call) are never intercepted — the fetch handler bails out immediately for any origin that isn't `self.location.origin`, before it ever touches `respondWith`. **`CACHE_VERSION` in `sw.js` must be bumped on any release that changes a cached file's contents** (app-shell file, not MediaPipe assets, since those are content-addressed enough by their fixed filenames that first-successful-fetch-wins is fine) — otherwise returning users keep getting served a stale `index.html` from the old cache indefinitely.

### Release checklist: every commit/push to `main` is a release
This is a live app with no staging environment — a push to `main` is what the user's phone picks up next time it loads (subject to `sw.js` caching above). Every commit that ships to `main` must:
- **Update `APP_BUILD_TIME`** (near the top of `index.html`, shown in Settings as "發布於 ...") to the current date/time. The user relies on this visible timestamp to confirm their phone actually picked up a given release, especially since `sw.js` can otherwise mask that with a stale cache — don't skip it even for a small fix.
- **Bump `CACHE_VERSION` in `sw.js`** if the change touches any app-shell file's contents (`index.html`, `vendor/chart.umd.js`, `lib/*`) — see above. A content change with a stale `CACHE_VERSION` means the new `APP_BUILD_TIME` the user is looking for in Settings never actually reaches their phone.

### Security
User-supplied strings (exercise names, notes, tags, custom exercise descriptions, etc.) are rendered into `innerHTML` template strings — always pass them through `escapeHtml()` before interpolating. IDs (UUIDs from `uid()`) are safe to interpolate into inline `onclick="App.foo('${id}')"` strings unescaped since they never contain user input.

## Git workflow

This repo has a single branch, `main` — commit and push directly to it (no PR-based workflow is in use here).
