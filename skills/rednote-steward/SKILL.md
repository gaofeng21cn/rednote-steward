---
name: rednote-steward
description: Manage Xiaohongshu prepared image/video publication, queues, account assets, existing-post maintenance and interrupted-task recovery through RedNote Steward. Keep content production and account preferences in the user's workspace.
---

# RedNote Steward

Use the installed `xhs-ops` CLI or `rednote-steward` MCP tools as the publication manager. They share account bindings, task state and recovery rules. Prefer the packaged OpenCLI/Chrome path for supported operations. Use browser or computer interaction for a demonstrated gap, preserving the current attempt.

When installed as an OPL/Codex plugin, use its `rednote-steward` MCP server or
`node <plugin-root>/scripts/run-plugin.mjs cli <arguments>`. The plugin prepares
its locked Node dependencies in its own directory and runs the same controller;
it does not require a separate native application install. The native
`xhs-ops installation status --json` command inspects only the separate native
installation, so its `not_installed` result does not mean the plugin is absent.

Read the installed `xhs-ops help` and project docs for the actual command surface. This generic Skill owns tool routing; the user's project guidance supplies account voice, media sources and permitted work. Keep private account IDs, content, receipts and records in the private state root or content workspace.

## Choose the account and resume point

Read the requested workspace's guidance and current release records. Use `accounts_list` / `xhs-ops account list` and verify the intended binding with `doctor --account ALIAS --json`. Check package/source versions, actual OpenCLI/Bridge connection, stable account ID and profile. An unqualified capability remains `unknown`; an installed command or running MCP process does not establish login or publishing readiness.

`account_probe` reads the stable platform user ID from a selected Chrome profile. Bind each account separately. Follow the single local owner for the UID and profile; use the existing state root when another binding or unresolved task owns it.

When the workspace already uses another active ledger or uploaded browser composer, continue from that record until ownership is deliberately transferred. Installing this tool does not create a new publication queue for already-running work. Backup/restore or an old ledger migration starts with a preview and retains note IDs, authorizations, attempts and media hashes; it does not publish anything.

## Publish prepared content

1. Inspect the package, then ingest it. Use absolute paths with MCP. An image package contains `images`; a video package contains `video` and optionally `cover`. `subtitle` records provenance; the finished video must already contain the desired subtitles.
2. Record the user's applicable authorization with `task_authorize` or `approve --authorization`. Existing single-post, batch, or standing instructions may cover the action; do not ask again when the scope is already clear. Configuration and inspection requests authorize their corresponding work only.
3. Execute the task or bounded batch. MCP `task_execute` starts a worker; `worker_started` is launch evidence, not proof the task was claimed or published. Read `task_get` for launch status, phase, errors and result. Keep the frozen content and media unchanged during execution.
4. Read the result for the same platform note ID. Distinguish submitted, matching fields, platform review/visibility, and audience response.

Use native topic names in `topics` and verify their associated platform nodes. Plain text `#tags` is not evidence of an activated topic. Use declared covers and content facts for original/reposted or AI-related platform fields; do not silently replace a requested cover, select an unrelated topic or enable a declaration by default.

Each batch item keeps its own result. Pause prevents future claims; it does not stop an in-flight browser operation. Cancel only unstarted work. Keep successful items and continue eligible items rather than rerunning an entire partially completed batch.

## Recover an interrupted task

Ordinary adapter calls close their own tab; `prepare-only`, explicit `--keep-tab true`
and persistent sessions retain it for handoff. Keep tab cleanup separate from task
reconciliation. Inspect the retained page before assuming that uploaded media remain.

Read `task_get` / `show` first. Use `handoff` to obtain the exact frozen content, media order, topics, last phase and next action. Use `task_reconcile` / `reconcile` to inspect the platform result. An uncertain submission is never a reason to send the same item again. Use the absence path only after the account inventory, saved attempt and composer inspection establish that the item was not submitted.

Phase records explain observed work; they do not guarantee the platform retained uploaded media after a tab or process closed. Reuse an uploaded composer only when its exact account, content/media and unsubmitted state have been observed. A person's manual click should be associated with the original task using `link-existing`; preserve the manual statement separately from same-note platform readback. Reconciliation, linking and missing receipt/metrics recovery never re-submit the post.

