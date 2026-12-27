# Changelog

All notable changes to Glad will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> Note:
> Parts of the historical changelog reflect the earlier upstream lineage of the project. Current Glad releases should be interpreted in the context of the local-first Web interface described in the README.

## [Unreleased]

## [2.20.0] - 2026-12-27

### Added

- Add VS Code-style full-history search for both single sessions (Claude, Codex, Antigravity) and group chats via topbar search buttons (without hijacking browser shortcuts).
- Add read-only backend search and turn-detail endpoints (`/api/sessions/{id}/search`, `/api/sessions/{id}/search-turn`, `/api/rooms/{id}/search`, `/api/rooms/{id}/search-detail`) that search all top-level user prompts and official replies across full history beyond pagination and deferred previews.
- Display search matches as row-by-row preview cards with highlighted snippets, match counts, Match Case (`Aa`), role (`All` / `Questions` / `Replies`), and group member filters, with inline click-to-expand full Markdown prompt and reply details plus copy buttons.

## [2.19.4] - 2026-12-20

### Changed

- Upgrade Antigravity (`agy`) question reply cards with clickable single-select (radio) and multi-select (checkbox) option cards, `(Recommended)` badge pills, grouped compact single-line `Other answer (optional)` inputs, draft preservation across re-renders, inline validation, `Cmd/Ctrl + Enter` submission, and compact answered/cancelled summaries.
- Size user message bubbles in Codex/Antigravity conversations to fit short content cleanly (`width: fit-content; max-width: 92%`) instead of stretching across the full row.

### Fixed

- Parse full JSON Schema / MCP Elicitation question definitions in Antigravity (`oneOf`, `anyOf`, `enumNames`, `type: "array"` multi-select `items`, natural numeric key ordering, `required`, and `description`) and support typed multi-select array validation and optional empty field omission during submission.

## [2.19.3] - 2026-12-15

### Changed

- Allow clicking document preview links in local Glad sessions to open regular files outside the session working directory (relative, absolute, `file://`, and symlinks), while preserving the strict session working directory boundary for remote AgentWorkbench-proxied requests.

### Fixed

- Render attribute-free `<br>` / `<br/>` / `<br />` tags as line breaks inside Markdown table cells (and across all Markdown views) while keeping `html: false` XSS protection, inline code spans, and HTML tags with attributes inert.
- Prevent long inline `<code>` strings in mobile group chat and conversation messages from overflowing message bubbles or causing horizontal scrolling of the message list, while keeping fenced code blocks horizontally scrollable within their own boxes.

## [2.19.2] - 2026-12-14

### Added

- Show real-time `Running`, `Approval`, `Input`, and `Error` status badges on session cards (both inside groups and standalone), synced immediately via WebSocket room list updates.

### Fixed

- Restore active groups and their live member session bindings automatically when Glad restarts.
- Automatically remove abandoned empty placeholder groups (`New group`) after switching to a resumed or forked historical group.
- Fix desktop group chat message selection circles overlapping member avatars on hover and selection.

## [2.19.1] - 2026-12-13

### Changed

- Replace the text-wrapping message copy button with a clean, top-right aligned 28x28 copy/check icon button.
- Replace mixed Unicode and emoji icons in the Settings sidebar with a unified, vertically aligned 16x16 SVG icon set.

### Fixed

- Prevent desktop group and member lists from jumping, flickering, or reordering during streaming and polling by deduplicating DOM updates in the group members modal, mention picker, and lobby lists, using constant-height group headers, keeping sidebar group order stable, aligning group member order with join order (while preserving custom drag order), and adding deterministic ID tie-breaking to `SessionManager.List`.

## [2.19.0] - 2026-12-13

### Added

- Add optional global web access password protection (disabled by default) stored in `~/.glad/auth.json` with PBKDF2-SHA256 hashing, dedicated `/login` page, Settings Password management, live WebSocket revocation, and instant CLI clearing via `glad password clear` (plus `glad password status`).
- Add per-group LAN MCP sharing over standard Streamable HTTP (`/api/mcp/rooms/{roomId}`) with per-group Bearer passwords, strict single-room read-only isolation, and a group modal with random password generation, LAN address picker, and one-click copy for MCP URL, Authorization header, Claude Code, Codex, and Cursor/generic MCP configs.
- Add syntax highlighting and header copy buttons to Markdown code blocks, hover copy buttons on conversation messages, and floating "Back to bottom" controls across Claude, Codex, Antigravity, and group chat views.

### Changed

- Redesign Antigravity subagent presentation to attach subagents inline within their originating turns/tool calls, show a transient active pill in the attention rail only while running, inspect full transcripts in a dedicated modal, and poll only when active.
- Unify web UI copy into English, refine light-theme contrast and design tokens, standardize modal `Escape` closing and themed notifications, and relax group chat message auto-folding and desktop left gutter spacing.

### Fixed

- Fix Antigravity terminal resume list to show custom renamed session titles from `SessionNameStore` and preserve stored names during resume.
- Fix Antigravity turn timeline ordering around tool calls, duplicate task-plan cards on replay, top plan dock & working indicator placement, tools stuck in running state after turn completion, paired subagent tool/result transcripts, diff header coloring, and IME composition handling in the composer.

## [2.18.0] - 2026-12-08

### Added

- Automatically restore the previous project's Codex, Claude Code, and Antigravity sessions on startup, preserving names, options, and notification settings. Show restoration progress in the lobby and allow opting out with `--no-restore-sessions`.
- Browse native conversation history from the lobby with tool, date, search, and directory filters, read-only previews, pagination, and continuous restoration of multiple conversations.

### Changed

- Organize lobby header actions into skills, sessions and tasks, and statistics and settings groups, with responsive sizing for narrow sidebars and mobile screens.
- Share native conversation restoration between lobby history, startup recovery, and group member recovery, including Claude transcript hydration.

### Fixed

