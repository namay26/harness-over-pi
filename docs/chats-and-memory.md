# Project chats and global preferences

This MVP adds multiple conversations within one project. A chat is distinct from the planner, builder and verifier's internal Pi sessions.

## User flow

- Use **New chat** in the sidebar to start another conversation about the same app.
- Switch chats without stopping the current run. Background work has a link back to its owning chat, including when approval is needed.
- Rename chats with the sidebar name field. Archive hides a conversation; Show archived makes it available for restoration. Pending work must finish or be cancelled before archiving. Archived chats are read-only until restored.
- Source, approved app requirements, connections, preview, checkpoints for builder milestones and deployments are shared project resources. A new chat does not create a separate app or branch.
- Use **Memory & preferences** to add, edit, scope and forget explicit user preferences. No benchmark evaluation is required for a direct user preference; generated adaptive guidance still requires the existing evaluation gate.

Explicit chat commands accepted as natural messages:

- `Remember for all projects: I prefer concise explanations` — global preference.
- `Remember for this project: use teal accents` — project preference.
- `Remember that I prefer compact layouts` — project preference by default.

Direct general preference statements in ordinary messages can also be captured, as described below. Repetition, approval and silence do not establish preferences. Exact duplicate preferences are reused. Editing replaces the saved entry. Current explicit instructions and approved requirements take priority; project preferences override conflicting global preferences, and newer preferences override older conflicting preferences. Semantic conflict resolution is not automated; edit/forget conflicting entries in the panel. Do not place credentials in memory. Common credential-shaped values are rejected, but this is not a general secret detector.

## Parallel conversations

The scheduler permits one project-changing run and up to two read-only conversations across different chats. Greetings, clear questions and planning discussions such as “Plan a library app” can respond while another chat is building or awaiting approval. Planning discussions return proposals in chat, not an approved specification; submitting an implementation request still enters the serialized plan/approval/build workflow. Mixed requests such as “Plan it and then build it” stay in that workflow. Uncertain requests remain conservative.

Each chat executes one request at a time, in order. A discussion cannot jump ahead of an earlier implementation request in the same chat. Additional discussions wait when both conversation slots are occupied. All lanes share the configured model request budget and provider rate limits.

Async-local execution context isolates role/tool identity, cancellation and metrics. Read-only capabilities cannot grant mutation tools, and host guards reject project-state writes, migrations and deployment mutations. Readers never run project-container cleanup when cancelled. The UI's Cancel run control targets the selected chat, leaving other chats running. Terminal `/cancel` prefers the active writer when no chat is specified. Pending approvals remain attached to the writer's originating chat; parallel discussions cannot open workflow approvals.

The sidebar and thinking indicator reflect active work per chat. Shutdown interrupts and persists active work across all lanes; Continue resumes the original request in the appropriate lane. This does not enable parallel application builders, branches or concurrent database/deployment changes.

## Persistence and isolation

Each project's existing `.builder/harness.sqlite` contains:

- `chats:index`: chat metadata, titles and archive state.
- `chat:<id>:messages`: retained chat transcript. The UI displays the most recent 100 messages; the stored transcript is not trimmed by that display limit.
- `chat:<id>:planning`: planner request/clarification history.
- `chat:<id>:draft`: a chat's draft plan; the original chat retains the legacy draft key.
- `chat:<id>:checkpoint`: goal, explicit/approved decisions, latest request, verified deliverables, unresolved work and next action.
- `runs.chat_id`: durable ownership of queued work. Old records receive `main` during migration.
- Attempt records include the IDs and timestamps of preferences selected for context.

Approved specifications and workflow execution state remain project-wide. Unfinished work belongs to its owning chat. If another chat starts a new project-changing workflow, an old chat cannot resume the newer chat's workflow by pressing Continue: it must open the owning chat or submit a fresh request against the current requirements. Drafts and conversations remain stored, but parallel branches and independent simultaneous builds are out of scope.

Agent histories use `.builder/sessions/chats/<chatId>/<role>`. The original chat keeps existing `.builder/sessions/<role>` history for compatibility. Planner and builder resume within their chat; verifier sessions remain fresh. Chats do not inherit one another's raw transcripts. Project-approved requirements remain shared.

Explicit preferences use `.harness/memory/preferences.sqlite`, with private local directory/file permissions, outside generated applications and Docker mounts. Global entries are shared across this local harness installation, not across users or machines. Project entries are keyed by absolute project path. Moving a project currently requires recreating its project-scoped preference assignments.

Forgetting a preference removes it from future memory retrieval. It does not rewrite historic chat messages, role transcripts, or previous usage records. A fresh chat avoids carrying an old preference's original conversation context. This MVP has no hosted identity, cross-device sync, vector database, or preference inference from observed behavior.

## Context management

`contextExtension` runs at `before_agent_start` for every project queue prompt:

1. Identify the originating chat and current task.
2. Select up to six explicit preferences using scope, lexical relevance and recency.
3. Reload the saved structured checkpoint.
4. Include up to eight recent messages, bounded excerpts of each, and up to three matching earlier messages from this chat.
5. Append advisory context and persist the preference identities selected for this run attempt.

The planner separately bounds explicit request-history input to approximately 24,000 characters plus an initial-goal excerpt. This is a character budget, not an exact model-token count. Full source messages remain in durable storage for retrieval. System instructions, tool permissions and approved requirements are supplied separately and are not replaced by summaries.

Pi's existing automatic compaction remains enabled. The harness saves a structured checkpoint at `session_before_compact` and after every run attempt. It does not replace Pi's model-generated compaction summary or promise lossless summarization. Instead, subsequent prompts reload durable project state, relevant preferences and chat evidence. Checkpoints preserve uncertainty and cannot authorize SQL, deployment or verification changes. They use deterministic extraction of approved requirements and explicit user instructions, not a model-generated memory-writing step.

The Memory panel shows preferences selected for the latest run and the saved checkpoint. Selection records are context preparation evidence; they do not prove that a model followed a preference. Global sharing of learned strategies is still deferred until those strategies pass evaluation across projects; existing evaluated guidance remains project-local.

## Validation

Regression coverage includes legacy migration, scoped messages/drafts, cross-chat approval rejection, serialization and background replies, stale Continue rejection, archive/restore, preference scope and restart persistence, explicit remember requests, context selection/compaction hooks and HTTP origin protections. Parallel-lane tests also cover writer approval remaining intact, actor isolation across awaits, bounded concurrency, per-chat order, reader-only cancellation, interruption/resume and host mutation rejection. Browser checks use an isolated executor to exercise the UI and real persistence, including server restart. They make no model calls or cloud mutations. Existing checkpoint and deployment verification tests remain part of the full suite.


## General statements without remember commands

The planner can include up to three `preferences` candidates in either `reply_only` or `submit_spec`. There is no separate extraction agent or additional model call. Preference-only messages use the reply path and do not require an app spec. The host accepts only complete, exact statements in the latest user input, checks that production chat provenance refers to a user message in the active chat, and stores them globally. Preferences are separate from approved project requirements and evaluated technical guidance.

Examples:

| User input | Capture |
|---|---|
| I generally prefer minimal interfaces. | Global preference |
| I prefer concise explanations. | Global preference |
| Always use Postgres unless I ask otherwise. | Global conditional default, preserving the exception |
| Use Postgres for this app. | Project requirement only |
| I prefer this layout. | No general preference |
| Maybe dark mode would look good. | No preference |
| A quoted example of a preference | No preference |

Extraction is model-assisted with conservative lexical checks, not a guarantee of perfect language understanding. The accepted forms include direct personal preferences, “my default is”, “by default, use”, and “always use”. Scoped, uncertain, quoted and code examples are rejected. Cropping a condition off a source statement is rejected. Unrecognized or ambiguous wording can be left unsaved; users can save or edit it in the panel. An explicit request not to save preferences in a message suppresses capture from that message. This does not establish a permanent account-wide opt-out setting.

Each captured record retains its exact source statement, category, stable topic, source chat/message IDs, and creation/update timestamps. The Memory panel displays statement provenance and topics. Saved records reuse the existing bounded prompt-time retrieval, and selected identities remain recorded in run context. The current user request and approved project requirements take precedence; saving a default never modifies an existing app or grants permissions.

Exact repeated statements are deduplicated. Different statements on the same topic leave existing memory unchanged unless the new statement contains an explicit replacement cue such as “now” or “instead”. A replacement requires exactly one matching automatically captured topic; manual entries are not overwritten by this path. Topic assignment is model-generated, so semantic conflict resolution is still limited. Inspect or edit ambiguous entries in the panel. Capture receipts are committed with updates, so replaying the same processed message after Forget does not recreate its record. A genuinely new explicit statement can save it again. Forget does not erase its historic chat text or prompt transcripts.

Use these commands without model calls:

```text
/preferences
/preferences forget <id>
/preferences clear
```

For another terminal, run `npm run preferences -- <project> [list|forget <id>|clear]`. Clear removes global preferences and that project's private preferences; other projects' private entries remain. The shared SQLite store serializes updates and can be managed while the project worker is running. `HARNESS_MEMORY_FILE=/absolute/path/preferences.sqlite` selects an isolated user profile or test store; set it before starting the harness so UI, capture, commands, and retrieval use the same path. The existing database schema migrates in place, preserving manual entries and their creation timestamps.

Tests exercise direct-statement extraction through actual planner tools with scripted model outputs, rejection boundaries, provenance, database migration, deduplication, replacement, forget/replay, cross-project sharing, and next-chat prompt construction. These are deterministic integration tests; no fresh provider-driven capture evaluation has been run.