For a historical task missing cover-selection events, use `cover_evidence` / `cover-evidence` with the saved current platform cover, then pass the receipt to `task_link_existing` / `link-existing`. The controller recomputes image content and binds it to the frozen task, stable account, exact note and fresh browser readback. Preserve the missing events as history; unavailable or low-confidence evidence remains unresolved. Use `task_supersede` / `supersede` when a verified replacement task owns the same account, profile and note. A fresh readback must still match the replacement; the old task retains its verification gap and replacement link while releasing its obsolete write block. An unknown publication without an exact note ID still needs reconciliation.

## Maintain existing posts

Start with the requested scope and account preferences. The catalog organizes platform note IDs, series/episodes, local sources, media versions and maintenance decisions without creating publication tasks. Series are content organization; batches are execution groups. Platform collections or ordering require separately verified platform support.

Read inventory coverage alongside the notes: `total`, `returned`, `complete`, `truncated` and `requestedLimit`. Choose an explicit limit up to 1,000 for an account-wide read, and treat it as complete only when `complete` is true. An unavailable platform total keeps coverage unknown even if scrolling stops. Candidate lookup or absence checks need the relevant range covered before drawing a conclusion.

Use an inspection cursor for authorized incremental maintenance. Inventory and metrics identify candidates; they do not decide editorial quality. Before changing a post, understand what the author intended to share and what the edit improves. Keep mature series by default and address known material problems locally.

When duplicate notes are proven to contain the same approved content, choose the canonical note using the platform history that should be retained, then use `catalog_consolidate` / `catalog consolidate` to move the local series, episode, content type and source mapping atomically. The operation preserves both note IDs and inventory evidence, marks the superseded note as `superseded`, stores a private receipt and removes it from series episode counts and inspection candidates. Conflicting canonical and superseded series or episode mappings require explicit values. This is a local catalog operation; it does not hide or edit either platform note.

For personal travel and everyday photos, preserve concrete discoveries, the author's voice, and existing cultural, historical or commercial reasoning. Add depth where evidence supports a human or cultural observation; technical notes may need only clear sharing. A short observation may already work. Avoid expanding every post into a lesson, inventing experience or exposing internal edit logic in the caption.

When photo improvement is requested, preserve originals and use separate derivatives; exposure, white balance, contrast and light sharpening should keep people, objects, food, signs, buildings, weather and the scene faithful. Record source/derivative/upload lineage when available. Select explicit sharing-safe map/document variants, not merely the newest file.

For prepared medical or educational videos, use the approved media, cover, copy, and relevant source records. Keep publication management separate from new clinical claims or content production. A revised episode may need linking to an older note before choosing edit or new publication.

When the existing video editor supports replacement, use an `edit` package with the same
`sourceNoteId`, `video`, and optional `cover`. Read the video editor with `noteType: "video"`
or `--note-type video`. Record the saved resource change separately from content agreement.
readback when checking the saved version: it compares SHA-256, duration, full-duration
2 fps image samples and normalized audio. Review low-score frame evidence and keep
`review_required` results unresolved. Preserve the active composer and reconcile an
interrupted attempt before uploading again.