- Publish notification setting changes so persisted session snapshots stay current.
- Reuse already restored conversations and clean up failed restorations and idle history probes.

## [2.17.0] - 2026-11-28

### Added

- Choose one Supervisor per group from message authors or Members, with synchronized role switches and shared `room_*` MCP tools for reading members, idle task dispatch, stopping turns, temporary approvals, and question answers.
- Read Antigravity native conversation history while members are offline, including paginated original JSONL details.
- Configure Antigravity permissions through seven flat presets, sandbox/access/review switches, and scoped rules. Apply policy changes with an isolated ACP profile, conversation restoration and rollback; save defaults separately.

### Changed

- Replace periodic Supervisor tasks, invocation leases and per-target permission matrices with a group role checked again at each effect boundary. Context remains available through single-message reference selection and previews.
- Move group storage to schema 4 and remove older Glad group records and obsolete Supervisor state. Native Codex, Claude and Antigravity conversations are preserved.
- Keep the latest 200 Supervisor action records in group storage without transferring unused audit history in live snapshots.

### Fixed

- Isolate role locks by group history so a slow provider RPC and a waiting role change cannot stall unrelated groups, including groups reached through runtime aliases.
- Respect Strict and explicit Ask/Deny rules when Antigravity ACP forwards known Glad MCP tools as external-tool approvals; retain daemon authentication and role checks.
- Support Supervisor answers through Claude's existing question protocol without upgrading tool permissions, and label control events with readable actions.
- Separate Antigravity assistant summary segments, stop appending after truncation, and complete native turns whose final planner response has no text.

## [2.16.1] - 2026-11-25

### Changed

- Preserve mobile conversation and group drafts, including attachment ownership, mentions, quotes, skills, and question answers, when navigating between conversations.
- Reuse mounted conversation views across desktop and mobile widths, migrate main-document drafts into desktop tabs, and defer background chat rendering and presentation polling until activation.
- Improve conversation card hierarchy, composer typography and focus, attachment wrapping and counts, touch targets, scheduled-send placement, and themed group bubbles.

### Fixed

- Recover internal group, notification, and supervisor event consumers after queue overflow, filter irrelevant control traffic, and cache group membership by storage revision.
- Keep completions unread while History or Git is visible, retain chat anchors across subviews and sidebar resizing, and disconnect retired tabs before asynchronous attachment cleanup.
- Preserve continuous loaded history on reconnect; when a long disconnect leaves a gap, adopt the new tail cursor and reject stale page responses.
- Guard late group, History, and Git responses against navigation, and refresh the current Git view without losing staged-file sources or file modes.
- Acknowledge Claude question replies, preserve rejected answers, support HTTP contexts without UUID generation, and recover from socket-send failures.
- Refresh uploads after a draft transfers from mobile to a desktop tab, and retain the view until the complete upload batch settles.
- Restore Codex commentary and command audit items omitted from turn summaries using bounded, read-only native records; preserve API ordering and avoid duplicates when parallel tools complete out of order.

## [2.16.0] - 2026-11-24

### Added

- Open desktop conversations and groups in persistent workspace tabs. Reconnecting to an open conversation activates its existing tab; switching preserves the loaded history, reading position, drafts, attachments, and expanded content.
- Distinguish single and group conversations with matching SVG icons, provide running, attention, and unread indicators, and support keyboard navigation and horizontal tab scrolling in light and dark themes.

### Changed

- Make the desktop sidebar collapse independently of the conversation view. Mobile keeps its focused lobby/chat navigation.
- Remove Glad's image and file count limits from conversation composers, group messages, and Codex question replies. Per-file size limits and provider capabilities still apply.

### Fixed

- Keep accepted provider tasks running when their tabs close. Retain in-flight upload and send transports until they settle, then release the closed view and its unused attachments.
- Preserve unread completion in background tabs and open a group's pending approval in the member's existing session tab.
- Reveal the complete selected tab, including its close button, during keyboard navigation through an overflowing tab bar.
- Keep reopened tabs in their visible keyboard-navigation order and avoid duplicating the installed iOS app's top inset inside embedded desktop conversations.
- Snapshot live session messages before projecting group history so provider stream completion cannot race with an unlocked group reader.

### Security