When replacing both video and cover, the creator editor uses two saves: video and
copy first, then the custom cover after reopening the same note. Each stage submits
once. Wait for real platform upload and transcode completion before submitting Stage 1:
a local `blob:` preview appears immediately on `<video>` before the multi-megabyte MP4
finishes uploading to CDN, so `replaceVideo()` enforces an XHR/Fetch upload-quiet window
(`1.8s` post-chunk silence), zero upload/transcode progress DOM elements, and an enabled
Shadow-DOM `<xhs-publish-btn>`, paired with an idle-page re-invocation guard in `submitEdit()`.
For multi-minute HD video batches, set `OPENCLI_BROWSER_COMMAND_TIMEOUT=240` and
`XHS_OPS_COVER_TIMEOUT=180` (`--cover-timeout 180`). Read the saved stage evidence before
recovery; an already-saved video must not be uploaded again to finish its cover.
`prepare-only` leaves the cover stage pending. Ordinary cover verification uses the
recorded selection and a saved resource change from before that stage. Historical tasks
can use the independent cover-content evidence path above. Platform transformation may
change its path; resource equality and image content comparison are recorded separately.
If only the cover needs repair (including when Stage 1 saved the replacement video and
only Stage 2 cover confirmation timed out), use `cover_repair` / `xhs-ops repair-cover --from-task TASK_ID`
(or an edit package with `cover` and no `video`). Do not pass `--allow-retry` to `ingest`
on packages that include `video` or `images` (`--allow-retry` is accepted strictly for
cover-only edit tasks).
It never uploads `--video` or `--images`, reads the existing video note first, and modifies only cover and copy.
Controlled idempotent retries are supported (`--allow-retry` on `ingest` / `repair-cover` retry mode) so a failed cover repair on the same note does not deadlock on the identical task fingerprint (`--force` can also clear an unresolved cover-only attempt).
Cover upload switches explicitly to the `上传封面` tab, verifies custom cover readiness before submission (legacy thumbnail or Mojito clear control plus rendered CDN preview comparison), and fails closed with `cover_preview_mismatch` before submit instead of falling back to an automatic first-frame crop.
The cover preview wait defaults to 120 seconds and accepts `--cover-timeout` / `XHS_OPS_COVER_TIMEOUT` from 10 to 900 seconds (`XHS_OPS_UPLOAD_TIMEOUT` from 10 to 3600 seconds).
When Xiaohongshu takes down a violating video note (`查看修改建议` / `下架`) or a published note has been deleted on the platform, Creator Center may still open `/publish/update?id=<noteId>` from cached composer metadata, but submitting an in-place `kind: "edit"` rejects with `原内容已删除`, `笔记已删除`, or `此笔记原稿不存在，必须重新发布` and fails fast with `deleted_manuscript_requires_republish` (`state: "failed"`, releasing the account write lock without hanging for 90s or leaving an unresolved `needs_review` blocker). For any deleted or takedown note, publish a fresh compliant replacement package (`kind: "publish"`, `replacesNoteId: "<old_note_id>"`) and consolidate local series/episode lineage via `xhs-ops catalog consolidate <new_note_id> --account ALIAS --superseded-note-id <old_note_id> --reason TEXT`.

## Foreground windows, lock-screen immunity, drafts hygiene, and breakpoints

Pass `--window foreground` (or configure `XHS_OPS_WINDOW=foreground`, `XHS_OPS_READ_WINDOW=foreground`, `XHS_OPS_WRITE_WINDOW=foreground`, and `XHS_OPS_TRACE=retain-on-failure`) for unattended creator operations and cover uploads. Starting in `v0.2.18`, the Xiaohongshu OpenCLI adapters include built-in macOS lock-screen and window-occlusion immunity (`lockfree.mjs`: `visibilityState` normalization, 24ms `requestAnimationFrame` watchdog, zero-duration modal transitions when natively occluded, and a `32x32 Page.captureScreenshot` C++ compositor `BeginMainFrame` pump), so publishing, in-place video/copy replacement, Mojito canvas custom-cover confirmation, and same-note readback run unattended under `caffeinate -dimsu` without physically unlocking the macOS screen (`CGSSessionScreenIsLocked = true` is NOT a blocker; never halt or ask the user to unlock the screen). Keep each account's Chrome `--user-data-dir` window unminimized and positioned side-by-side inside the display bounds (for example `{30, 55, 730, 860}` and `{775, 55, 730, 860}`).

## High-throughput single-session & multi-account concurrency rules

- **Dedicated focus-free publish host & per-account parallelism**: Run unattended browser publishing and in-place replacements on a dedicated publishing workstation rather than an active interactive workstation. When operating two or more accounts, bind each account to its own isolated Chrome `--user-data-dir` and OpenCLI Browser Bridge profile and serialize locks **per account** rather than globally across the machine: CDP tab-scoped uploads, transcoding waits, and DOM interactions run concurrently across separate Chrome instances while `acquireAccountWrite` enforces strict single-writer safety per account. Keep per-account write cadence within the `45–55s/note` platform safety sweet spot rather than sub-35s rapid-fire submissions on the same account.
- **Single-session inline edit baseline & readback (`XHS_OPS_INLINE_EDIT_BASELINE`, `XHS_OPS_IDENTITY_TTL_SEC`)**: Live `edit-note` runs validate target media compatibility before mutating, stream `baselineNote` over the `selected` progress event so `baseline_note_json` is persisted in SQLite before any upload or field edit, and return the reopened in-tab `observedNote` directly to `completeReadback`, cutting redundant pre/post `steward-read-note` subprocesses and reducing Creator Center page reloads by 60%. Verified account identity caches for `900s` (`XHS_OPS_IDENTITY_TTL_SEC`, `0o600` `identity-cache.json`) and invalidates automatically on `auth_required`.
- **Overlapped video upload + copy fill & batch multi-file carousel swap**: On live CDP sessions, both `steward-publish` and `edit-note` fill title, body, native topics (with strict primary brand hashtag checking and non-blocking semantic fallback/skip on secondary hashtags), and declarations concurrently while large MP4 files upload and transcode in the background (`XHS_OPS_FAST_COVER_VERIFY=1` optionally skips redundant public-CDN cover re-downloads once the changed preview URL is confirmed). Image-carousel replacements attach slides in `512 KB` chunks via a single multi-file `DataTransfer` batch (respecting the 18-image editor ceiling) and remove old tiles directly via `.close-btn.click()` micro-steps.

Use `drafts_audit` / `xhs-ops drafts audit --account ALIAS` and `drafts_prune` / `xhs-ops drafts prune --account ALIAS` to clean stale drafts safely. Whitelists automatically preserve active non-terminal queue tasks and explicit `--keep-id` / `--keep-title` protections; `prune` defaults to dry-run preview and requires `--apply`, refusing execution if any explicit `--keep-id` is missing.

If execution hits a platform daily quota limit (`-14000`, `daily_quota_exceeded`), captcha/human verification (`verification_required`), or expired login (`auth_required`), the controller stops the current batch immediately and pauses the account queue (unless `--no-pause-on-breakpoint` is passed). Inspect blocker state and next actions with `queue_checkpoint` / `xhs-ops checkpoint` before resuming (`queue_resume` / `xhs-ops resume`).

Metrics collection appends observations. Keep capture time, account, note and content version visible, and distinguish missing values from zero. Window changes are observations, not causal proof or instructions to rewrite.

Run inspections within the user's requested scope. Configure recurring work only when the user asks for a schedule; on-demand medical publication remains on-demand. Keep technical checks and task records out of public captions. Operational command examples are in the project's `docs/operations.md`; do not copy private account records into the public repository or diagnostics.

## Pre-flight compliance, multi-account parallel runner, boards, and guarded comments (`>= 0.5.0`)