- Update the bundled markdown-it parser to 15.0.3 to fix quadratic parsing of malformed multiline link references ([GHSA-gfr2-rv44-r23c](https://github.com/markdown-it/markdown-it/security/advisories/GHSA-gfr2-rv44-r23c)).

## [2.15.2] - 2026-11-23

### Fixed

- Avoid compressed WebSocket compatibility failures on iOS, Safari, and embedded Apple WebViews. Their direct-session connections use uncompressed messages while HTTP gzip and bounded history paging remain available.
- Upgrade coder/websocket to 1.8.15 so ordinary `Conn.Write` calls send compressed and small messages in a single frame. Keep compression available for desktop and Android Chromium and other compatible clients.
- Add raw-frame negotiation regressions and real browser WebSocket coverage for first sends, native thread identity changes, long UTF-8 messages, and reconnect recovery. CI now has a focused Linux WebKit transport job alongside the existing Chromium screen profiles; physical iPhone confirmation remains separate.

## [2.15.1] - 2026-11-23

### Fixed

- Keep WebSocket control frames readable while provider commands run, preventing slow sends from causing false heartbeat disconnects across Codex, Claude, and Antigravity.
- Contain unexpected provider-command panics within the affected connection, keeping the daemon and other sessions available without logging private panic values.
- Replace the implicit 32 KiB incoming WebSocket limit with an explicit 8 MiB limit. Bound queued commands by count and total bytes, including the command in progress, and reject overload without blocking the reader.
- Enable Send only after the current connection restores its conversation snapshot, preserve drafts when delivery is unconfirmed, and reconnect without blocking on an alert or automatically resending a message.
- Settle rejected detail and status requests, support explicit detail retries, and keep transport diagnostics and invalid correlation IDs bounded without logging message or authentication content.

## [2.15.0] - 2026-11-22

### Added

- Show Antigravity native subagents in a collapsed, read-only overview with independently loaded, refreshable child histories.
- Estimate Antigravity token costs using dated Gemini Developer API reference prices, with explicit coverage and optional prices in `~/.glad/antigravity-pricing.json`. These estimates do not represent subscription charges or AI credit debits.

### Changed

- Open Codex, Claude, and Antigravity conversations at their recent turns; load earlier messages and oversized historical text on demand while preserving live updates and pending interactions.
- Negotiate compression for private API JSON and WebSocket transport, cache completed Markdown within byte limits, and defer distant Mermaid diagrams.
- Preview authenticated Antigravity native transcript tails without an extra ACP load. Native session recovery still determines when sending becomes available.

### Fixed

- Preserve message identities after native history trimming, and reject stale history pages, message revisions, and session initialization responses.
- Bind recovered Codex histories to their native thread atomically and refresh paging cursors when a late native session identity arrives.
- Preserve verified source transcripts when group forks omit native history, without reusing an unrelated current conversation.
- Keep long historical tool results and system messages readable when expanding paged text, and bound malformed native-log warnings and oversized child-history windows.
- Retain reading positions, rendered diagrams, and expanded child histories during incremental updates without double-counting child usage.

## [2.14.0] - 2026-11-22

### Added

- Support authenticated Antigravity CLI sessions through an independent ACP backend, including native models, thinking levels, permissions, history, attachments, and cancellation.
- Add instructions to running Codex and Antigravity turns with target validation and delivery deduplication.
- Show Antigravity message times, context occupancy, effective output speed, native token usage, and usage dashboards.
- Preview PDF, source code, plain text, Markdown, and images in a shared dialog with downloads, using bundled PDF.js, Highlight.js, ViewerJS, and the existing Markdown renderer.

### Changed

- Load preview and terminal components on demand; defer application scripts and compress static assets with bounded caching and ETag revalidation.
- Stream workspace resources with HEAD and byte-range support independently of the editor's file size limit. Forward safe conditional and range metadata through workbench connections.

### Fixed

- Preserve rendered diagrams, disclosures, text selections, and reading positions during Antigravity streaming and history previews.
- Keep thinking and resolved approval records folded, and improve model/status panels, composer layout, and reply metadata on narrow screens.
- Resolve local file URLs, encoded paths, source line references, and nested Markdown resources; explain missing files, directories, and resource limits in the preview.
- Bound remote response buffering, preserve safe MCP document metadata, and reject special files before opening them.
- Ignore initialization events from replaced Claude processes so Fork keeps the source conversation's current name.

## [2.13.1] - 2026-10-19

### Changed

- Use session-owned `codex` and `claude` defaults until a name is specified or generated, including unnamed Resume/Fork histories. Keep the default while Codex generates a title, and retain it if generation fails.

## [2.13.0] - 2026-10-16

### Added

- Query selected conversation turns through Supervisor and group MCP tools, with extracted summaries, session-name filtering, paginated original details and live output.
- Follow nested group references through stable command and reply locators, including links recovered from existing dispatch batches.

### Changed

- Automatically load earlier group messages near the top of the timeline. Load only each session's latest question and answer in full; older messages use three-line previews and fetch their bodies when expanded.
- Store conversation names only in the session layer. Group members read and rename the same session-owned name; Resume and Fork do not use group name snapshots or other fallbacks.
- Migrate group records to schema 3, removing member name copies and retaining reply-to-command references. Earlier Glad versions cannot open these records.

### Fixed

- Allow Stop to interrupt session recovery while serializing recovery with renames and rejecting new input until history is ready.
- Discard delayed lobby and session-list responses after newer socket updates so resuming a group cannot visually revive a closed group.
- Keep the existing-session picker open after adding a member so several sessions can be added consecutively.
- Register existing native Codex session names without deriving names from prompts, and preserve unnamed history on Resume and Fork.
- Restore Claude names during individual and group recovery, update browser titles on reconnect and rename, and preserve independent names after Fork.
- Keep repeated Claude prompts as separate turns while new output is still waiting to reach native history.

## [2.12.0] - 2026-10-16

### Added

- Provide Supervisor MCP tools for original transcript paths, a paginated Markdown index cached in memory, and continued reading of original records without the live-output text limit. Oversized indexes remain pageable without retaining every row.
- Let Supervisors answer pending Codex questions through `answer_question` with Read and Send permission, including async answers while a worker continues running and blocking RPC answers.
- Expose pending questions separately from recent output and advance enabled Supervisor checks when new questions arrive, coalescing notifications until the current check settles.

### Changed

- Load group conversations in pages of 48 messages, send bounded WebSocket deltas, and read oversized message bodies in parts while preserving references across pages.
- Bound group projection, preview and detail caches, release page content when leaving a group, and avoid rebuilding history for unrelated tool or status events.
- Close idle member sessions when their group closes if no other open group uses them. Preserve busy sessions, pending questions or approvals, active Supervisor reservations, and saved histories; returning to the lobby does not close sessions.
- Remove the desktop group toolbar's extra tiled-view entry while retaining the regular Back action and session workspace controls.

### Fixed

- Keep Claude usage and context queries visible in a dedicated status panel, handle connection and request errors, and allow retry after a query timeout without losing the native conversation.
- Reject references exceeding 128 KiB explicitly instead of silently replacing them with an unavailable-message placeholder.
- Discard stale group context and preview responses after navigation and retain message nodes, reading positions and reference jump highlights during incremental updates.

## [2.11.0] - 2026-10-09

### Added

- Run a Supervisor check from an inline card message box: leave it empty for the saved prompt or enter a one-time custom message, with Enter for new lines and Ctrl/⌘+Enter to submit.
- Keep custom checks separate from recurring configuration, error history, and failure counts; return the scope of `end_supervision` and force the next periodic check after a custom run.
- Warm local usage reports at startup, refresh every 30 minutes, and return the last successful in-memory report immediately while refreshing stale data in the background.
- Provide a persistent Only offline preference and optional price overrides in `~/.glad/ccusage.json`, with explicit unknown-price and partial-estimate indicators.

### Changed

- Move Supervisor beside Members in the group header with distinct monitoring and member icons; use a close button on the Members list and Back inside Controls.
- Allow only one expanded Supervisor card while preserving drafts, focus, caret, composition, and scroll position during live updates. Clear only the submitted draft after success.
- Upgrade ccusage to 20.0.26 and validate explicit override configuration against version-checked, reproducibly generated schema rules.
- Describe pricing as offline or online-preferred without claiming that a download succeeded, and retain precision for small nonzero cost estimates.

### Fixed

- Prevent deleted Supervisors from being written back to disk and restored after daemon restart or group Resume.
- Reject overlapping and already-queued Run once requests; clear queued custom messages on pause, deletion, and restart while preserving unsubmitted browser drafts.
- Preserve the previous usage report and its real generation time when refresh fails, keep refresh jobs independent of browser disconnects, and discard obsolete results after pricing-mode changes.
- Show malformed override configuration instead of allowing ccusage to silently ignore it in JSON mode.

## [2.10.1] - 2026-10-06

### Changed

- Replace the signal-bar speed badge with a compact 270-degree gauge in session navigation and tiled windows, using a fixed 100 tok/s scale and theme-aware gray-to-blue colors.
- Keep short-reply values readable with secondary text colors, distinguish missing, zero, and sub-one speeds, and abbreviate speeds of 1000 tok/s or more as `1k+`.
- Show the last completed turn's full estimated speed and unit in the statistics panel, hover text, and accessible button label.

### Fixed

- Keep speed controls within their own 44-pixel click areas beside History without increasing navigation or tiled-header height, with visible keyboard focus and legible digits on narrow screens.

## [2.10.0] - 2026-10-06

### Added

- Show the last completed turn’s observed generation speed beside History and in session tiles, with per-turn and hourly arithmetic averages for the current session or matching model/service/effort/Fast profile.
- Persist root-turn token and timing observations across reconnects and Resume; distinguish missing data, short samples, and interrupted turns, and mark estimates explicitly.

### Changed

- Rename the metric to Effective output speed and explain first-output waiting. Dim short latest replies while keeping their value, and add an optional short-sample filter for turn/hourly averages with exclusion counts.
- Add a hover and keyboard-focus selection entry point for mouse devices without shifting message content.
- Present Supervisor settings as grouped mobile-sized rows, with session and independent permission pickers in the same panel, visible skip controls, and a full-width save action.

### Fixed

- Align effective output speed timing across providers by tracking root collaboration tool invocations and retaining overlapping model activity.
- Keep the maximum Claude output count for duplicate reply IDs; use result totals only for diagnostics and annotate automatic compaction.
- Deliver PDF and MCP/workbench resources with their correct content types and explicit resource access settings.
- Preserve recovered Codex conversations when a transient resume response contains no turns.
- Accept `message` as an explicit alias for Supervisor send commands, distinguish missing content from the UTF-8 byte limit, and audit rejected command parameters.
- Keep MCP tool schemas portable and reject unknown fields, invalid types, and out-of-range read arguments instead of silently ignoring them.
- Preapprove only Glad’s five local Codex MCP tools so authorized automatic checks can run under a non-interactive approval policy.
- Prevent native text selection during touch/pen message holds and consume the release click once, while keeping mouse dragging available for text selection.
- Require Read permission when enabling Supervisor Stop operations, with an explanation in the permission editor and validation on create/update.

## [2.9.0] - 2026-10-04

### Added

- Add group Supervisors that periodically wake a selected Codex or Claude session to inspect and direct monitored sessions through Glad MCP tools, with separate read, stop, and send permissions.
- Provide Supervisor task creation, editing, monitoring switches, single checks, Stop run, and paginated check history with tool calls loaded on demand.
- Add live and incremental session output/history APIs plus individual Stop and Send controls inside Members.
- Persist Supervisor configuration independently from bounded, append-only JSONL audit logs; recover incomplete log tails and report unreadable task files without blocking startup.

### Changed

- Allow group messages to target idle members while other sessions run, and retain text-only group notes during active work.
- Replace message reference plus buttons with long-press selection, a left selection gutter, and top Cancel/Preview actions while preserving reading positions.
- Hide internal Supervisor checks from group timelines and silence ordinary automated completions while retaining actionable failures and permission requests.

### Fixed

- Reject additional input to busy Claude sessions and settle interrupted turns when a Claude process exits unexpectedly.
- Preserve Supervisor invocation identity across Codex capacity retries and reject tool calls from ordinary or expired turns.
- Keep Pause, Stop run, and Run once independent; preserve monitoring switches and existing countdowns when editing prompts.

## [2.8.3] - 2026-10-03

### Added

- Offer a Fast switch for Codex models that advertise the tier. Keep Fast off for new Glad sessions and apply each session's choice to its next turn.
- Move sessions belonging to live groups into a collapsed section at the bottom of the Sessions list, with expandable groups, shared session entries, and running, attention, and unread indicators.

### Changed

- Order group composer actions as mentions, attachments, scheduled send, Stop, Resume, and Fork.

### Fixed

- Apply Codex settings through supported thread and turn options instead of the obsolete settings-update RPC, and prevent old or child-thread settings from overwriting pending choices.
- Preserve session-group expansion during live updates and keep dragging scoped to each list; return sessions to the main list when they leave their last live group.

## [2.8.2] - 2026-10-02

### Fixed

- Keep group chat reading positions stable when selecting multiple message references; update reference buttons and chips without rebuilding the conversation.
- Preserve existing group message nodes, expanded replies, and scroll anchors during streamed updates, and skip redraws for transport revision changes alone.
- Maintain group scroll positions while folding long replies, rendering diagrams, and resizing the keyboard viewport; keep bottom following available without repeated smooth-scroll jumps.

## [2.8.1] - 2026-10-02

### Added

- Automatically continue the original Codex conversation by sending `继续` after a final model capacity error. Wait 30 seconds after each failure and allow up to five retries. Stop, session close, or a new user request cancels a pending retry.

### Fixed

- Delay failure notifications and unread completion indicators while capacity recovery is pending; notify once after success or final failure.
- Keep late turn-start responses from reviving completed or stopped turns, and handle uncertain retry startup timeouts without duplicate execution or notifications.
- Record release attachment filenames in `SHA256SUMS` so downloaded binaries can be verified together in the same directory.

## [2.8.0] - 2026-10-01

### Added

- Add persistent AgentWorkbench connections, certificate-bound pairing without CA uploads, scoped Glad identities, and saved trust with revocation controls.
- Manage separate workbench session directories automatically, retaining them across disconnects and cleaning them when sessions are deleted.

### Changed

- Organize settings into desktop navigation and mobile configuration cards, and keep connection feedback beside the relevant workbench.
- Read Claude context statistics on demand through Status, keeping ordinary reply completion available immediately.

## [2.7.0] - 2026-09-30

### Added

- Add group message acknowledgements and persistent retry deduplication, live WebSocket updates, revisioned completion indicators, and metadata-only history sorting and pagination.
- Add group Stop and recovery cancellation, plus editable scheduled messages with countdowns, selected members, references, and failed-send retry controls.
- Show groups in the desktop tiled workspace with live previews and focused editors while keeping group tiles out of drag reordering.

### Fixed

- Remove an obsolete token-budget configuration override from automatic Codex title generation to prevent configuration warnings with Codex 0.159.
- Align group lifecycle with sessions: keep new groups empty, list only active groups in the lobby, and select saved history explicitly through Resume/Fork while keeping the current group identity.
- Preserve saved group history on closing, keep history previews read only, and fork member conversations independently without changing the original group.
- Keep empty groups when returning or reloading, and guard group switches against in-flight sends and stale history responses.

## [2.6.1] - 2026-09-29

### Added

- Project each member session's complete Codex or Claude history into a group, including turns created before membership, without copying provider-owned message text into room storage.
- Open any sourced group message in a neighboring-turn context viewer and load reasoning, tool, and subagent details only when requested.
- Read Codex rollout history without resuming its writer, allowing groups to display linked conversations that are active in another process.

### Changed

- Attach stable room provenance to new group transports and provider client IDs for attribution and duplicate suppression while keeping sessions independent and reusable across groups.
- Treat untouched empty groups as disposable drafts; adding a member, renaming, or sending a message makes the group durable.

### Fixed

- Recover the visible user text from historical Glad group transport envelopes so existing Codex and Claude sessions no longer appear empty when added to a new group.
- Preserve copied Codex history when a fork response omits its initial turns, and retain original turn timestamps when hydrating history.
- Prevent duplicate group creation and safely delete only empty drafts when leaving or closing the page.

## [2.6.0] - 2026-09-29

### Added

- Create durable group chats that coordinate independent Codex and Claude sessions through explicit mentions and selectively quoted context.
- Add existing or new sessions to a group, rename members in place, inspect each member in a full mini-session, and surface pending approvals from the shared timeline.
- Resume or fork every recoverable member conversation together, with previews and per-member failure reporting before changing provider history.
- Persist groups in independent, versioned room documents without copying assistant responses, tool output, reasoning, or attachments.
- Send group-specific ServerChan completion notifications with the provider, member name, and completed/total progress for the current round.

### Changed

- Add responsive group layouts for phones, tablets, and desktops, including compact lobby actions, message selection, forwarded-message previews, and three-line reply folding.
- Keep group notification preferences independent from each member session and assign provider-scoped persistent avatar colors within every group.

### Fixed

- Prevent resumed provider history from re-importing Glad's private group transport prompt as user-authored messages.
- Migrate room documents to schema version 2 and remove transport artifacts created by older group-chat builds while preserving real user messages and native session locators.
- Keep mini-session Terminal, History, and Git navigation contained inside the group overlay and restore the group correctly when it closes.

## [2.5.5] - 2026-09-25

### Added

- Attach up to five images to Codex async question replies, including replies sent after a turn completes.
- Answer Codex questions from a bottom panel on phones, with scrollable questions and persistent attachment and submit controls.

### Fixed

- Close superseded async questions only after a new turn starts successfully, preserving questions received during startup.
- Restore question controls after reconnecting, preserve drafts and focus during updates, show upload failures, and prevent deleting images while an answer is being submitted.
- Keep composers and answer panels inside the keyboard's visible viewport in ordinary browsers and installed iOS apps, without interrupting jumps to pending approvals.

## [2.5.4] - 2026-09-24

### Added

- Start Codex turns from hidden developer instructions without adding a visible user message, including when a conversation is attached to Agent Workbench.
- Keep structured chat WebSockets connected through idle proxies and reconnect after an unexpected close.

### Fixed

- Hide the lobby collapse control in the single-session embedded view.
- Show a waiting message while an automatic Codex reply is starting.

## [2.5.3] - 2026-09-24

### Added

- Let callers create named Codex sessions with hidden developer instructions and an automatic opening turn. Reapply the instructions when resuming a thread.
- Provide a focused, interactive session view for embedding in BotLink Agent Workbench.
- Add HTTP metadata and input endpoints, and `glad sessions` commands for backend discovery and session management.

## [2.5.2] - 2026-09-22

### Added

- Expose Claude's native Auto permission mode in the session controls so its safety classifier can reduce routine approval prompts without using Bypass.

### Fixed

- Show the concrete model behind Claude's Default selection from the live model catalog, and keep that session catalog from being overwritten when the picker opens.

## [2.5.1] - 2026-09-22

### Changed

- Upgrade the bundled `ccusage` native packages to 20.0.24, including GPT-6 Astra pricing, and keep every platform package synchronized with the pinned root version during npm staging.
- Show provider-supplied estimated costs for both Codex and Claude usage, with generic pricing labels and an explicit estimate disclaimer.

### Fixed

- Restore Claude conversations as structured turns, tools, and results without exposing internal command, metadata, or large tool-result records as user messages.
- Resume and fork Claude conversations through an acknowledged history-loading path that clears stale approvals and conversation-scoped state.
- Return Claude from `waiting_approval` after the final approval resolves, keep approvals beside their tools, and bound expanded tool output on small screens.
- Merge Claude five-hour and weekly subscription windows across partial `/usage` responses while updating one durable status card instead of appending stale cards.

## [2.5.0] - 2026-09-21

### Added

- Show Claude `AskUserQuestion` requests as dedicated answer cards, separate from tool approvals, and return structured answers without interrupting the active turn.
- Track Claude Todo and Task activity in durable progress cards, group forwarded subagent messages with their parent task, and keep partial assistant output in one live message.
- Add Claude prompt history, skill selection, command browsing, context compaction, and a combined usage/context status card with subscription rate limits.
- Browse Claude history by creation or update time with pagination and bounded conversation previews before resuming or forking.
- Add an opt-in live Claude Haiku smoke test alongside focused backend and browser coverage for the structured workflow.

### Changed

- Align Claude and Codex controls into one continuous action rail and share task-plan and context presentation between providers.
- Pass Claude's own permission suggestions through unchanged when the user selects “Allow & remember”, and expose the `dontAsk` permission mode.

### Fixed

- Resume large Codex conversations from one-turn summary pages so persisted tool output cannot overflow the app-server response pipe.

## [2.4.3] - 2026-09-20

### Fixed

- Keep Codex approval details collapsed by default while preserving the user's expanded state across live conversation updates.
- Place standalone approvals beside their owning thread and turn, including MCP and plugin-install requests, instead of appending them to the end of the conversation.

## [2.4.2] - 2026-09-18

### Fixed

- Restore and fork long Codex conversations without treating a slow history RPC as a dead app-server connection.
- Load full Codex history one turn at a time and enlarge the Linux app-server output pipe, preventing large persisted tool results from stalling recovery.
- Restart a stopped Codex app-server when reopening the history list or a conversation preview.

## [2.4.1] - 2026-09-18

### Fixed

- Truncate long session titles without widening or visually scaling the conversation pane.
- Preserve long-conversation scroll position when the iPad keyboard opens or closes, keeping tiled focus dialogs, composers, and return controls inside the visible viewport.

## [2.4.0] - 2026-09-17

### Added

- Render Mermaid diagrams and KaTeX formulas in Codex and Claude conversations, restored messages, and tiled previews. Bundle rendering libraries, fonts, and licenses locally for offline use.
- Keep completed diagrams stable during streamed updates, redraw them for light/dark themes, and offer expandable source with readable fallbacks for invalid syntax.
- Open Markdown file and image links from the correct session's working directory, with bounded file reads and plain-text handling for non-image files.

### Changed

- Replace the handwritten Markdown parser with markdown-it and task/math plugins, adding task checkboxes, nested lists, strikethrough, table alignment, reference links, automatic URL/email links, complete heading levels, and standard escaping.

### Fixed

- Cover the full viewport with an opaque top edge in installed iOS apps, including iPad split layouts.
- Keep the application shell and composer aligned with the visible viewport when the keyboard opens, closes, or pans the page, including refocusing after a long message is sent.

## [2.3.0] - 2026-09-16

### Added

- Show Codex task progress in collapsible floating cards with responsive layouts, light/dark themes, and separate cards for tiled conversations.
- Place each finished task list between its user message and first reply, preserving unfinished steps when a turn is interrupted or fails.
- Restore historical task lists when resuming or forking Codex conversations by reading their local rollout logs. Supported JSON and literal code-mode parameters are parsed without executing saved code; missing or dynamically computed plans that cannot be recovered are skipped.

### Changed

- Enable the Codex planning tool for Glad's new, resumed, and forked conversation threads.

## [2.2.6] - 2026-09-16

### Changed

- Replaced the Glad app icon with a full-bleed paper-plane and lightbulb mark across the PWA manifest, Apple touch icon, favicon, in-app empty state, and project documentation.

### Fixed

- Avoided the native iOS 27 standalone-PWA top-edge blur by exposing every full-screen navigation row as an opaque top-anchored app bar without shifting its controls.
- Show completion dots only for work that finished outside a visible session, including revision-safe acknowledgements for normal, background, reconnected, and tiled conversations.

## [2.2.5] - 2026-09-15

### Fixed

- Jump to the newest active Codex subagent by its thread ID instead of opening the last historical subagent group in the DOM.
- Prevent mobile WebKit text autosizing during live conversation updates so message fonts remain stable and later content stays reachable.

## [2.2.4] - 2026-09-13

### Fixed

- Send a ServerChan reminder when Codex asks an asynchronous question, with one notification per new question card and the existing per-chat notification settings.
- Let Codex finish connection retries and fall back to HTTP by removing Glad's automatic interruption at reconnect attempt 4/5.

## [2.2.3] - 2026-09-10

### Fixed

- Show Codex questions as answer cards with selectable options and free text. Keep blocking questions pending until the user submits all answers, and send asynchronous answers into the active turn without requiring an interrupt.
- Preserve pending questions across browser reconnects and answer drafts across streamed updates or rejected submissions. Deduplicate retries and close stale questions after cancellation or transport loss.

## [2.2.2] - 2026-09-07

### Fixed

- Recover Codex sessions when the output stream closes or the app server stops responding, fail pending requests promptly, and prevent late process events or responses from reviving stale running states.
- Keep Codex stderr draining across long log lines and bound writes to an unresponsive app server.
- Preserve MCP transport settings when creating automatic-title threads, including command-line configuration, while removing optional null values before TOML conversion and keeping title-thread MCP servers disabled.
- Send ServerChan completion notifications only for the current root Codex turn, excluding subagent and stale-turn completion events.
- Use bounded FIFO notification deduplication and distinct approval/disconnection identifiers, and allow a dropped queue entry to be retried.

## [2.2.1] - 2026-09-06

### Changed

- Persisted Codex model, effort, approval, and sandbox selections as Glad defaults for new sessions, with an explicit action for atomically updating Codex global defaults.

### Fixed

- Isolated root Codex turn state from subagent lifecycle and error events so a completed or idle child thread no longer makes an active conversation appear stopped.
- Restored the live active-subagent count and jump control, including immediate updates when child turns start or finish and cleanup after root completion or process shutdown.

## [2.2.0] - 2026-09-06

### Changed

- Added shared browser-local session ordering: hold a lobby card for three seconds to reorder with edge auto-scrolling, or drag a tile header to reorder the current page. Ordering survives reloads without changing session execution or reconnecting same-page previews.
- Simplified scheduled-send tags into compact, theme-aware countdown pills shared by normal and tiled conversations.
- Added Codex CLI-style automatic thread titles using isolated ephemeral structured turns, bounded prompts, and persistent history names. New conversations use the first prompt; unnamed resumed/forked history uses recent substantive messages. Explicit window names and manual renames take priority, and title events never change the main conversation state.
- Added shared Codex Resume/Fork history browsing with creation/update sorting, cursor pagination, and on-demand bounded recent-conversation previews. The picker shows current-directory history with only a sort selector and no redundant path row; previewing does not switch sessions, and Resume/Fork are explicit actions.

### Fixed

- Kept the send button aligned with its toolbar when the timer editor opens or the composer scrolls, and made delay selectors and options readable in light mode.
- Made the sidebar handle follow divider dragging immediately instead of trailing behind a position animation.
- Restored live Codex approval attention in normal and focused conversations, including older-server permission events. Tiled monitors now show a clickable approval count that opens and locates the pending request; resolved approvals clear their indicators.
- Matched the CLI's user-item completion trigger for automatic titles, added bounded retries after metadata failures and title diagnostics, and kept cancellation and late temporary-thread cleanup isolated from the main session.
- Serialized Codex fork with resume, sends, aborts, and other forks, including cancellation recovery, and made concurrent session-list refreshes use the newest response during drag reordering.

## [2.1.1] - 2026-09-05

### Changed

- Decoupled session events from WebSocket connections with bounded per-consumer queues, asynchronous notification delivery, and atomic snapshot subscriptions.
- Reduced the common provider interface to lifecycle and send operations; optional provider features now use capability interfaces.
- Made scheduler workers and timed inputs follow application and session cancellation, and wait for scheduler shutdown.
- Serialized browser E2E workers because all projects share one stateful Glad daemon.

### Fixed

- Rejected duplicate or concurrent session IDs and kept initializing sessions private until their provider is ready.
- Added time and output limits to Git commands, bounded workspace file reads, and coalesced concurrent usage report loads.
- Made configuration updates copy-on-write, surfaced persistence failures, and rejected corrupt configuration instead of silently replacing it.
- Made Codex delta accumulation linear, cached streamed message lookups, and capped retained command output at 8 MiB so large tool output cannot starve later lifecycle events.
- Restored stuck Codex abort recovery with a server-side grace period, forced app-server process-tree cleanup, restart-on-next-send, and cancellable resume operations.
- Loaded resumed Codex history through cursor pagination, constructed it without incremental broadcasts, and published one atomic `history-reset` while preserving the previous history on failure.

## [2.1.0] - 2026-09-05

### Added

- Added a desktop tiled workspace with live Codex and Claude conversation previews, configurable rows and columns, pagination, session status, scheduled-input badges, and draggable focused session dialogs.
- Added automatic generation and private local storage of the SkillHub token encryption key when `GLAD_SKILLHUB_KEY_FILE` is not configured.

### Fixed

- Kept tiled previews read-only for pointer, keyboard, and assistive-technology interaction, and isolated the background workspace while a focused session dialog is open.
- Restored the correct session and session-list polling after leaving a focused tiled view.
- Exited tiled mode automatically when the browser crosses into the compact layout instead of leaving the application without a visible view.

## [2.0.5] - 2026-09-04

### Fixed

- Restored automatic Codex interruption after reconnect attempt 4/5.
- Restored Codex account limits and updated the status card for duration-based labels and current multi-bucket responses.
- Queued Codex status requests made while a new session WebSocket is still connecting.

## [2.0.4] - 2026-08-31

### Fixed

- Added acknowledged, idempotent structured-message sends so disconnected sockets, missing attachments, and provider failures preserve the draft instead of silently losing it.
- Kept Codex file-attachment prompts as one user-visible message without leaking the internal provider prompt or temporary path into history.
- Rejected whitespace-only messages, serialized per-session WebSocket commands, and retained failed timed messages for review and retry.
- Disabled unavailable Codex and Claude entries in the session menu while keeping installation guidance visible.
- Moved browser E2E into a manually triggered workflow so Playwright failures no longer block pull requests or releases; core tests, race checks, builds, and npm package validation remain required.

## [2.0.3] - 2026-08-31

### Changed

- Removed the legacy Node.js server, provider adapters, session runtime, routes, tests, and backend-only dependencies; the Go daemon now owns all server-side behavior.
- Updated development, contribution, CI, and architecture documentation for the Go-only backend.

### Fixed

- Normalized Claude model configuration and Codex reasoning-effort payloads so the compact model pickers show concrete provider options without `[object Object]` entries.
- Prevented intentional Claude process restarts for effort, resume, and fork changes from surfacing a false `Claude session error: signal: killed` message while preserving real exit errors.

## [2.0.2] - 2026-08-30

### Changed

- Switched npm releases from the bootstrap `NPM_TOKEN` to tokenless GitHub Actions trusted publishing with OIDC.

## [2.0.1] - 2026-08-30

### Fixed

- Renamed the Windows binary package to `glad-web-windows-x64` after npm rejected the original package name during the first native release.
- Made npm publishing resumable by skipping package versions that already exist before publishing the main package last.

## [2.0.0] - 2026-08-30

### Added

- Native Go daemon with embedded browser assets.
- Structured Codex App Server adapter over stdio JSON-RPC.
- Structured Claude adapter with streaming input, approvals, resume, fork, usage, and context commands.
- OS/CPU-specific npm binary packages and a small cross-platform launcher.
- Native process-tree cleanup for Unix and Windows.
- Go contract tests, race checks, cross-platform release builds, and npm package staging validation.

### Changed

- Runtime provider support is intentionally limited to Codex and Claude.
- npm is now a binary distribution layer; the published package no longer contains backend source.
- Existing browser HTTP/WebSocket behavior is retained while the backend moves from Node.js to Go.
- GitHub releases now build Linux x64/arm64, Windows x64, and macOS x64/arm64 native artifacts.

### Fixed

- Restored browser-to-daemon WebSocket connectivity after the Go migration and retained compatibility with cached clients that still connect on the legacy root path.

### Security

- Provider processes run in dedicated process groups and are terminated with their complete process tree.
- ServerChan transport errors are sanitized so SendKeys cannot appear in API error messages.
- SkillHub encryption remains compatible with existing AES-256-GCM configuration envelopes.

## [1.3.0] - 2025-01-12

### Changed
- **BREAKING:** Switched to @lydell/node-pty with prebuilt binaries for all platforms
- Removed build tools requirement - installation now works out-of-the-box on all platforms
- Simplified installation process - no Visual Studio, Xcode, or build-essential needed

### Fixed
- Windows: Always add npm bin to PATH environment
- Windows: Fix PATH issue by adding npm global bin to PTY environment
- Windows: Add .cmd extension when missing for command execution
- Windows: Fix .cmd/.bat file execution by spawning directly without cmd.exe
- Windows: Fix command escaping by passing full command as single string
- Windows: Fix PTY path quoting for full paths
- Windows: Fix Claude Code execution with two critical bug fixes

### Improved
- Installation speed improved from minutes to 10-30 seconds
- Better Windows terminal support and stability
- Reverted ConPTY flickering fix that broke mobile layout

## [1.2.0] - 2024-12-XX

### Added
- Windows output deduplication using hash-based sliding window
- Separate data streams for PowerShell vs Mobile normalization
- Detailed catchup diagnostics for debugging

### Fixed
- Windows screen accumulation by normalizing escape sequences
- Windows duplicate output issue with SHA256-based deduplication
- PowerShell rendering issues on Windows

### Improved
- Windows terminal performance and reliability
- Mobile display rendering on Windows

## [1.1.x] - 2024-11-XX

### Added
- Windows deduplication with configurable threshold
- Detailed debug logging for Windows vs Mac comparison
- Improved Windows PTY spawn handling

### Fixed
- Windows .cmd/.bat file execution issue
- Windows version detection
- AI tool detection on Windows
- Windows duplicate output with hash-based deduplication

## [1.0.0] - 2024-11-XX

### Added
- **Stable release!**
- Catchup logs moved to debug mode
- Connection and resize messages hidden from console by default
- Start command made default for simplified CLI usage

### Changed
- Default command is now the main web entrypoint
- Debug messages only log when DEBUG mode is enabled

### Improved
- User experience with cleaner console output
- Documentation updates

## [0.9.x] - 2024-10-XX

### Added
- Intelligent terminal resize management
- Improved heartbeat monitoring and reconnection handling
- Animated spinner for WebSocket reconnection UI
- Support for GitHub Copilot and Cursor CLI tools

### Fixed
- AI tool CLI commands for GitHub Copilot and Cursor
- Terminal resize handling improvements

### Improved
- WebSocket reconnection reliability
- User feedback during reconnection

## [0.8.x] - 2024-10-XX

### Added
- Demo mode for Apple App Review testing
- Enhanced demo logo with colors and animation
- Split-screen layout in demo mode
- UTF-8 support in demo mode

### Fixed
- Cursor visibility in demo mode
- Input handling in demo mode
- Mobile connection system message filtering

### Changed
- Demo mode excluded from auto-detection and tools list
- Improved demo screen redraw on mobile device connection

### Improved
- Text wrapping for long messages in demo mode
- Footer animation and clearing to prevent artifacts

## [0.7.x] - 2024-09-XX

### Added
- ESM migration plan documentation (MIGRATION_TO_ESM.md)
- node-pty updated to 1.1.0-beta37 for MSVC 2022 compatibility

### Fixed
- Windows build tools detection using vswhere (like node-gyp)

### Improved
- Build tools detection accuracy on Windows

## Earlier Versions

See git history for detailed changes in earlier versions.

## Version Support

**We only support the latest version.**

| Version | Status | Support |
|---------|--------|---------|
| Latest (1.3.x) | ✅ Supported | Full support |
| Older versions | ❌ Unsupported | Update required |

To update:
```bash
npm install -g glad-web
```

## Upgrade Guide

### From 1.2.x to 1.3.0

No breaking changes for users. Simply update:

```bash
npm install -g glad-cli
```

**Note:** If you had build tools installed for previous versions, you can now uninstall them if not needed for other projects.

### From 1.x to 1.3.0

No configuration changes required. Just update the package.

### From 0.x to 1.x

Version 1.0 introduced stability improvements but no breaking API changes.

---

For detailed commit history, see the repository history.