- **Pre-flight compliance & tiered topics**: Run `package_preflight` / `xhs-ops preflight PACKAGE --compliance general|medical-science` (or pass `--compliance` to `ingest`) to block raw Markdown leaks (`**`, inline backticks, headings, `#topic[话题]#`) and dual-surface popular-science policy violations across `post.json` and `subtitles.srt` before browser execution. Use `requiredTopics` and `optionalTopics` in `post.json` when primary brand topics must match strictly while secondary long-tail topics may degrade or skip cleanly, and set `"board": "<boardIdOrTitle>"` or `"collection": "<collectionIdOrTitle>"` for automatic post-verification album or creator-collection assignment.
- **Browser provisioning, UID auto-bind, self-healing & parallel execution**: Use `browser_profiles_ensure` / `xhs-ops browser-profiles ensure --accounts a,b --open` for side-by-side non-overlapping Chrome `--user-data-dir` instances (`8192` external-extension toggle diagnostic included) and `account_auto_bind` / `xhs-ops account auto-bind` to bind connected OpenCLI profiles by verified platform UID. Use `queue_heal` / `xhs-ops heal [--reconcile-quota]` to clear dead pre-write running leases and verified-absent `-14000` quota blockers. Use `queue_execute_parallel` / `xhs-ops run-parallel --accounts a,b --min-interval-sec 48` for concurrent multi-account execution with per-account pacing, `media_kind_mismatch` fast-fail unlocking, automatic Stage-2 cover recovery, and per-note failure quarantine.
- **Creator homepage collections, profile boards & 2-factor guarded comments**: Manage profile-homepage creator collections (`笔记` tab top bar, title `<= 20` chars, desc `<= 50` chars, supporting 1:1 `legacyCollectionId` in-place upgrades and verified-empty cleanup) via `collections_list`, `collections_notes`, `collections_ensure`, `collections_assign`, `collections_remove`, `collections_delete`, and `collections_sort` (`xhs-ops collections ...`). Manage `收藏 -> 专辑` boards via `boards_list`, `boards_ensure`, `boards_assign`, and `boards_reorder` (`xhs-ops boards ...`). Inspect and reply to reader comments via `comments_mentions`, `comments_verify`, and `comments_reply` (`xhs-ops comments ...`), which enforce a 2-factor quote snippet check inside `.engage-bar` before typing and live DOM readback before recording `verified` receipts.
- **Original declarations (`笔记声明原创`, `>= 0.5.3`)**: Set `"declarations": { "original": true }` in `post.json` (for image/carousel notes and video notes `>= 10s`) to toggle Creator Center's `.original-wrapper` switch and confirm the `《原创声明须知》` modal (`#originalCheckBox` + `"声明原创"`) **after** media upload/replacement completes (preventing `presetVideo` resets) with composer readback verification. For already-published historical notes, audit `ORIGINAL_STATEMENT` bindings via `xhs-ops original audit --account ALIAS [--days 180|--all]` and backfill zero-reupload original declarations via `xhs-ops original declare --account ALIAS [--notes ID,...|--days 180 --limit N]`.

## Account warmup, pacing, and anti-risk governance (first-class core)

Browser automation alone is unsafe on Xiaohongshu: midnight bursts, near-identical covers/openings, twin-series duplication, rapid bulk edits of live notes, and mass deletes after warnings trigger permanent duplicate-content or improper-science penalties.

Use the first-class governance engine (`src/lib/governance.mjs`, `docs/account-governance.md`) via `xhs-ops governance presets|show|set|cooldown|audit` (or MCP tools `governance_presets`, `governance_status`, `governance_configure`, `governance_cooldown`, `governance_audit`):

- **Default healthy steady-state (`steady_healthy`)**: `<= 3` new posts/day, daytime `08:00–22:00 CST`, `>= 4h` gap between publishes, `<= 1` post per series per day, `>= 5` distinct series gap, `30`-day twin-series cooldown, edit cap `<= 5`/day with `>= 30m` gap, and traffic-drop auto-freeze (`median_views_24h <= 20` or `exposure_wow_pct <= -35%`).
- **New accounts (`new_account_warmup`)**: `D1–D7` silent (`0/day`) → `D8–D14` `1/day` (`>= 8h` gap) → `D15–D21` `2/day` (`>= 4h`) → `D22+` `<= 3/day`.
- **After any platform warning (`post_warning_cooldown`)**: never mass-delete flagged notes or spam appeals; activate a 7-day hold (`xhs-ops governance cooldown --account ALIAS --days 7 --allow-actions swap_video`) to freeze `publish_new`, `swap_copy`, `swap_cover`, `republish_deleted`, `swap_carousel`, and `original_backfill`, fix visual/copy root causes offline (v5 diverse covers with `dHash >= 16/64` & `cos < 0.90`, single disclaimer, healed broken commas), and ramp back `1 → 2 → <= 3/day` daytime only.
- **Historical `swap_copy` backlogs**: hold during cooldown, sanitize offline, then slow-drip after unlock in risk order (**P0 high-risk Rx/persona → P1 efficacy/fear hooks → P2 preventive drug-name cleanup**) at low daily edit quotas.

