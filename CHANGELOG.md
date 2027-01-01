# Changelog

All notable changes to **OpenCode Sidebar Chat: Agent GUI** (`opencode2-vscode-gui`) are documented here, written for the people who use the extension.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/). Dates are UTC. A version whose work was internal only is listed as "No user-facing changes."

## [Unreleased]

## [1.29.0] - 2027-01-01

### Security

- **Companion sign-in is throttled.** Repeated failed password attempts from one address are blocked temporarily with a retry delay, and are logged without credentials. A correct password still works while guesses from the same address are blocked, so an attacker cannot lock out the owner.
- **Cross-origin access is stricter.** The companion no longer reflects an arbitrary web origin with credentials when a wildcard is configured, and ignores wildcards entirely when no password is set. The server settings accept exact origins only and reject wildcards and paths.
- **The companion password is write-only in the panel and stored securely.** It is kept in VS Code's secret storage instead of settings, is no longer sent to or stored in the chat interface, and the panel shows only whether a password is set, warns about short passwords, and offers a generated strong password or a clear action. An existing password in settings is migrated automatically.
- **Paired devices can be listed and revoked individually.** The Mobile and Companion panel now shows devices paired with the current token format, with a Revoke action, so a lost phone can be signed out without changing the master password or re-pairing every device.
- **Loopback access protects itself with a private local token.** When no user password is set, a loopback-only companion still requires a random local token that the extension reads automatically; LAN and tunnel access still require a real password and are refused when only the local token exists.
- **CLI downloads are verified against the release checksums.** The standalone CLI downloader fetches the release manifest, checks the archive's SHA-256 and size before extraction, and fails closed when the manifest is missing or does not match.
- **Workspace previews confirm paths outside the workspace.** File previews outside the workspace are skipped unless opened from the editor with a confirmation that shows the resolved path, and shell or terminal working directories outside the workspace require the same confirmation.
- **Workspace settings can no longer reconfigure the agent or the gateway.** The CLI path, server connection, companion listener and permission mode settings are machine-scoped and restricted in Restricted Mode. A configured CLI path is quoted safely for shell lookup and network paths are refused.
- **Voice links are scoped to one call.** Starting a voice session returns a separate per-session capability for transcript and delegation reports, and those browser reports require a same-origin request; native callers can still end a call with the link that started it.
- **Preview and terminal surfaces are harder to abuse.** Markdown drops inline style attributes, artifact previews no longer load remote images and lock down forms and base URLs, provider connect commands are validated before running in a terminal, and the side-question tab can call only its own actions.
- **Companion responses and temp files are hardened.** API responses carry baseline security headers, internal errors and paths are no longer echoed to remote clients, proxied request bodies and terminal channels are capped, request logs omit query strings, and the temporary attachment folder is private and refuses symlinked or foreign-owned directories.
- **CLI downloads are checked before extraction.** Downloads must use HTTPS, archives are inspected for unsafe entry paths before unpacking, and the npm repair command validates its version argument.
- **Updated bundled sanitizer and test tooling** to patched releases.

## [1.28.0] - 2026-12-31

### Added

- **Side threads open in their own editor tab.** Type `/side <question>` to fork a persistent side conversation from the current chat's context. The new thread opens as its own tab, leaving the main chat untouched and usable; a bar in the tab links back to the main session, and Side threads in the session menu lists every thread and opens each one in its tab.
- **Side questions open in their own editor tab too.** `/btw <question>` no longer blocks the chat with a dialog: the question and answer open in a dedicated editor tab, the composer is free immediately, and you can ask follow-up side questions there. The tab keeps each question with its answer, offers Copy and Retry, and stays out of the conversation transcript.
- **Create and edit automations from the panel.** Automations now has a form for a prompt, shell command or code run on an interval, cron schedule, fixed time or server event, and existing automations can change their trigger, action, timeout and expiry as well as their name.
- **More slash commands, and a searchable list of them.** The composer now recognises `/side`, `/automation`, `/models`, `/mcps`, `/plugins`, `/connect`, `/worktrees`, `/terminal`, `/stats`, `/settings`, `/pair`, `/status`, `/rename`, `/fork`, `/copy` and `/diff`, plus `/summarize` for compact, `/resume` and `/continue` for sessions, and `/schedule` for automations. `/help` opens a searchable command drawer instead of a long notice line.
- **The model manager shows what each model can do.** Rows now carry small tags for reasoning variants, tools, temperature, media input, availability status and release month.
- **Track a goal from the chat.** When the server has the goal plugin, a compact strip above the composer shows the objective, whether it is active, paused or reached, and how many continuations it has used, with pause, resume and clear buttons. `/goal <objective>` is still how a goal is started.
- **Read MCP resources and call MCP app tools from the MCP drawer.** Resources gain a Read action that opens a read-only preview (text, images, or HTML in a sandboxed frame with scripts disabled), and an app-call form lets you invoke a server's tool with JSON arguments and see the structured answer. When the server does not offer MCP apps, the drawer explains what is needed instead of failing silently.
- **Attach folders to a prompt.** The composer now has an attach-folder button next to the file picker; the chosen folder is sent as a directory attachment so the model can see a listing of its contents, and its chip reads DIR.
- **Review image changes side by side.** A working-changes review that contains only images opens a before/after image comparison instead of an empty text diff. A proposed image edit explains that it cannot be previewed before it is applied and opens the current image instead.
- **More voice models work.** Voice sessions now use the server's own voice-model list, so Gemini Live, OpenCode Console-hosted GPT-Live and custom realtime models offered by the server can start, and the browser call page speaks Gemini Live's protocol too. Engines the page cannot drive are explained instead of being offered and then failing.
- **See model timings in Usage.** The session view of Usage now shows average step time, first-token time and output speed per model, derived from the session's own message timestamps and labelled as an approximation rather than provider telemetry.
- **Reasoning and capability settings per model are editable.** Provider settings can now set a model's reasoning support (supported, unsupported or cleared), toggle, effort levels and token budget range, plus temperature and tool capability flags, and clear individual values again.

### Fixed

- **Published artifacts and background jobs update while their panels are open.** An artifact or job change now refreshes the list instead of waiting for the panel to be reopened.
- **Tool media references preview inline.** A tool result that points at a file the service stores no longer shows a broken image.
- **Editor prompts and notification actions reach the chat again.** Prompts staged from the editor context menu, session selections from notifications and drawer requests now arrive in the sidebar instead of waiting for a ready handshake that never completed.

## [1.27.1] - 2026-12-31

### Removed

- **The Environment secrets panel and the spoken-reply-in-a-live-call behaviour are gone.** OpenCode removed the daemon routes both depended on, so the menu entry, the panel and the silent attempt to read a reply into a live voice call were removed instead of failing quietly. Reading replies aloud, dictation and voice calls still work as before.

## [1.27.0] - 2026-12-31

### Fixed

- **Companion security and file safety.** The public tunnel now refuses to attach without a companion password, and deleting a filesystem root through `..` or equivalent paths is rejected on every platform. Oversized uploads answer a proper "too large" error instead of resetting the connection, aborted uploads no longer leak upstream requests, and stalled terminal streams end instead of buffering indefinitely.
- **Chat and composer reliability.** Sending a prompt that fails now restores your text and attachments, switching subagents no longer shows the previous one's output, retry notices stay with their session, diff previews include content lines that look like patch headers, and streaming long conversations no longer gets slower with transcript length. Unanswered questions stay unanswered for "not equal" conditions, required fields cannot be bypassed with Enter, and "Load more" search results no longer mix old queries.
- **Terminal, drawer and panel fixes.** Voice calls can be ended from the page and cancelled by closing the panel, editor-panel terminals show their output again, mixed binary/text terminal history replays correctly, finished shell rows stop polling, instructions drafts survive reloads, and failed provider settings no longer leave an empty editor or permanent loading state.
- **Models, worktrees, summaries and artifacts.** New sessions created from the Worktrees drawer go through the same validated model selection as the main button, model pickers no longer carry provider credentials, JS-only artifacts preview as "no HTML" instead of source, saved MCP edits preserve auth and header settings, environment variable saves ask before replacing the set, secret removal asks for confirmation, and sessions search matches folder paths case-insensitively.
- **Companion host, tray and updates.** The tray's Copy phone URL works after a late network address appears, the companion log rotates instead of growing without limit, npm-owned CLI repair works on standard POSIX and Windows layouts, an explicit config directory replaces the default update policy, and replacing the CLI no longer risks losing the working binary.

### Changed

- **Installing the CLI only uses installers you already have.** When npm, bun, pnpm, yarn, Vite+, Homebrew or curl with bash is present, the Install button uses it, and WinGet now works on Windows. If none of them is present, the button opens the OpenCode website instead of failing, and the extension never tries to install a prerequisite such as Node.js or bash.

## [1.26.0] - 2026-12-18

### Added

- **Automations can be renamed and given a timeout from the panel.** Open Automations and choose edit on an automation: change its name, and for code or shell automations set an optional timeout (leaving it blank removes the limit). Prompt automations reject a timeout, which the panel hides.
- **Provider settings can turn on automatic model discovery.** Providers now offer a model discovery choice (OpenAI, OpenRouter or LiteLLM) with an optional model-list path, so the service can discover a gateway's models for you.
- **Session assets can be browsed and opened.** When the service's session asset index is enabled, a new Session assets drawer lists the images, video, audio and documents of the active session with type filters, and opens an asset in VS Code.
- **Read replies aloud and dictate with OpenCode 2.6 speech models.** A new Speech drawer lists available speech and transcription models: read typed text or the last reply aloud, or open a microphone dictation page in your browser whose transcript is staged in the composer as an editable draft. Assistant messages also gain a Read aloud action.

### Fixed

- **A waiting approval or question stays with its chat.** Switching sessions no longer clears pending permission and question cards, and retry status now belongs to the session that produced it.
- **Sending keeps your mentions and does not jump the gun while you compose.** Mentions attached to a message were being dropped on the way out; agent and skill mentions now reach the model. Text composed with an input method editor is no longer sent partway through, and a pending attachment is no longer lost when you send or switch sessions.
- **Speech and other non-chat models no longer appear in the chat model picker.** Speech, transcription, video, realtime and embedding models are filtered out alongside image and decision models, while unknown future kinds stay visible.
- **Saving settings and editing files is safer.** Two provider settings saves made at the same time can no longer overwrite each other, MCP server commands with spaces or quotes are passed correctly, and a configured cleanup can no longer target a drive or filesystem root. Config files saved with a UTF-8 byte order marker now load correctly.
- **Remote terminal, companion and voice connections are sturdier.** Voice links can be opened once, a rejected connection reports its error once, and stalled companion requests, uploads and terminal streams now time out instead of hanging. The companion also refuses file requests that are not regular files or exceed its size limit.
- **Panels keep the right data in front of you.** Drawers now discard late replies, keep unsaved edits while open, stop duplicate terminal output, and handle a cleared number field without saving zero. Opening an OAuth link hands it to your browser, and clearing the selection clears what the copy command would copy.
- **Artifacts work again on current OpenCode versions.** Listing and previewing published artifacts had been calling an older route shape and answered "not available"; the current plural routes are used now.
- **Updates are checked once per rate limit and never run twice.** A failed automatic update check no longer repeats on every window start, and pressing update while one is already running no longer starts a second updater.
- **Small display fixes.** Long message boxes scroll within their height limit, reduced-motion settings reach the remaining animated controls, and text that merely looks like a system reminder is no longer hidden.
- **The composer footer is compact again and shows the reasoning level.** The agent and model chips are joined by a softer-toned reasoning chip that opens straight to the reasoning choices. A single Steer/Queue button stays visible and flips mode on click, and the stacked context and cache readings stay pinned to the right edge with a compact two-row layout on narrow panels.

### Changed

- **Third-party notices are current.** They name the installed OpenCode client version and the additional packages the extension ships with.

## [1.25.0] - 2026-12-10

- **Automations can run on demand, and background jobs can be cancelled.** The Automations panel gains a Run now button (the schedule itself does not move), and a background job that is still running in the shell panel can be cancelled there instead of only watched.

- **Skills can be browsed and read.** A new Skills panel lists what the service offers and reads a skill's main file, or another file the skill registers with the service. It opens from the header menu or the `/skills` command.

- **See where a session's context went.** In Usage, switch to a single session to see its current context window, the breakdown by kind, its recent steps and cache use, instead of lifetime totals only.

- **Environment secrets have a panel.** When environment secrets are enabled in your OpenCode config, you can list, add and remove them by name and scope. A value is never shown again after you save it.

- **Two service settings gain controls.** MCP servers can choose connection pooling in their editor, and Usage gains the compaction buffer and background summary settings.

- **Panel shortcuts are yours to change.** The keys that switch sessions and agents, focus the prompt box, start a new session and answer permission requests can be changed or turned off in settings, and the previous agent and session switcher actions can be given keys in VS Code's Keyboard Shortcuts editor.

- **Reasoning blocks now stay collapsed when you ask for collapsed.** While a turn was running, every reasoning block in the chat opened by itself, including blocks from replies you had already read through, and clicking one shut could be undone as the next words streamed in. A collapsed block now stays shut until you open it, and the same applies to a subagent's reasoning in the activity panel.

- **The automations panel works again, and the policy explainer shows every rule.** The **Scheduled prompts** panel is now **Automations**: a recent OpenCode release renamed schedules to automations and moved the interface they are read through, so the panel had been answering "not available" on every current service. It lists and manages them again, names the command that creates one (`/automation`, or `/schedule` on an older service), and shows a run in progress. In the permission explainer, three newer kinds of managed rule were being hidden; all eleven the service understands are shown now, alongside statements written the older way.

- **Persian, Arabic and Hebrew messages now line up the way they read.** Each message, and each paragraph inside a long reply, takes its direction from its own first letters, so right-to-left text starts at the right edge instead of hugging the left, while English stays exactly where it was. Code blocks, file paths, diffs, tables and shell output keep running left to right. A new Text direction setting can pin the chat to right-to-left or left-to-right if automatic detection guesses wrong, which it can when a message opens with a path or a command.
- **Three new shortcuts in the chat, all easy to remember.** `Ctrl+.` steps to the next agent, so Build to Plan is one keypress instead of opening the chip menu; `Ctrl+Shift+.` steps back, and any other primary agent you have is one more stop in the same loop. `Ctrl+/` puts the cursor in the message box from anywhere in the panel. They work while the panel has focus, and the same actions are in the Command Palette.
- **The agent shortcut works before a chat exists.** Switching in an empty panel now carries over to the chat you create next, instead of always starting in Build.
- **New session has a shortcut inside the panel.** `Ctrl+M` starts a chat without leaving the keyboard, and the older all-modes binding still works.
- **The approval keys answer the card you are looking at.** Enter, A and D stopped working the moment focus landed on a button, which is where it usually is, and with several requests waiting they always acted on the first one. The card they answer is now outlined and the keys follow it.
- **The panel no longer keeps running an older copy of itself after an update.** The interface is cached by its URL, and that URL did not change when the extension was rebuilt in place, so a freshly installed version could still show the previous build's screens and shortcuts.

## [1.24.9] - 2026-11-29

- **Right-click Copy now works in the chat.** Select text in a reply, choose Copy from the context menu, and the selection lands on the clipboard. Before, that item copied nothing at all, so pasting gave you whatever you had copied earlier. Ctrl+C and the copy buttons already worked.
- **OpenCode Go usage now shows up when you use an API key without signing in.** The extension was looking for the key in a credentials file that current OpenCode versions no longer write, so on a key-only machine the OpenCode Go section could be missing entirely. It now reads the key from the service's own credential store, and it also uses the usage figures the local service already reports instead of ignoring them.

## [1.24.8] - 2026-11-19

- **The model list scrolls up and down only.** A row that ran a few pixels wide gave the list a sideways scrollbar under it; a long model name now shortens instead, and a long provider tag shortens with it.

## [1.24.7] - 2026-11-19

- **The model picker is a small panel above the message box, not a full-screen layer.** It opens from the model chip with three tabs (Model, Reasoning, Permissions) and closes when you click away or press Escape. The agent moved back to its own short menu on the Build chip, since it only has two or three rows.
- **The amber dot on the model chip is gone.** Auto-allow is still stated in plain words on the Permissions tab; nothing on the row marks it any more.

## [1.24.6] - 2026-11-17

- **The session panel is no longer cut off at the top.** It opened underneath the sidebar header, which hid its title and clipped the four tabs to their bottom edges. It now covers the panel properly, header included.

## [1.24.5] - 2026-11-17

- **The model list in the session panel is one model per line again.** The rows had lost the layout they used inside the old dropdown, so on a real catalogue of sixty-odd models they wrapped into four narrow columns and the list was hard to scan. Each row now has the model on the left and its star on the right, grouped by provider, as before.

## [1.24.4] - 2026-11-17

- **Four dropdowns became two chips and one panel.** The agent and model now sit as chips beside the message box, and either one opens a **Session settings** panel holding agent, model, reasoning level and permissions. The model name is the only thing that shortens. When a session approves requests without asking, the model chip carries an amber dot, so that is never hidden behind a click.
- **The composer row cannot overlap itself any more.** The four dropdowns, the follow-up switch and three readings were competing for one line, and at medium widths the switch drew on top of the permission label. With the dropdowns gone the row has room, and below about 520 pixels it splits into two lines instead of squeezing.

## [1.24.3] - 2026-11-17

- **The composer stops overlapping itself once a follow-up switch appears.** On a medium-width panel the Steer/Queue switch could be drawn on top of the permission label, and on narrower ones the model name disappeared instead. The row now folds into two lines at 800 pixels wide rather than 540, because the cache reading added earlier made the single row wider than the old breakpoint assumed.

- **The listing stopped scoring the official extension against things it was never built to do.** The comparison table marked seven rows "No" for a tool whose job is opening a terminal, which read as a straw man. It now says what each is for, gives the official launcher the credit it has earned, and keeps the honest line: the CLI still does the work underneath.

- **The requirements section fits in a glance.** It was six dense paragraphs before anything actionable. It now opens with two bullets and the one warning that matters (install the 2.x CLI, not the 1.x package), and the detail about update checks, Windows without Node.js, Flatpak and service versions collapses into four expandable blocks.

- **The one-line description in the extension list now says what you get.** It used to be a claim ("a complete GUI") followed by eight nouns. It now leads with three things you can do with it, names the agent twice, and drops the words that claimed rather than described.

## [1.24.2] - 2026-11-17

- **The cache share moves under the context bar on a narrow panel.** At 540 pixels and below the message box uses two rows, and two percentages side by side there read as a single number. The cache reading now follows the context block instead, inside the same right-aligned stack. A full-width panel is unchanged.

## [1.24.1] - 2026-11-17

- **You can see how much of the conversation the provider is reusing from its cache.** The status row under the message box now shows a cache percentage beside the context meter. A high share means your prompts are being served from cache, which costs far less than fresh input; clicking the reading opens the usage panel with the exact reads and writes.

## [1.24.0] - 2026-11-17

- **A new name: OpenCode Sidebar Chat: Agent GUI.** The "2" is gone from the name and from every label, command title and panel it used, because it read like a version of the CLI rather than a product of its own. Nothing needs reinstalling or reconfiguring: the extension ID, the `opencode2` setting prefix and every command ID are unchanged, and "OpenCode 2" still appears where it means the CLI generation you need to install.
- **The README now opens with the problem instead of a feature list.** It says what a terminal cannot show you, compares itself honestly with the official launcher, admits two limits, and only then lists everything. Every requirement, command, setting and troubleshooting detail from the old page is still there.
- **Finding it should be easier.** The listing gained the words people actually type when they want a chat client for this agent, so it now matches searches for a sidebar chat and a GUI, not only for the agent's name.

- **A wide tab uses its width.** The conversation was pinned to a fixed 780-pixel column and centred, so a full-screen tab left roughly half the window empty while the message box below it still stretched edge to edge. The transcript and the input now share one measure, which defaults to 1100 pixels, and a new **Chat width** row in the Themes panel offers **Comfortable** (about 780 pixels), **Wide** (about 1100) and **Full**. A sidebar is narrower than all three, so nothing changes there.
- **Your place in the transcript survives a send.** If you had scrolled back to re-read something and then sent a prompt, the redraw could move the conversation under you and leave you in an unrelated turn, several turns from where you were. The panel now holds the line you were reading still when the transcript changes under it.
- **Every theme is readable now, not just the default one.** A few colours were fixed values rather than theme colours, so they stayed Tokyo Night blue, green and orange in all six palettes and were nearly invisible on the light theme. Warning text, tool status dashes and the code view in a run's output now follow the palette. The light theme's green, the Nord and Gruvbox reds and the accent purple used for small labels were all too faint to read comfortably and are adjusted.
- **The stop button is legible on its own red.** Its icon was white in every theme, which on the lighter reds was barely visible. Each palette now picks the icon colour that works against its own red.
- **The header has fewer buttons, and the session title has the room.** The **Review changes** and **VS Code settings** icons moved into the **⋯** menu, where the same two actions already lived, so a narrow sidebar no longer squeezes the title to a few characters. The phone/companion pill also stops advertising once you have opened it: it keeps its icon and its green running state, and goes quiet until you hover it.
- **Smaller readability and focus fixes.** The comfortable density setting now enlarges the tiny labels too, instead of leaving them at their compact size. Keyboard focus draws a 2px ring, and the ring around the message box is visible rather than a whisper. Your own long messages are capped at a readable line length in a wide panel instead of running the full width.

## [1.23.0] - 2026-11-14

- **Themes have their own panel, and the menu is now all actions.** Choosing a palette used to cost six rows inside the **⋯** menu. It is now **Themes…**, a panel that lists the six palettes with the active one marked, applies a choice on click, and also carries the reasoning display setting that used to be a slash command. The menu row that replaced them says where to look.
- **Session actions that only existed as slash commands are in the menu.** **Timeline…**, **Compact session**, **Retry last prompt**, **Undo last turn**, **Redo reverted turn**, **Export session…**, **Import session…** and **Open config file** now sit in the **⋯** menu, under session and configure. Each is greyed out when it cannot run, so **Redo reverted turn** lights up only when there is an undo to undo. The slash commands still work.

## [1.22.0] - 2026-11-13

- **An attached image shows its thumbnail straight away.** A picture you pasted or picked was drawn as an empty box until the extension had finished reading it from disk, which made attaching anything look broken. It previews immediately now, and the full-size view opens from the same bytes. If a preview genuinely cannot be loaded, the panel says what failed and offers **Try again**, instead of claiming the file type has no preview.
- **Sending a prompt no longer drops you back up the chat.** Every send re-draws the transcript, and the browser's own scroll correction during that redraw was being read as you scrolling away, so the view stayed above your new message with the Jump to latest pill showing. Sending returns you to the newest message again, whatever the length of the prompt.
- **The dropdowns sit together, and the reasoning level stopped looking like a different control.** On a wide panel the second pair floated in the middle of the row, leaving a hole between the model name and the level. All four now read as one group at the left, and the level uses the same colour as the rest instead of a dimmer one.
- **The context reading is anchored at the right, behind a hairline.** It used to float across whatever space the row had, which read as wasted space and made the reading look stranded when nothing was running. It now keeps the right edge in both states, separated from the dropdowns by a thin rule, and it no longer shifts sideways when a run starts. It used to be hidden outright on any panel narrower than about 700px, dropping the reading even when the row had room to spare. It now shrinks to fit, and on a narrow panel the percentage and its bar stack instead of competing for the same line.
- **The row above the message box is tidy again.** The follow-up switch (steer or queue) used to appear the moment a run started, shove the context meter onto a second line, and read as a bold button stranded mid-row. It now closes the row at the right, at the same height as the pickers. On a narrow panel the controls take two balanced lines: the model line ends with the context reading, the permissions line ends with the switch, so nothing sits alone in a corner. Dropdowns sit tight against their labels, and a long model name shortens with an ellipsis instead of pushing the row apart.
- **The panel looks like it is loading instead of empty.** Opening the extension on a project that has sessions no longer flashes "No sessions yet" before they arrive, and every panel that fetches something (instructions, policy, providers, saved permissions, usage, worktrees) now shows placeholder rows instead of a line of text that vanished.
- **Ctrl K switches sessions (Cmd K on a Mac).** It opens the session list with the search field ready to type in, and the empty state lists the shortcut beside the others.
- **A screen reader can follow the run.** Reconnecting, a run starting or finishing, and a permission request or question waiting for an answer are now spoken as well as drawn.
- **Controls answer a click, and panels slide in.** Buttons darken slightly when pressed and drawers animate open briefly, and that movement follows your system's reduced-motion setting rather than ignoring it.
- Dismiss buttons and the restart control use the app's own icon set instead of text symbols, and a few help labels that were dimmed twice now read at the contrast the other hints use.

## [1.21.0] - 2026-11-13

### Added

- **Review against a branch, or since a commit.** The review menu now has **Against a branch…** and **Since a commit…** next to **Working changes**. Both open the same native changes editor as the working-tree review: file tree, per-file diffs, syntax highlighting and navigation, with everything the current branch or a chosen commit changed. The ref picker is a VS Code quick pick (branches) or input box (any commit or tag), so nothing new has to be typed from memory.
- **A scheduled prompts panel.** **Scheduled prompts…** in the menu lists what the daemon will run on a timer, with the schedule, the next and last run, and the last outcome, and lets you pause, resume or remove each one. Creating a schedule still happens through `/schedule`, because a schedule's timing needs a form this panel deliberately does not fake.
- **Prompt-cache lifetime and warming in provider settings.** Each provider's settings now include a cache TTL (for example `5m`) and a warming switch, with "timed by cache ttl" as an option. Both are written into your config the same way the other provider settings are.
- **Command-based provider connections work now.** Providers whose connection method is a command (Claude Agent is the one that ships today) get their own connect button: it starts the daemon's connection attempt, runs the provider's login command in a terminal, and reports the outcome. Before this, those providers could not be connected from here at all.
- **The shell panel shows work the daemon moved to the background.** A command that was moved to the background is invisible to the shell routes, so after a reconnect it used to be impossible to ask what was still running. The panel now asks the daemon directly and lists those jobs with their state.
- **Artifacts preview.** **Artifacts…** in the menu lists what the daemon published for the workspace and previews a static one in an editor tab, with its styles inlined. Scripts do not run in a preview, and an artifact that is a running app rather than a page opens in your browser instead, so nothing silently looks broken.

### Fixed

- **The policy explainer no longer hides rules it does not recognise.** It dropped any statement using one of the five newer managed policy actions, so a rule that could refuse a tool call was missing from the very screen that explains refusals. All eight released actions are shown now, and statements authored under the older spelling still appear.
- **Image and decision models no longer appear in the model picker.** The daemon lists them beside chat models, and picking one left you with a conversation that could not work. A model type this client has not seen is still shown rather than hidden.

## [1.20.1] - 2026-11-11

### Fixed

- **Sending a prompt, or answering a question card, keeps the chat on the newest message.** The view could drift slightly off the newest message without you moving anything (the message list is refreshed on every send), and the reply that followed arrived below the fold while only the Jump to latest shortcut hinted at it. Sending and answering now return you to the newest message, and that drift no longer takes the chat out of follow mode at all. If you had deliberately scrolled further up to read older messages, you still keep your place.

## [1.20.0] - 2026-11-03

### Fixed

- **The companion server no longer starts several copies of itself.** Logging in while a window was already starting it, or opening VS Code with more than one window, could leave two or more background companions running: each added its own tray icon, and the one holding the port could no longer be stopped or replaced. Only one companion ever starts now, and a login launch that finds one already serving starts nothing.

### Changed

- **The Providers drawer opens on a list you can read in one look.** Each provider now shows its status at a glance, and accounts, models and settings live on that provider's own screen instead of sharing one long scroll with MCP servers, plugins and web search, which each have their own tab. Nothing moved out of reach: adding a provider is its own screen, and the model list is one tap from the provider it belongs to.

## [1.19.0] - 2026-11-02

### Added

- **Tool call cards can open collapsed, expanded, or only in the newest turn.** Shell cards and edit/diff cards each have their own setting, with "newest turn" as the default: the run you just made shows its commands and diffs open, while older turns stay folded so a long conversation stays readable. The two earlier "expand by default" switches for these cards never did anything, and they are gone.

### Fixed

- **Thinking blocks follow the visibility setting once a reply ends.** With "collapsed" chosen, a block that opened while it was streaming stayed open for the rest of the session; it now folds when the reply finishes. "Hide" now also hides a context compaction summary, which used to appear regardless of the setting.

## [1.18.4] - 2026-10-29

### Fixed

- **Scrolling up during a reply works again, and the Jump to latest pill appears.** The feed's scroll handling was attached to the "Start a conversation" placeholder and never moved to the transcript that replaces it. In any session that began empty, which is every new chat and every freshly opened one, a wheel notch was ignored, the pill never showed, and each streamed chunk pulled the view back to the bottom. The scroll area is now followed wherever it is, including after that swap.
- **An update that fails because the CLI cannot reach its own release channel now gets around it.** Some networks reset the CLI's connection to the update service even though the extension reaches it fine; when that happens an npm-installed CLI is updated through npm at the known version, and a standalone install is refreshed from opencode.ai, instead of leaving you on the old build with a network error.
- **A Windows update can complete while the background service is running.** Windows will not replace a binary the service is using, so the service is now stopped for the swap and started again, unless sessions are still running.
- **The chat says when it needs an answer, even if the question is out of view.** A pending question card could be pushed below the fold while a reply was still streaming, and the shortcut back to it only appeared if you happened to scroll, so an unanswered question could sit there unnoticed. The shortcut now updates as the conversation changes.
- **"Start Companion Server" now takes you to the panel that does it.** The command used to open raw settings and, when the server was off, promise an "app link" that was already built. It now opens the Companion panel, which holds the settings, the server URL and the QR code your phone scans to pair.

## [1.18.3] - 2026-10-28

### Added

- **A fresh Windows install can now get the OpenCode CLI without Node.js.** When no package manager is found, the extension downloads the standalone OpenCode build from opencode.ai and puts it in the same folder the official installer uses, using only `curl` and `tar`, which Windows already ships. It is also the answer when a package manager exists but its download is blocked.

### Fixed

- **The chat no longer pulls you back to the bottom while a reply is streaming.** When an earlier message got shorter (a finished command folding into one line, a tool pane switching to its final output), the chat could quietly decide you were following again, hide the "Jump to latest" pill, and drag you down on the next streamed chunk. Scrolling up now stays put until you scroll back down yourself or press the pill.
- **An update blocked while downloading now completes instead of failing.** The CLI's own installer fetches from the npm registry, a host some networks reset; when that happens the same release is taken from opencode.ai, which is also how a Windows install updates itself without Git Bash. If neither path works, the message says the download was blocked rather than implying your install is broken.
- **The Windows install failure no longer suggests curl or Homebrew.** Neither can install the CLI on Windows, and the old wording also claimed they had been looked for when they had not.

### Changed

- **Updates now follow your OpenCode configuration as well as the extension setting.** If your config says `"update": "auto"` the extension updates the CLI without asking, and if it says `"update": "disable"` it stops checking on its own; a manual check still reports what is available. The older `autoupdate` key is read the same way, so nothing needs migrating.

## [1.18.2] - 2026-10-27

### Fixed

- **Background results no longer take over the chat.** A background command or subagent that finished used to post its entire output into the conversation, pushing whatever you were reading out of the way. It now arrives as one quiet line naming the job, how it ended, and the last line of output, with the full log one click away.

## [1.18.1] - 2026-10-27

### Fixed

- **Scrolling up during a reply now stays where you put it.** While the agent was still writing, a wheel nudge upward was often undone a fraction of a second later, so the chat kept snapping back to the newest line and reading earlier output was effectively impossible until the turn ended.

## [1.18.0] - 2026-10-26

### Added

- **Running work can be moved to the background instead of being stopped.** While the agent is running a command or a subagent, the status line above the message box offers to send that work to the background: it keeps running, the conversation carries on immediately, and the result is posted back into the chat when it finishes. It is a button, so there is no new keyboard shortcut to clash with your own bindings, and it only appears when there is something running that can be moved.

### Fixed

- **Background work now shows up in the chat.** A command or subagent that finishes in the background used to resume the conversation without any visible reason; the chat now says what was moved, when it finished, and what it returned, and a moved command stops being labelled as running once its result is in.

## [1.17.0] - 2026-10-25

### Added

- **The agent's own todo list is now visible while it works.** When the todo tool is enabled in your OpenCode configuration, a single line above the message box shows how far through the list the agent is and which task it is on; click that line to see the whole checklist and click again to collapse it, so it costs no space when you do not need it. Nothing appears when a session has no list, and undoing a turn drops that turn's list with it.

- **Saved permission rules can now be edited instead of deleted and recreated.** The Saved permissions drawer has an Edit button on each rule: change the action or the resource pattern, press Save, and the server stores the new version. If the server rewrites the pattern, the drawer shows what was actually stored.

- **The list of voice engines now comes from the server.** A phone or other companion client asking which speech engines it can start is answered by the running OpenCode service, so engines the extension's own list predates are offered too, and each one's availability and the service's preferred default are reported as the service states them rather than guessed from stored keys. Against an older service that does not answer, the previous built-in list is used unchanged.

- **A spoken request is answered out loud.** When a request you made by voice finishes, the call says the reply, so you do not have to look at the timeline you cannot see from the voice tab. Only requests that came from the call are read aloud: a prompt you typed in the same session stays silent. Long replies are cut at a word boundary, reasoning and tool output are never spoken, and a call that has already ended simply stays quiet.

### Fixed

- **After the connection drops, the open conversation now catches up.** The sidebar refetches the session you are looking at as soon as it is back, so a reply that arrived while it was disconnected appears instead of staying missing until you switch sessions.

- **Answering a permission request no longer makes the card come back.** Approving or rejecting used to leave the prompt on screen for a moment, and "Allow for this session" could answer the same request twice. The answered card now stays gone.

- **A failed subagent launch no longer leaves a stray session behind.** When the run could not start, the empty child session stayed in the subagents list with nothing in it; it is now removed.

- **Deleting or archiving the open session from your phone now closes it here too.** The sidebar used to keep showing the deleted conversation with the message box enabled, and the next prompt failed.

- **Saving provider settings can no longer replace your whole OpenCode configuration.** If the configuration file could not be read (for example while another program had it locked), the save used to start from an empty file; it now stops with an error instead.

- **The plan checklist works when your folder is a drive root.** Saving a plan failed for anyone who opened a whole drive as the workspace folder.

- **A setting that fails to save now reports it.** The toggle no longer looks applied and then quietly reverts.

- **Auto-titling stops paying twice.** Subagent sessions are no longer titled, and a session whose title could not be generated is not asked again on every turn.

- **The companion password is no longer readable from the process list.** The background companion now receives it through its environment, which other accounts on the same machine cannot read.

## [1.16.2] - 2026-10-21

### Added

- **The companion now tells a phone which voice models it can actually start.** A client that is not the browser page can ask the companion for the list of voice engines, the transport each one needs, and whether the server holds a key for it, so it can show a real model choice and a precise reason instead of guessing and failing at call time.

- **A voice session can now do the work, not just transcribe it.** With **Send requests to the agent** on, the voice page sends each finished request into your open session as a Voice message and the agent starts on it, with the same model, permissions and history as a typed prompt. A draft you are already typing is left alone, never merged into a spoken request. Turn the switch off for plain dictation into the composer. Messages that arrived by voice are labelled **Voice** in the conversation and show what you asked for instead of the raw prompt, so they no longer read as a header and JSON.

### Changed

- **Clicking a subagent in the chat opens the subagent view instead of unfolding the whole task inside the conversation.** The row shows the task, which agent ran it and whether it is running or finished, and the click lands on that run, so its prompt, live output and result are all in one place.

### Fixed

- **An MCP server you switched off can be switched back on.** Disconnecting a server left it reported as disabled with no control to reconnect it, so the only way back was restarting the background service. The row now keeps its reconnect button for a disabled server.

- **The MCP drawer's Edit button and Code Mode switch work again.** Both read your configuration in a way that always came back empty, so Edit reported that no config was found for any server and Code Mode could not be toggled. Edit now loads a server's real settings, which is also how a server switched off in your config file can be turned back on.

- **A command that is still running now shows the command and streams its output in the chat.** The card used to read only "shell: running" and open an empty box, because only a finished command ever filled it in. It now opens by itself while the command runs, prints the command being executed and follows the newest output; scrolling up stops the follow so you can read, and a click collapses it again.

## [1.16.1] - 2026-10-21

### Fixed

- **"Restart background service" now actually restarts the service.** The menu entry only reconnected to the copy that was already running, so a freshly installed OpenCode CLI never took effect from it; it now stops the service and starts it again from the CLI on disk. If sessions are running it asks first, because restarting ends them, and "Reconnect only" keeps the old behaviour next to it.
- **Deleting a session from the list is unmistakable.** The delete action is a trash can rather than a cross, and confirming it shows the words "Delete" and "Cancel" instead of two icons, where the cross that deleted looked the same as the cross that armed it.

## [1.16.0] - 2026-10-21

### Added

- **Sessions can be archived, and an archive follows the session to every client.** Archiving a session takes it out of the list here and on the phone companion, and it can be restored from a new archived view in the sessions drawer at any time. Nothing is deleted, and a session that was hidden only in this window before is moved into the archive for you. This needs OpenCode CLI 2.1 or newer; on an older server the action says so instead of failing silently.
- **The sessions list can be read three ways, chosen from the drawer and remembered between opens.** Recent is the plain newest-first list. Projects folds sessions into one collapsible drawer per project folder, with the folder you have open pinned first, a count per project, and a button to start a session in that folder. Activity groups them into Today, Yesterday, the last 7 days, the last 30 days and Older, instead of a new heading for every single date.
- **Archived sessions still count towards usage.** Hiding a session from the list does not refund the tokens it spent, so totals, project breakdowns and the activity chart include archived sessions.

## [1.15.1] - 2026-10-19

### Fixed

- **Policies are shown again when they are authored the way OpenCode 2.0.29 and later expect, and `tool` and `integration` policies are no longer missing from the list.** OpenCode 2.0.29 moved authored policies to the top level of a config document, and the read-only explainer was still looking at the older location, so a policy written the new way did not appear; two of the three policy kinds were dropped for the same reason. Both are fixed, and the explainer now shows what is actually in force.
- **The OpenCode Go bars now work for a signed-in user with no API key, and an expired key is reported honestly.** Signing in to OpenCode is enough to read usage; before, the bars only appeared when an API key was stored, so a signed-in user whose key had expired saw an error telling them to sign in again, which does not renew a key. That line now says the key has expired and offers a link to the OpenCode Console. A machine with neither a key nor a sign-in still shows no bars at all, because that means there is no Go account.

## [1.15.0] - 2026-10-17

### Added

- **Optional voice sessions.** Turn on "Voice sessions" and a microphone button appears in the sidebar header: it opens a voice page in your browser, where you can hold a spoken conversation and send the transcript back to the composer. Off by default, because it needs an API key stored on the server (a ChatGPT sign-in cannot start one), and it runs in your browser because a VS Code panel cannot reach a microphone. Only OpenAI's gpt-live and gpt-realtime and xAI's grok-voice models are accepted, and the assistant's side of the transcript arrives on every provider, while your own side needs `opencode2.voice.session` to switch transcription on.

## [1.14.0] - 2026-10-15

### Added

- **A new command stops the companion server, for desktops where the tray icon cannot be shown.** Run "OpenCode 2: Stop Companion Server" from the Command Palette: it switches the companion off and ends the background copy, and it tells you if something else still holds the port. Until now the tray icon was the only control for a background companion, and many Linux desktops cannot draw one.

### Fixed

- **Stop now really stops a background companion this window cannot identify, instead of quietly doing nothing.** Such a companion was reported as "running in another window", and Stop was ignored whenever the running copy did not accept this window's password, which left it serving with no way to end it. Stop now ends it, and when that is genuinely impossible the panel says what is holding the port and how to end it.
- **Restart now restarts a background companion this window did not start.** It returned immediately in that case, so the button did nothing for exactly the companion you wanted restarted.
- **The panel no longer claims to know who owns a running companion when it does not.** It now names the real reason, such as a password mismatch or an older companion, instead of "another window".
- **Background companion mode no longer fails silently inside a Flatpak sandbox.** The panel explains that the background copy cannot run there and points at the companion that stops with VS Code, instead of leaving a switch that appeared to work.

## [1.13.0] - 2026-10-13

### Added

- **Providers that connect through a tool you already have now work in the sidebar.** Azure can connect through the Azure CLI, Bedrock through an AWS profile, and Vertex through your gcloud credentials. Choosing one opens the form OpenCode itself defines, and what you fill in is sent straight to the server.
- **Provider and model request settings are editable in the Providers drawer.** A gear button opens the request timeouts, compaction, transport and request encoding for a provider, plus per-model compaction and encoding. Saving writes them to your global OpenCode configuration and reloads the server, and a configuration file with comments is left untouched.

## [1.12.1] - 2026-10-11

### Fixed

- **The three OpenCode Go bars in the usage drawer are now the same width, so they can be compared at a glance.** A bar's length used to be decided by the reset countdown printed beside it, so two windows sitting at the same percentage could draw bars of different lengths. Each window now has its own line (name, percentage, and when it resets) with the bar spanning the full width of the drawer beneath it, and each number now says plainly that it is the share used.

## [1.12.0] - 2026-10-11

### Added

- **The companion can share OpenCode Go usage with the phone app.** If a Go plan is signed in, the app can show the same three account bars as the extension's usage drawer, with the same refresh. Nothing changes in the extension itself, and without a Go key there is nothing to show.

## [1.11.0] - 2026-10-11

### Added

- **OpenCode Go usage bars in the Usage & stats drawer.** The drawer now opens with the three account windows the OpenCode dashboard shows: session (5-hour rolling), weekly and monthly, each as a bar with percent used, a live reset countdown, and a refresh chip. The figures come from OpenCode's own usage endpoint using the Go key the CLI already stores, so nothing has to be configured.
- The section only appears on machines that have a Go key. Without one there is no request and no section, so anyone not on a Go plan sees the drawer exactly as before. A key that is rejected, not entitled, or unreachable keeps the last values and says what failed, rather than hiding the section.

## [1.10.1] - 2026-10-10

_No user-facing changes._

## [1.10.0] - 2026-10-09

### Added

- **The scan-to-pair QR can use any address the companion advertises.** After generating a code, the drawer lists every dialable address (Tunnel, Tailscale, WiFi, and so on) in a dropdown, so you choose which one the phone pairs with and stores. It defaults to the companion's own first address, the tunnel when it is on, because that needs nothing installed on the phone; pick a Tailscale or local address for speed.

### Changed

- **The drawer recommends Tailscale in words, when it is installed, rather than tagging one address "Recommended".** Not every setup has Tailscale, so a hard tag could land on plain Wi-Fi and mislead. The address list and the pairing notes now say Tailscale is the fast remote option when present, a local address is fastest on the same network, and the tunnel needs nothing installed but its latency depends on your distance from OpenCode's relay. No behaviour change: the tunnel still leads the list.

### Fixed

- **The drawer's public-tunnel state no longer stays on "starting".** It polls while the tunnel is coming up or retrying and stops as soon as it reports live, and it never touches the fields you are editing.
- **The companion tunnel toggle no longer looks dead after an in-place extension update.** Writing the newly added setting failed while the window still held the previous build's configuration, and the drawer reverted the checkbox, so a click appeared to do nothing. The failure now raises a one-time notification offering **Reload Window**.
- **A stopping companion host no longer deletes a live host's record of itself.** Two hosts share the profile folder during a replacement, so the outgoing host could remove the record the incoming one had just written. The supervisor then read a live background host as something it could not replace and refused to start the new one, so bind, port, password and tunnel changes silently did nothing.
- **The drawer now shows the public tunnel's live state, not just the setting.** A tunnel that is starting, attached, or errored says so under the toggle, with its address or its error, instead of looking the same as one that never attached.

## [1.9.1] - 2026-10-09

_No user-facing changes._

## [1.9.0] - 2026-10-09

### Added

- **Optional public tunnel for the companion (`opencode2.server.listenTunnel`).** Off by default; the mesh or VPN path stays primary. When on, the companion also publishes a public `https://<id>.opentunnel.xyz` address through OpenCode's own tunnel client, so the phone needs no VPN app and nothing installed on it. The relay carries encrypted bytes only: the connection is decrypted inside the companion process. The address leads the address list in the drawer and the tray, and a toggle sits with the other listen options.
- **Scan-to-pair for the companion app.** The companion serves a one-time pairing code and the drawer shows the QR, pointing at the public address when the tunnel is on. The app scans it, redeems it for a 30-day token and uses that token as its password thereafter. The code is single-use with a five-minute life, and changing the companion password invalidates every paired device. Scanning the public address pairs a phone with no VPN.

## [1.8.1] - 2026-10-09

### Changed

- **Permission cards name the todo-list actions.** An ask from the todo list now reads "Update the todo list" instead of the generic "Use todowrite", matching the vocabulary the companion app uses.

## [1.8.0] - 2026-10-07

### Added

- **`/update` runs the CLI's own upgrade.** It is an alias for the header pill and calls the same update, so what lands is whatever the release channel answers and whichever package manager owns your OpenCode. The outcome arrives in the notice bar, green when the install landed or there was nothing to do and red on a refusal or a failure, while a permission failure still offers **Install in terminal** and a landed update offers **Restart service**.

## [1.7.1] - 2026-10-06

### Fixed

- **Provider rows show their name again, and the account chips sit on their own line.** The provider row never wrapped, so the provider name, the one item allowed to shrink past its content, collapsed to zero width and the credentials plus the add-key button crammed onto a single line. Every provider rendered with no visible name; the row now wraps and the name keeps a real width.

## [1.7.0] - 2026-10-06

### Added

- **Config authoring opens the file.** The providers drawer toolbar and the plugins section open the configuration document the daemon actually loaded, preferring the innermost file inside the workspace for **project** and a file outside it for **global**, and creating the conventional file when none exists yet. Comments stay intact and the extension never rewrites your configuration.
- **Fork from any message.** A user message's action menu offers **Fork from here**, and the fork carries the conversation up to that message. The header's Fork still forks at the end.
- **Agent and skill mentions on normal sends.** The composer's `@` picker now lists agents and skills alongside files and configuration references, instead of those mentions being silently dropped.
- **Credential housekeeping.** The providers drawer can rename and delete a stored credential, and the account in use comes from the server's own answer where it provides one. Environment variables and stored keys for the same provider are labelled `env+key`, so which one is being used is no longer hidden.
- **Subagent launch.** The subagents drawer has a launch bar: pick an agent, describe the task, and it starts that work in a child session, the same thing the terminal UI does.
- **Worktree base branch, and sessions inside a worktree.** The worktrees drawer lists branches, can cut a worktree from a chosen base, starts a session inside any worktree, and offers **Initialize repository** when the folder is not a repository yet.
- **A question can be cancelled with a reason**, which the agent sees.
- **Session search is the server's.** A query matches session titles elsewhere, not only the sessions this folder holds, and results page with **Load more results**.
- **The MCP drawer edits an existing server**, with a working-directory field and a `KEY=value` environment box alongside the existing add form.
- **Conversation timeline.** A drawer lists every user and assistant turn newest first, with a snippet and a relative time, a filter box, jump to the turn in the transcript, and fork from that turn. It is also reachable as `/timeline`.
- **A connection that needs signing in says so.** The providers drawer shows a re-auth chip that opens the sign-in address, instead of auth problems only being visible as a failed call, and a failed call now shows the provider's own error text rather than a generic wrapper.
- **Add another stored key** on any key-based provider, activated as soon as it is created.
- **Per-session permission rules.** The saved-permissions drawer has a **this session** section that reads the active session's rules and writes them back, with add and remove rows and an allow, deny or ask choice.
- **Project identity.** The worktrees drawer can edit a project's display name, icon colour and start command.
- **Four more builtins:** `/open <path>` opens a file in the editor, `/editor` opens the OpenCode configuration, `/debug` reports how many locations the server knows about, and `/help` lists the sidebar's own commands.

### Removed

- **The extension's own local model discovery is gone, because the daemon does it now.** The bundled local-provider plugins for LM Studio, Ollama and vLLM discover a running server with no configuration, poll for changes and keep the model pickers up to date. Trade-off: the daemon bundles exactly those three runtimes, so Jan, llama.cpp, koboldcpp, LocalAI and text-generation-webui can no longer be added from the UI.

## [1.6.2] - 2026-10-01

### Fixed

- **A service that is running is no longer reported as missing inside a Flatpak sandbox,** where the daemon's registration file lives in a folder the sandbox cannot see. Discovery reads it through the host and adopts the daemon, so no extra permission is needed, and the advice when nothing is found now names the application you are actually running.
- **The sidebar stopped looking for the service after the first attempt.** With auto-start off, a daemon that appeared a minute later, started by hand, by the CLI, or by the companion, was never noticed and the window sat on its error screen until something was clicked. It now re-checks quietly while disconnected and attaches the moment a healthy service registers.
- **A retry no longer starts a second daemon while the first is still starting.** Every failed attempt re-entered the start step, and on Flatpak, where a cold start is much slower, duplicate daemons accumulated.
- **The connection screen can explain itself while it is connecting,** instead of showing a bare "Connecting..." that never said why.

### Changed

- **The header pill updates the CLI with the CLI's own command,** so the extension no longer decides which installer owns your OpenCode, or which release to install. An install owned by the standalone installer or Homebrew is now updatable too, where it used to be refused with "update it the way you installed it", and the extension never keeps a second copy of the CLI. An update that reports nothing to do clears the pill instead of offering the same version forever.

## [1.6.1] - 2026-09-30

### Fixed

- **Installing the CLI from inside the editor was impossible on every Linux and macOS host.** The check for available package managers used an option those shells reject, so it reported that nothing was installed and stopped before running a single command. It now finds npm, bun, pnpm, yarn, brew and the official install script, says what is actually missing when none is present, and the terminal fallback picks the first method that exists instead of always assuming npm.

## [1.6.0] - 2026-09-29

### Changed

- **`opencode2.server.baseUrl` works behind a reverse proxy on a path prefix,** instead of only at a root address. The path used to be dropped from every request, so a proxied daemon looked dead; measured against a real proxy, every call succeeded after the change and every one failed before it.

### Fixed

- **An answered question no longer pins itself to the bottom of the transcript.** It lands in the turn that asked it and stays there as the conversation grows, including when the transcript had not caught up with the optimistic message yet.
- **Storing an MCP server's API key now actually stores it, and forgetting it actually forgets it.** Both used to be silent no-ops that looked exactly like success. Clearing a key now removes only the ones this extension created and says so when it finds nothing.
- **Provider accounts can be switched.** The providers drawer lists each stored key for a provider, marks the one in use, switches on click, and re-reads rather than assuming the switch took.
- **The attach-file tooltip no longer advertises PDF, audio and video,** which the composer refuses a few lines later.
- **The automatic update check says what it has always done:** at most every four hours. The README also stops describing an update bar with a **Skip** control and an **auto** checkbox, neither of which exists any more.

## [1.5.0] - 2026-09-29

### Added

- **The chat can open in an editor tab, not only the sidebar.** The same interface can be maximized, split, or moved into its own window with the editor's own commands. The sidebar and the tab are independent clones: each keeps its own drafts, scroll position and drawers, while sessions and messages come from the shared server. The tab follows the workspace folder it was opened in.

### Fixed

- **`/btw` and `/web` no longer swallow their argument when you press Enter.** Typing a question after the command kept the picker open and threw the text away, so the command looked like it did nothing. A builtin that takes a payload now runs against what you typed, while a builtin that takes none is unchanged.

## [1.4.26] - 2026-09-27

### Added

- **Permissions now explain configuration policies.** The saved-permissions drawer lists the policies each configuration document sets and spells out the precedence that no client used to explain: a policy is the layer above permissions, it never prompts, and a denied permission applies after agent rules and after saved "allow always" approvals. The view is read-only, because policies are a configuration-file edit. Two limits are stated in words rather than papered over: a Console workspace appends statements that belong to no document, so the list can be incomplete, and denying a provider does not remove it from the catalog.

### Fixed

- **An answered question no longer jumps to the bottom of the transcript.** It anchors to the message that was current when you answered, and if that message later leaves the transcript through a revert, a fork or pruning, the card falls through to the message current at the time instead of dropping to the tail.

## [1.4.25] - 2026-09-27

### Added

- **The companion app advert is one loud header pill.** The mobile icon now reads **Pair phone**, filled with the accent colour and green while the companion server is running, carrying the app name, its price and its closed-testing state in the tooltip. The overflow menu keeps its **Mobile & Companion...** entry.

### Changed

- **The Mobile & Companion drawer sells the app before it configures it.** It opens on the pitch, with the name and tagline, a phone and tablet screenshot strip, the feature bullets with the one-time tablet workspace unlock called out, and a **Join the closed test** action, and the pairing addresses and sign-in details follow below.
- The README names the companion app, its price, and the one-time tablet workspace unlock.

## [1.4.24] - 2026-09-24

### Fixed

- **Reading older transcript content is no longer interrupted by streamed output.** The feed leaves follow mode on any upward scroll, re-pins only at the actual bottom or on an explicit jump, and no longer mistakes a message replacement for a new session.

### Added

- **Queued follow-ups can be edited without losing the original.** The edit loads the prompt into the composer while the queued item stays pending, preserves attachments, notes and structured mentions, and restores your previous draft if you cancel. Saving admits the replacement before removing the original, and recovers if the answer is uncertain.
- **Stopped queues can be resumed directly.** An idle composer's empty Enter sends the oldest queued follow-up, and the follow-ups drawer offers contextual Edit, Steer, Send next, Send now, Move to queue and Remove.

## [1.4.23] - 2026-09-24

### Fixed

- **Plan and build message surfaces keep their mode tint.** Tagged messages use the matching plan or build background alongside the existing mode border, while neutral messages are unchanged.

## [1.4.22] - 2026-09-24

### Fixed

- **Model names stay readable in the single-row composer.** The selector keeps its natural width, and the two-row fallback shrinks labels only when the sidebar is genuinely narrow.

## [1.4.21] - 2026-09-24

### Changed

- **The composer controls use three balanced groups in the single-row layout:** build and model on the left, reasoning and permission centred, and delivery and context on the right. The narrow fallback keeps its two-row structure.

## [1.4.20] - 2026-09-24

### Fixed

- **The two-row composer's action order is explicit.** Steer and queue stay above the context meter, and reasoning and permission remain together on the lower left.

## [1.4.19] - 2026-09-24

### Fixed

- **Reasoning and permission controls stay visible in the narrow composer,** instead of being hidden by older breakpoint rules.

## [1.4.18] - 2026-09-24

### Fixed

- **Composer controls stay on one row until they actually need to wrap,** then use a deliberate two-row layout with reasoning before the permission selector and delivery kept with context.

## [1.4.17] - 2026-09-24

### Fixed

- **The compact composer no longer strands the context meter.** Medium sidebars get a two-row layout with a dedicated action column, and very narrow sidebars keep delivery and context together on a right-aligned final row.

## [1.4.16] - 2026-09-24

### Fixed

- **Composer control order is stable across widths.** Reasoning stays immediately before the permission selector, compact widths use a consistent two-by-two block, and delivery stays with context.

## [1.4.15] - 2026-09-24

### Fixed

- **Compact composer controls stay in deliberate rows,** with agent, model and permission together and delivery, reasoning and context wrapping as a compact second row, plus a two-column fallback for very narrow sidebars.

## [1.4.14] - 2026-09-24

### Fixed

- **Answered forms stay in transcript order.** The read-only answer card is anchored to the message where the form appeared instead of being collected at the end of the feed.

## [1.4.13] - 2026-09-24

### Changed

- **The sidebar puts the conversation first.** The composer, transcript, session surfaces and secondary drawers use progressive disclosure and responsive layouts so the thread stays clear at narrow widths.
- **Mobile & Companion is easier to scan.** Connection status, pairing, background and startup controls, and server settings are grouped by importance, with clearer loading and empty states.
- **Follow-up delivery is explicit.** Steering and queued follow-ups have distinct labels, icons and explanations, and answered forms stay visible in the transcript as read-only cards.
- **Usage and context surfaces are more honest.** The context meter stays labelled and visible, fallback usage values are marked as estimates, and finished Code Mode output collapses with an explicit control.

### Fixed

- **Project-local compaction is predictable.** This workspace disables server auto-compaction and compacts at 85 percent, without changing the global OpenCode defaults.
- **Narrow layouts no longer push controls off-screen.** Composer selectors, instructions, terminal, shell and the other secondary surfaces wrap cleanly at sidebar widths.

## [1.4.12] - 2026-09-23

### Added

- **`/reload` reloads the server configuration without restarting the daemon.** A configuration edit no longer means restarting the background service and losing live sessions: running sessions continue from their next step boundary. The same action sits in the `...` menu as **Reload configuration**, worded to keep it distinct from the destructive restart, and the outcome appears in the notice bar.
- **Attach Selection sends the lines you selected, not the whole file.** The new editor context-menu command stages the selected range in the composer as a file attachment, and the chip shows the file with its line range. You still write the instruction: nothing is sent by itself.
- **The MCP resource browser shows the whole catalog,** including each resource's description and type and the resource templates, where it used to drop half of them and both optional fields. Reading a resource's contents is not offered by the server, so the browser lists the catalog only.

## [1.4.11] - 2026-09-23

### Added

- **A missing or outdated OpenCode CLI now gets an Install button instead of a silent dead end.** On a machine with no CLI, or one older than version 2.0, the service screen shows **Install OpenCode CLI** as the primary action, and the reconnect banner shows it too when a session is already open. Clicking it runs a hidden install chain that tries npm, bun, pnpm, yarn, brew and finally the official install script, advancing whenever one fails. A permission failure stops the chain and offers **Install in terminal**, because a hidden install cannot answer a password prompt. There is no auto-install, and a CLI you pinned by path is refused rather than replaced.

## [1.4.10] - 2026-09-22

### Added

- **Slow calls no longer fail while the editor is still working.** Every call shared one hardcoded 30-second limit, so a long generation or a large export reported a timeout and threw the result away while the editor was still busy. Measured on this machine, about six percent of turns ran past 30 seconds, the longest at nearly four minutes. The calls that legitimately take longer now have their own limits, while everything else keeps the tight default so a genuinely stuck call still surfaces.

### Fixed

- **The daemon now receives the environment the CLI stores for its service.** A proxy or provider variable set through `opencode service set env` was silently ignored, so proxy users got an unproxied daemon. The configured values are merged over the process environment at every start point, including the background companion host, so the phone gets the same daemon environment. Values are never logged, and the change applies at the next daemon start.
- **Permission toasts name more actions:** searching files, launching a subagent, searching the web, using a skill, or running code, instead of showing the raw action for those asks.

### Changed

- **The header badge reads MOBILE BETA instead of BETA,** at a size that still fits, and hides below a 300-pixel sidebar.
- **The composer selectors sit together on the left,** so the row reads Plan, Model, reasoning level and permission instead of pushing two of them against the right edge.
- **Six overflow-menu items that duplicate a slash command are gone:** Compact now, Undo last turn, Redo, Export session, Import session and Cycle theme. The slash menu is the door for those, so the overflow menu is mostly destinations now.
- **Run tools in background is removed entirely.** It detached the session's blocking tool with no feedback at all, and it is not something the terminal UI offers; in a sidebar the practical way to keep working while something runs is another session.
- **`/models` is no longer a builtin,** because the composer's model picker already contains **Manage models...**.
- **A successful CLI update now reads green in the notice bar,** while a refusal or a failed install stays red.
- **MCP permission cards name the server,** so a card reads "Use github tool" rather than the raw tool name, and the built-in skill and code actions gained real titles.

## [1.4.9] - 2026-09-22

### Fixed

- **Clicking Update on the header pill no longer times out into an error or corrupts the install.** The install ran inside the interface's fixed 30-second limit and routinely exceeds it, so the window gave up while the install kept going, and retrying started a second install over the first, which could break a working install badly enough to need a manual repair. The update now starts and returns immediately, reporting progress and the final outcome through the pill and the notice bar, and a window reload cannot kill it part-way.

## [1.4.8] - 2026-09-22

### Fixed

- **The first thinking block after a message no longer shows fragments, and no longer disappears.** While reasoning streams, the server reports the text as empty for seconds, and the first turn after a message creates a new assistant message, so the accumulated reasoning was never applied and the next piece recreated the block from that piece alone.

### Changed

- **The update banner is gone, and the header pill is the whole CLI surface.** The pill already showed the versions; clicking it used to reveal the banner and now installs the update directly, with the exact command in the tooltip, and a refusal lands in the notice bar rather than looking like a no-op. **Skip this version** is removed everywhere, including from the manual check, so an available update stays visible until it is taken.
- **The update check asks the release channel OpenCode itself uses,** so the version and the package to install come from one answer rather than a hardcoded target. Verified against the live channel.
- **Automatic checks run every four hours instead of once a day,** because releases are moving quickly.
- **The last check result is remembered,** so reloading the window shows an available update immediately instead of starting from "no update available" while the rate limit refuses to look again.

## [1.4.7] - 2026-09-22

### Added

- **A once-off closed-beta banner for people who asked to be reminded.** Opting into **Remind me** in Mobile & Companion shows a dismissible bar above the feed with a **Join the beta** button. The opt-in is the gate, so it never appears for anyone who ignored the chip, and it is marked as seen the moment it renders rather than when it is dismissed.

### Changed

- **The mobile app is named OC2 Companion everywhere in the extension,** matching its store listing and its beta page, where it previously read as a different product.
- **The header BETA badge is full size and uses the normal text colour,** so it reads at a glance, and stays hidden in a very narrow sidebar where the plain phone icon remains.

## [1.4.6] - 2026-09-21

### Added

- **Closed-beta link for the companion app.** The Mobile & Companion drawer leads with a **Closed beta** status line and a **Join the beta** chip, and the header's mobile icon renders as a **BETA** pill, hidden in a very narrow sidebar. Both come from the one place that describes the app's release, so when the public listing opens they retire on their own.

## [1.4.5] - 2026-09-21

_No user-facing changes._

## [1.4.4] - 2026-09-21

### Changed

- **The permission card shows what "Allow always" will persist.** The server sends the patterns a durable approval would save and the card had been dropping them, so **Allow always** persisted patterns the user never saw. The card now renders them before you commit, flags a lone wildcard as a broad save, and hides the option entirely when there is nothing to persist.
- **Rejecting a permission is two-stage, with an optional message the agent sees,** matching the terminal UI, while Escape and the deny key still deny in one press. Cards also carry a per-action title, so folder-access and repeated-failure asks are no longer anonymous.

## [1.4.3] - 2026-09-21

### Added

- **`/btw <question>` asks a one-off side question that never touches the transcript.** The answer comes from the session's existing agent, model and history, but no message is added to the conversation and no tool runs, so the next prompt does not see the question. The reply opens in a dialog with a copy action, while a pending bar shows the question that is running.

## [1.4.2] - 2026-09-20

### Added

- **Rich attachment previews across the composer, feed, queued messages, tool output and the inbox.** Images show an aspect-correct thumbnail instead of a square crop or a generic paperclip, text and code files show a type badge plus the name, and clicking any attachment opens a full-size viewer with an **Open in editor** action.

### Fixed

- **Sent image attachments no longer render as broken images,** and the same fix applies to images produced by tools. Both were blocked by the interface's own content policy and now load through the editor instead.

## [1.4.1] - 2026-09-20

### Fixed

- **A background companion left on an older build is now replaced, and an older window can no longer downgrade a newer host.** The comparison treated any version difference as a reason to replace, so an old window could stop a newer background host and spawn its own older build, and "up to date" was assumed from a version string that an old install could also carry. Replacement is now ordered and aware of which build is actually running.
- **The background companion is re-checked every ten minutes, not only when a window is activated.** An outdated host kept serving until a window was reloaded or a setting was toggled, which is how an old build stayed on the port after a newer version was installed and had to be replaced by hand. A low-frequency check now reconciles while any window is open.

## [1.4.0] - 2026-09-19

### Added

- **A file workspace for the companion app: read status, write, rename and delete for files on your machine.** The server's own file support is read-only and its one write route is experimental, so the companion owns these four, behind the same sign-in, host and origin checks as every other companion route. Status reports the size, the modification time, a hash and whether the file is binary, non-UTF-8, byte-order-marked or uses CRLF line endings, so the app can decide whether editing is allowed, and a missing file answers honestly instead of looking like an old companion.
- **Writing is careful with your files.** It replaces the file atomically rather than truncating it, can refuse a save when the file changed underneath the caller, requires an explicit choice to create a file, and refuses folders, binary files and non-UTF-8 content. Renaming refuses to overwrite an existing name, and deleting requires confirmation plus an explicit flag for a non-empty folder.
- **The companion reports which file operations the running build supports,** so an app can say that editing needs a newer extension instead of failing a save.

### Changed

- **A file that is too large to accept is reported as exactly that,** while every existing route keeps its previous behaviour.

## [1.3.0] - 2026-09-18

### Added

- **Explorer badges for the files the current turn wrote to.** With `opencode2.ui.agentFileBadges` on, which it is by default, the files a turn touched carry a small badge and a tooltip in the file explorer. The scope is deliberately one turn, so a badge cannot outlive the turn that caused it or pile up. The editor renders one badge per file and the built-in Git badge is expected to win on modified files, which is most of what a turn touches, so treat this as a bonus rather than a guarantee; the review chip below is the dependable surface. Turning the setting off hides the badges without forgetting the current turn, so flipping it back is instant.
- **"Review N files" on a completed turn.** A chip on the newest reply opens just this turn's files in the editor's native changes view. When everything the turn touched is already clean or committed it says so instead of opening an empty comparison. Subagent edits are not included, because child sessions are deliberately not routed into the main feed, so a turn whose work was delegated under-reports.

## [1.2.0] - 2026-09-18

### Added

- **"Ask About Selection" turns a selection into a staged prompt without leaving the editor.** It appears in the editor's right-click menu and the command palette, only when there is a selection, and composes the selection with its workspace-relative path, line range and language, plus any compiler or linter reports that overlap it. It then reveals the sidebar with the whole thing staged and the caret after the context, ready for your instruction. The click does not send, so you always see what will go out. Two settings shape it: `opencode2.editor.sendImmediately` (off by default) skips the review step, and `opencode2.editor.includeDiagnostics` (on by default) is what makes "fix this" work.
- **Staged prompts are appended, never substituted.** Staging used to replace the draft outright, which would have destroyed anything you had already typed. Caps are 400 lines or 32 KB for the selection and 10 diagnostics, each with a visible truncation marker rather than a silent loss; a selection past that is better attached as a file.

### Fixed

- **Sending a follow-up no longer drags the feed back to the bottom while you are reading further up.** It jumps only when the feed is already at the bottom, and otherwise leaves your position alone while making sure the "jump to latest" pill is visible.

## [1.1.0] - 2026-09-17

### Added

- **Copy button on markdown code blocks.** A fenced code or diff block in a reply carries a small copy button that appears on hover or keyboard focus and copies just that block, without selecting it by hand. The per-message copy chip is unchanged; this covers the block-level case it cannot reach precisely.

### Fixed

- **The `/` popover can no longer be left stale or empty by a failed catalog fetch.** A transport error was treated as a successful empty list, so one failed fetch blanked the server's commands and skills until the next update arrived. Each half now keeps its last good rows when its fetch fails, and the catalog retries when the composer is focused or the popover opened while the first load has not landed.

## [1.0.8] - 2026-09-17

### Fixed

- **Start Daemon reports failure to the phone as failure, not success.** The companion answered with a status the app reads as "started", so the phone went on claiming a start that had not happened. It now answers with one the app reads as "not started". The response body is unchanged.

## [1.0.7] - 2026-09-17

### Fixed

- **A CLI update no longer fails on Windows because the daemon is holding the binary it must replace.** Windows keeps a running program locked, so installing over a live daemon could fail. The update now stops the service when the binary is locked, waits for the file to be released, installs, and starts it again. POSIX is unaffected, because it simply replaces a running binary.

### Changed

- **Install CLI now finishes the job by itself, through the same policy as the update.** The command keeps the integrated terminal because that stays interactive, but it also watches for the binary to appear and then restarts the service only when no sessions are running, and otherwise says how many are and offers a restart.
- **A failed automatic update says why.** It kept the installer's output and then discarded it, so failures reported only an exit code. The last few lines are now kept, which is the difference between a diagnosable failure and a mystery, and a permission failure offers **Install in terminal** instead, because a hidden install cannot answer a password prompt.
- **"I clicked Update and nothing happened" is no longer possible.** The update returned silently when the offer had already been cleared by a later check, or when the CLI was not managed by npm, so a click could produce no install, no log line and no message. It now reports the reason in one line.
- **The locked-binary wait can no longer leave the service down.** Any process running the resolved binary holds the lock, not only the daemon, so a terminal UI or another CLI run keeps it locked however long the service is down. When the wait fails the service is restarted, and the message says plainly that another process is running the CLI and must be closed first.
- The manual check for a machine with no CLI now offers **Install CLI** instead of only naming the command.

## [1.0.6] - 2026-09-17

### Changed

- **Installing the CLI from the editor now finishes the job by itself.** This is the path for a machine that has no OpenCode CLI at all. It sent the install to a terminal, which is right, because a terminal shows the output and can prompt for authentication, and then stopped, leaving you to discover that you still had to press Start OpenCode. A terminal gives no completion signal, so it now watches for the binary to appear, then starts the background service and reveals the sidebar. An update to an existing CLI is still only reported, because restarting a running service ends live runs and the update already offers that as an explicit choice.

## [1.0.5] - 2026-09-17

### Fixed

- **An installed update can now replace a running background companion.** The check that replaces an outdated host sent no credentials, so on every password-protected setup, which is every real one, it read the running host as something it should not touch and never compared builds. A host that predated a shipped fix therefore kept the port forever, which is exactly the failure the replacement exists to prevent: seen live, a host from the previous day was still serving with two newer versions on disk. The same missing credential meant turning companion mode off could never stop a host this window had not started, so an orphaned listener survived the setting that was supposed to stop it.
- **Start Daemon no longer reports success when the daemon never registers.** It answered as soon as the start call resolved, which is not the same as the daemon being reachable, so every tap spawned another daemon that discovery could not adopt and the phone showed a success that never happened. It now waits for the daemon to register and answers honestly when nothing does, and repeated taps cannot stack daemons.

## [1.0.4] - 2026-09-17

### Fixed

- **A CLI on a newer release no longer reads as "no service running".** That release renamed the route the extension used to identify a running server, so a healthy, registered daemon looked absent, and the advice on screen, start it or enable auto-start, spawned another daemon that the same check still could not see, ending in a registration failure. Adoption now tries the current route, the previous one and the pre-release one in turn under one shared timeout, so a daemon on either side of the change is still adopted and the log says which route answered. Verified against a live daemon: every call the extension makes works.

## [1.0.3] - 2026-09-17

### Removed

- **The composer's markdown preview chip is gone, because the feed already shows the same thing.** It rendered the draft through the same renderer the transcript uses, into a scrollable block under the composer, so it only duplicated the screen the text was about to reach.

### Changed

- **The README is about the extension first, and the companion server reads as one feature of it.** The companion section went from six paragraphs of platform detail to two, and its rows in the commands table dropped from four to one, with the three settings still listed as reference.

## [1.0.2] - 2026-09-17

### Added

- **Remote clients can hold a terminal, and a dropped stream resumes where it left off.** The daemon's terminal is a socket with no way to poll for input and output, and a phone cannot keep that socket alive while it is backgrounded, so the companion now owns it and serves two routes. One streams bytes from a cursor and tells the client where to resume, how many bytes were lost, and when the terminal is over; the other accepts raw input, so a paste with control sequences survives. The desktop terminal panel is untouched and keeps its own connection.

### Fixed

- **The working-changes tab title shows the repository name, not the whole path,** when the folder uses a Windows-style separator on a non-Windows machine.

## [1.0.1] - 2026-09-16

### Changed

- **Updating the CLI now restarts the background service, and Restart really restarts.** Both actions only reconnected, so in the mode where the extension owns the daemon, the process kept serving its old build and a freshly installed CLI never took effect until the machine or the editor restarted. The restart now stops the registered service, waits for the port, spawns the newly resolved binary and connects, and a successful CLI update does it automatically. Verified end to end with two installed builds side by side.

### Added

- **The update refuses to kill a live run.** A daemon restart ends whatever is running on it, so the update checks first: with nothing running it restarts and says the service is on the new build, and with sessions running it leaves the service alone, states how many, and offers **Restart service** for when they finish.

## [1.0.0] - 2026-09-16

The first stable release. OpenCode 2 left beta, so this moves the extension onto the released API, adds the CLI update machinery, and rounds out the client with the V2 features that were still missing.

### Changed

- **The extension now builds against the released API** instead of the frozen beta package, which could no longer see upstream work.
- **The CLI resolves as `opencode` first and `opencode2` second.** The older name stays supported so pre-release installs keep working, but a machine with both gets the released one. The sidebar's start button reads **Start OpenCode**, and the install command installs the released CLI.
- **The service check prefers the current route and falls back to the older one,** so a connection that used to work still works with a CLI older than the client package.
- **A registered service from just before the rename is adopted rather than ignored,** with a hard floor at version 2.0, because request shapes changed between the beta line and the stable one.
- **The Marketplace header is dark, without re-rendering the icon,** and the description is prose again instead of a keyword list.
- **Two half-built flows were finished.** The provider drawer's browser sign-in now watches the attempt through to completion instead of still showing "0 linked", and the worktrees Refresh button asks the server to re-scan first, so a worktree created outside the drawer cannot stay invisible.

### Added

- **A session environment editor.** The menu sets the variables this session's tools run with. The server can write that set but cannot read it back, so the drawer says so plainly: it explains that saving replaces the session's set, that configuration values still apply underneath, validates variable names, and sends nothing until you press save.
- **A shell panel, for commands you run yourself.** It has two genuinely different modes: **session** injects the command into the conversation, so it lands in the history and the agent sees the result, and **project** runs it on the host against a folder with nobody watching, where the output is durable and the server says when it trimmed the buffer. Each row shows the real status, the process identifier and the age, a running command can be stopped, and the menu row carries a count only while something is still running.
- **An interactive terminal, owned by the service.** Real terminal tabs, a second terminal on demand, per-tab close, and a fitted size. The bytes never touch the terminal view's credentials: the editor owns the authenticated connection and bridges it, verified against a live service. Because the process belongs to the daemon rather than the editor, it keeps running when the window closes.
- **Web search from the composer.** `/web <query>` runs the server's web search and turns the answer into the prompt: the query, the provider, the top results with their addresses, a bounded excerpt of each, and a request to use them while saying when they do not apply. A failed search is reported instead of quietly sending a prompt that lost the sources it promised.
- **Plugin updates.** The providers drawer's plugin list shows a package plugin's version, flags the ones that are out of date, and offers **check updates** plus a per-plugin **update**. Built-in and local plugins keep their read-only rows.
- **Service diagnostics.** The usage drawer has a collapsed service section listing the folders the server holds in memory, with a per-folder **drop**, and a warning when a migration from version 1 still needs finishing.
- **The restart is reachable from the header menu,** which matters right after a CLI update, so the update message offers **Restart service** in the same breath instead of leaving you to find the command.
- **A visible CLI update indicator, not just a message.** The header shows a `CLI 2.0.1 -> 2.0.5` chip whenever the installed CLI is behind the released one, and the check runs at startup before any connection, so a stale CLI is visible even when no service is running.
- **Opt-in automatic updates.** Off by default, this installs a newer release without asking, only when the resolved binary came from npm; a CLI installed by the standalone installer is never touched.
- **Compaction streams into a readable block, like the terminal UI.** The summary streams in and renders in a block that opens while the server works and collapses when it finishes, staying expandable afterwards with the reason, the token counts and the cost. A failure shows the error in place, and a server that sends no summary still renders the stored one.

### Fixed

- **A finished shell command no longer vanishes, and its output streams while it runs.** The panel replaced its rows on every poll, so a finished command and its output disappeared at exactly the moment you wanted to read the result. It now merges what it has already shown, keeps finished rows in place and offers **clear** to hide them, and it states plainly that commands which buffer their output when not attached to a terminal only appear when they finish.
- **The Start button no longer demands the pre-release binary,** which would have failed on every current install.

## [0.6.86] - 2026-09-15

### Changed

- **The tray shows status and one action instead of an address list.** It listed every dialable address, which meant the first row was whatever the machine happened to enumerate, the thing people copy into the phone, and it went stale the moment a tunnel came up or an interface disappeared. It now reads "OpenCode companion is running" or "Running, but only reachable on this machine", plus **Copy phone URL**, which resolves the address at the moment you click it. Copying is one click instead of reading a label off a disabled row and retyping it, and the full labelled list with per-address copy stays in the editor panel where the bind is configured.

### Removed

- **The interface watcher, the menu re-render path and the address rows are gone,** along with a real bug they caused: the health endpoint and the watcher both wrote the same address list, so the health check, which the phone and the editor poll constantly, always won the race and the tray never learned about an address that appeared after startup, while the API listed it correctly. One piece of state had two writers, one of them comparing against a value the other had already moved.

### Fixed

- **A tray refresh can no longer fire the wrong menu action,** now that the menu shape is fixed.

## [0.6.85] - 2026-09-15

### Fixed

- **"Stop" and the tray's "Quit" now really stay off, including across a logon.** Three one-way doors, all in the same direction.
  - A login item could outlive the companion it launches: quitting from the tray disabled the setting but left the start-at-login item registered, so the next logon started a companion you had switched off. A login item can no longer exist without its companion, and the panel says why.
  - Reconciling could switch the companion back on: pressing **Stop** with start-at-login ticked immediately re-enabled it, because the cascade ran on every pass rather than as part of the action that turns it on. A reconcile pass never resurrects something you switched off.
  - The order of startup work is now explicit, so an item cannot be kept for a companion that is about to be switched off.

## [0.6.84] - 2026-09-15

### Added

- **Mesh and VPN users no longer have to get anything right.** Those adapters are routinely unassigned, or stuck on a link-local address, for the first seconds to minutes after a reboot, which used to end in a dead address being advertised, a bind that failed at logon, or a fix that never took effect. Now:
  - Addresses are live rather than a snapshot: the companion recomputes the dialable addresses on every request and watches the interface list, so a tunnel that comes up after logon appears in the tray and the panel within seconds and one that goes away stops being advertised. The phone can also rely on that list to correct itself.
  - Mesh and VPN addresses rank first, because they are the ones a phone can use from anywhere, then the local network, then everything else, with virtual and host-only adapters last. Nothing is ever dropped because of a name.
  - A slow mesh at logon is waited out, up to five minutes, instead of the companion dying. While it waits, the panel says which address it is waiting for and offers a one-click **Bind all interfaces instead**, which requires a password like any non-local bind.
- **A background companion is replaced when the extension updates.** The host reports its build, and on startup the extension restarts a host running a different version. Nothing used to replace a detached companion, so it kept serving its old code indefinitely and a shipped fix was invisible to exactly the users who rely on start-at-login and rarely open the editor, which is what happened to the address fix in the release before this one.

### Fixed

- **The tray menu is re-rendered as one unit.** Its click mapping is positional, so refreshing the items without the mapping fires the wrong action; items and their identities are now rebuilt together.

## [0.6.83] - 2026-09-15

### Fixed

- **A wildcard bind advertised addresses no phone can dial, and made one of them the primary address.** A disconnected VPN adapter reports a link-local address, which is how the tray's first row and its "copy this address" became a dead URL. Those ranges, along with local, multicast and broadcast addresses, are dropped, and the reachable flag is now false when nothing usable is left. What remains is ordered mesh first, then private network, then anything else, with virtual and host-only adapters pushed below real ones. That ordering is a heuristic that never removes an address, since it can be wrong, and the primary row's tooltip now says it is a best guess.

## [0.6.82] - 2026-09-15

### Fixed

- **A companion bound to a VPN address never started at logon.** Binding to an address the machine does not have yet fails, and at logon a tunnel is usually still coming up. The background companion now waits for the address, up to 45 seconds, logging that it is waiting, instead of dying on the first attempt. The in-window case still fails fast, because there someone is watching the drawer.
- **A login item that started nothing reported success.** It only checked that the companion process spawned, so one that died a moment later at startup still recorded success: the panel said "starts at login" while nothing was running, with no reason anywhere. It now watches the child briefly, records an honest failure, and falls back to the other installed build when one exists, recording which install ended up running.
- **"Newest install" was ranked by a different value than it was compared with,** so the two could disagree about which build to prefer. Both use the same timestamp now.
- **The generated Windows shim is ASCII-only,** because the script host reads it as ANSI and a non-ASCII character in its header comment was mojibake waiting to happen. A non-ASCII install path remains a known limitation of the shim.

## [0.6.81] - 2026-09-15

### Fixed

- **Background mode could silently end up as an in-window listener with no tray icon.** Starting the companion began the in-window listener even with background mode on, so once background mode was enabled the next action left a window holding the port, the background companion was never started, and the panel cheerfully said "running". Only the code that knows which window owns the port may start or stop listeners now, and the supervisor adopts only a verified background host, so an in-window listener is no longer mistaken for one.
- **The panel now says which kind of server is running:** a background process, this window without a tray icon, or another window without a tray icon, which were previously all reported the same way. When a window holds the port, the panel explains that background mode needs the port released, by closing or reloading the other windows, instead of leaving you to guess why the tray icon is missing.

## [0.6.80] - 2026-09-15

### Fixed

- **The tray icon and the background companion were broken in installed copies of the previous two releases.** The package shipped the tray library without its runtime dependencies, so the background host died at startup before it could open its log: no tray icon, no log, nothing to diagnose. It worked from a source checkout because the repository's dependencies are complete. The packaged set is complete now, and the packaging step fails if it ever goes stale.
- **The background companion always leaves a log now.** It logged through a buffered stream, so a failure discarded exactly the lines that explained it, and a missing dependency or a taken port produced no log at all. It appends synchronously, so a companion that cannot start says why.
- **A start-at-login entry installed before this release pointed at the wrong file,** so every logon was a silent no-op while the panel reported "on". The entry now names the script host shim, and one rule decides what an entry references for both registering and checking that an existing entry still points at this payload, so the two can no longer disagree.

## [0.6.79] - 2026-09-15

### Added

- **The companion can start itself when you log in.** A new opt-in setting, `opencode2.server.startAtLogin`, off by default, adds a per-user login item that runs the background companion, so the phone keeps working after a reboot without an editor window ever being opened. It works on Windows, macOS and Linux, and nothing is installed as a system service.
  - Turning it on also enables the companion server and background mode, because the login item runs the background companion, and the panel shows all three ticked so the cascade is visible. Turning it off never disables the other two.
  - The panel reports what the login item is actually doing rather than what it was asked to do, and the tray item flips only what it can actually make stick. A command removes the login item and its startup files, with confirmation.
  - It survives extension updates, because the entry runs a small copied bundle rather than the version-stamped install folder, so an update that happens while the editor is closed cannot leave the item pointing at a deleted folder. A missing payload, a switched-off item or a deleted bundle records a reason instead of failing silently at logon.

### Fixed

- **The login payload and the live background start can no longer drift,** because both build the companion's arguments from one place.
- **The tray's "Disable companion" now actually disables it.** It wrote the setting into a file the editor never reads, so the next window silently restarted the companion: a control that appeared to work and did not. The choice is now recorded with a timestamp and adopted at startup, ignoring a record older than your own last change to a listen setting so re-enabling is never undone. Turning the setting off also stops a background companion this window did not start, instead of leaving a listener only the task manager knows about.

## [0.6.78] - 2026-09-15

### Added

- **The companion can keep running after you close the editor, with a system-tray icon.** A new opt-in setting, `opencode2.server.listenGlobal`, off by default, runs the companion server as a detached background process instead of inside the editor window. Your phone keeps working with every window closed, and the tray icon shows what is being served, with **Open log**, **Disable companion** and **Quit**. Both disable entries stop the server and switch the setting off, so the next window does not silently restart what you just turned off.
  - The address you set is still the single source of truth. A concrete address is handed to you verbatim, while a wildcard bind cannot be typed into a phone, so the panel and the tray list every address that bind exposes, labelled by interface with a copy button each, instead of guessing one. Binding to the local address now says plainly that only this machine can reach it.

### Changed

- **The companion panel shows what it is actually doing,** distinguishing stopped, running in this window, and running as a background process owned by another window, and it reports the background process identifier and where to point the phone. Turning the setting off stops the detached process rather than orphaning a listener you could only find in the task manager.
- **The health endpoint reports more, without breaking the app.** The existing fields are unchanged, and the response now also carries the process identifier, the start time, the raw bind address, the dialable addresses and whether anything outside this machine can reach it. The app ignores fields it does not know.
- **The app icon's glow is now centred.** The mark placed its glow off-centre, which read as a bloom because the glyph itself is centred, so the icon is re-rendered from geometry with the glow at the centre and the source updated to match, so the fix cannot be lost on the next regeneration.
- **The Marketplace header now contrasts with the icon,** moving away from the icon's own plate colour, which had made the icon's rounded corners invisible against the header.

### Fixed

- **Switching between background and in-window mode could leave two listeners fighting for the same port.** A mode change now always releases the window's listener before starting the background one, and the other way round, so the port is only ever owned by one server.

## [0.6.77] - 2026-09-15

### Changed

- **The header branch chip now opens a real changes view.** Clicking the branch counts used to dump every file's patch into one flat read-only document; it now opens the editor's native multi-file changes view, with a file tree, per-file change counts, side-by-side comparisons, syntax highlighting and change navigation, the same editor the source control view uses.

### Fixed

- **Files whose comparison the server truncates are now reviewable.** For very large files the server returns a header with no changes at all, so those files appeared as blank entries. Both sides of the new view are built from the file on disk and its committed revision, so the real comparison renders regardless of what the server sent.
- **The changes view no longer round-trips megabytes.** The old path moved the entire joined patch out to the interface and straight back again, 7.2 MB in each direction for a twenty-file repository. The new path sends only the file list.
- **The comparison document lied about itself.** The tab was always named the same thing regardless of the file and rendered "no changes" for truncated files, and it now carries a real title, a size label, and says when the server truncated the patch or the viewer did.
- Opening the view with nothing to show now reports "no uncommitted changes" instead of opening an empty editor.

## [0.6.76] - 2026-09-15

### Changed

- **Notifications are narrowed to what actually needs you.** The sidebar already shows live state, so desktop notifications are now limited to two cases: a run that **finished**, or a permission that genuinely **needs a decision**. Everything else stays silent, and nothing appears while the editor window is focused, because the sidebar badge already covers it.

### Fixed

- **Subagent runs no longer pop a notification each.** A top-level run with several subagents raised one "agent finished" notification per child session; only the top-level run is announced now.
- **Redundant permission notifications are gone.** The auto-granted question gate, auto-allow mode, and sessions marked "Allow for session" no longer raise a permission notification, and duplicates re-delivered after a dropped event stream are deduplicated.
- **Stacked "agent finished" notifications merge** into one message when several runs finish near-simultaneously.

### Added

- **`opencode2.notifications.onlyWhenUnfocused`,** on by default, so notifications appear only while the editor window is unfocused.

## [0.6.75] - 2026-09-15

### Fixed

- **Switching to "Ask first" now actually restores prompts.** A session put into auto-accept with "Allow for session" kept approving everything even after the mode was switched back, so the selector read "Ask first" while nothing ever prompted, with no way to undo it. Choosing Ask first now clears the per-session auto-accept, which is what the tooltip already promised.

## [0.6.74] - 2026-09-15

### Fixed

- **"Couldn't answer a permission request after 3 attempts" was a false alarm.** When the extension lost a race and the request was already resolved, by another client or by the run itself, the answer was treated as a failure, retried, and reported. A failed reply now re-syncs first and is dropped silently when the server no longer lists the request, so only a request that is genuinely still pending counts as a failure. The notice also includes the underlying server message.

## [0.6.73] - 2026-09-15

### Changed

- **Auto-answered permissions no longer render in the bottom dock.** The auto-allowed strip was the only high-frequency dock content, and every appearance resized the feed and shifted the scroll while a run was in progress. Auto-answered requests are silent, matching the terminal UI, and the feed's tool cards already show what ran. The dock keeps only what you must act on: interactive permission cards and forms.
- **The permission label shows the effective state.** A session put into auto-accept with "Allow for session" now reads "Auto allow (session)" instead of the misleading "Ask first", with a tooltip explaining how to restore prompts.

## [0.6.72] - 2026-09-15

### Fixed

- **The auto-allowed strip flickering is fixed.** Once the pending-permission list started loading again, a request could be shown after it had already been answered, because the server can keep listing it briefly, and every refresh re-rendered the feed and the dock. Already-answered requests are hidden until the server drops them, identical refreshes no longer update state, and a reply that keeps failing stops after three attempts instead of looping.

## [0.6.71] - 2026-09-15

### Fixed

- **Permission cards and question forms were silently empty.** Both lists are scoped to a folder, and asking without one resolved to the server's own working directory, so pending requests for sessions in any other folder came back empty: permission prompts never appeared, and because the form list was empty the question card was suppressed and questions fell back to the old plain-text card. Both lists now cover the known session folders.
- **The question permission step could hang a run.** The question tool asks permission before its form exists, and the form is only created once that step is answered. The step is now always granted so the interactive form can load, while the question itself is never answered automatically, and the fallback interrupt waits out a short grace window before it takes over.

## [0.6.70] - 2026-09-14

### Fixed

- **Permission modes match the server.** A third mode the server does not have is gone, legacy values fall back to asking first, and server deny rules still win because they never surface as an ask. Global auto-allow now approves every ask including folder access on all sessions, where it used to be scoped to the active session so background sessions still prompted. The question step still always prompts, "allow always" is still button-only, and the per-session "Allow for session" button is unchanged.
- **A mobile release reminder,** opt-in, which shows or does not show a one-time message when the app's store listing goes live.

## [0.6.69] - 2026-09-14

### Fixed

- **The inbox only shows real queued follow-ups.** The session inbox also carries internal items, such as agent and mode switches, compaction and moves, and the inbox drawer, the queued bubbles and the header badge were showing all of them. They now filter to items you actually queued.
- **The header's mobile icon shows companion status,** turning green while the companion server is running, updated on start, stop and restart in the drawer.

## [0.6.68] - 2026-09-14

### Changed

- **The composer's `/` and `@` pickers are one control underneath.** They were two separate state machines, keyboard handlers and renderings, and now share a single component and one keyboard-navigation path. No behaviour change.

## [0.6.67] - 2026-09-14

### Changed

- **Steer or queue is now a persistent, always-visible choice.** The follow-up delivery toggle used to appear only while a run was busy and reset to steer after every send, so the only moment to set it was mid-turn. It is now a segmented control in the composer, always visible, and the choice is remembered across sends and reloads. An idle send never carries a delivery, since it just starts a turn; the preference applies to follow-ups while the agent is busy.

## [0.6.66] - 2026-09-14

### Added

- **Free-text "Other" answers on question cards.** Each question now has an **Other...** control that reveals a text input, so a question can be answered with something not in the agent's list. A typed answer is appended after any selected options, and a single-choice question still sends on one click unless Other is in use.

## [0.6.65] - 2026-09-14

### Added

- **License metadata added to the package.** The extension now ships a license file and project metadata names its author.

### Changed

- The packaged extension includes the license file and author metadata.

## [0.6.64] - 2026-09-14

### Changed

- **All twelve drawers share one presentation:** a dimmed backdrop, a real dialog role, a focus trap, escape to close, and a title with a close button. They now render full-viewport, where some were previously scoped to the feed and others to the whole window, and the panel body that never scrolled does scroll.
- **A calmer header:** two tiers, with a title row and a workspace and branch row that only appears when there is something to show, ellipsis instead of hard truncation, and the redundant connection pill removed because the status strip owns connectivity. The menu is regrouped into sections, the theme list is flat instead of a nested submenu, the mobile entry is an icon with a discovery dot, and an inbox badge appears when follow-ups are queued.
- **A dependency-free inline icon set** backs the header, the models drawer, the composer's attachment control and the subagent strip, and the Unicode and emoji glyphs are gone.
- **Mobile & Companion leads with the app's advert** while the server bind and sign-in settings stay first-class. The advert is driven by the app's release description, so the store call to action appears when it goes live.
- **Tool colours follow meaning rather than decoration.** Read, edit and shell keep their hues and the question tool keeps the accent, while bookkeeping tools get a neutral head and genuinely unclassified tools, including server-namespaced ones, get a muted violet. The classifier that forced any dotted or slashed name to shell, and the web search tool to read, is fixed.
- **A labelled status strip** replaces cryptic arrows, with in, out, reason, cache, total and context percentage, and the token cluster opens the usage drawer. It scrolls instead of clipping.
- **A decision header on the bottom dock,** with the pending count and the key hints, plus a collapsible auto-allowed strip.

### Fixed

- Sessions drawer: row actions are visible instead of hover-only, the search box has a clear button, and a running and unread legend is present.
- Error styling, focus outlines and empty-state hint text are consistent across drawers.

## [0.6.63] - 2026-09-14

### Added

- **Project references in the `@` picker.** The composer lists the folder-scoped configuration references alongside file matches and inserts the root alias, which is how a reference is attached. References hidden from the catalog are excluded, and because a reference is an alias, no file preview is fetched for it.

### Fixed

- **Attachment types now match what the server actually sends to the model.** The composer had promised more than the server accepts. Only text, folders, and PNG, JPEG, GIF and WebP images are forwarded; PDF, audio, video and other binaries are dropped server-side. The file picker's filter and its help text now list the supported types, and an unsupported file is refused with a clear notice at the point you pick, paste or drop it, instead of silently sending nothing to the model.
- **Rejecting a permission can carry a message** the agent sees.
- **Form fields honour their constraints:** minimum and maximum length, and a pattern, are applied to text and number inputs.
- **Meta-messages such as a location switch render readably** instead of showing a raw type name.

## [0.6.62] - 2026-09-14

### Added

- **Full form support.** A question form renders every field type the server can send instead of a single text box per field: a string with options becomes a list of radio cards, a multi-select becomes checkbox cards, numbers honour their minimum and maximum, a boolean is a checkbox, an external reference renders a link and contributes no answer, and a custom option adds an "Other" box that appears when selected. An optional field can be skipped. Conditional fields hide themselves and are excluded from validation and from the reply. One **Submit** sends every field at once and is gated on the required ones, with skipped and blank optional fields omitted rather than sent as a literal value.

### Fixed

- **The question tool and forms no longer fight over the turn.** A question's reply channel is the form, but answering through the old option buttons sent a chat message instead, so the run stayed parked on the form and the agent kept reporting busy. While a form is pending for a session, the plain-text question card is suppressed and the fallback interrupt is withheld, while a server that sends no forms keeps the older path.

## [0.6.61] - 2026-09-13

### Added

- **Companion folder creation.** The phone app can create a folder anywhere on your machine, behind the same sign-in and host checks as every other companion route. It validates the path and creating a folder that already exists is not an error; a file already at that path is refused.

### Changed

- **The README is trimmed to user-facing content:** features, requirements, quickstart, commands and common settings, with the architecture and release notes removed and the license section deleted so no license text ships.
- **No em dashes in user-visible text.** The README, the extension metadata, settings descriptions, messages, toasts and interface labels were reworded to plain punctuation.

### Fixed

- **Multi-question cards answer every question independently.** One question call can carry several questions and each can accept multiple choices, but the first option click used to disable every button on the card, so only one choice could be made. Each question is now selected on its own, and a card with several questions or multiple choices sends all of them as one message through a **Submit** button, with unanswered questions omitted. A single question with one choice keeps its one-click fast path.

## [0.6.60] - 2026-09-10

### Fixed

- **Sending an attachment no longer fails.** The attachment was staged with a bare Windows path, which the server rejects, and it is now staged with a proper file address.
- **Attachment previews sit above the text box,** so image thumbnails and filename chips no longer sit below the toolbar.
- **The companion server is adopted silently when another window already serves the port,** instead of showing a warning popup or failing with an address-in-use error.

## [0.6.59] - 2026-09-09

### Added

- **A license notice for the extension:** free to install and use through the Marketplace, with redistribution and modification reserved. It ships in the package, the README gained a one-line license section, and a third-party notices file lists the bundled dependencies and their licenses.

## [0.6.58] - 2026-09-09

### Changed

- **Project license metadata changed at this release.** The license file, license field, README license section and contributing guide were removed from the repository and package. Dependency metadata was untouched.

## [0.6.57] - 2026-09-09

### Added

- **The composer attaches any file kind, not only images.** PDFs, text and code, audio and video attach the same way, with a 10 MB cap, a filename chip for anything that is not an image, and paste and drag-and-drop working for all of them. Files are staged with their real extension preserved so the server can identify the content.
- **A Tip Jar entry in the menu,** which opens the project's sponsorship page.

## [0.6.56] - 2026-09-06

### Added

- **Notifications name the session,** showing the session title and its folder, with a short identifier as the fallback.

### Fixed

- **Messages with a missing timestamp no longer sort as the oldest.** They were treated as time zero and pinned to the top, pushing real history down, and now sort last.

## [0.6.55] - 2026-09-06

### Fixed

- **The agent survives a phone disconnect.** The companion forwarded every client disconnect upstream, so a radio handoff, a dropped connection while the app was backgrounded, or a killed socket during a running prompt cancelled the work. Requests that change something now run to completion regardless, and only reads and live streams still propagate the abort.

### Changed

- The project's store listing gained categories and a trimmed keyword list.

## [0.6.54] - 2026-09-05

### Changed

- **Store listing visibility.** The categories were fixed to values the store actually accepts, which is why the previous ones were ignored for grouping, the description now carries searchable phrases for what the extension is, and the keywords were swapped from internal terms to the ones people actually search for.

## [0.6.53] - 2026-09-04

### Fixed

- **The chat lands at the newest message after a reload.** The feed only auto-scrolled while the agent was busy or when the newest message was your own prompt, so reloading an idle session opened the transcript at the top. It now pins to the bottom whenever the transcript first arrives or is swapped wholesale, such as on a reload, a session switch or a compaction, without re-triggering on every streamed chunk.

## [0.6.52] - 2026-09-04

### Added

- **Idle event streams no longer die to a mobile network.** Sleeping radios and network address translation drop idle connections, so the companion now keeps those streams alive and sends a keep-alive comment every fifteen seconds while the server is quiet, skipping it when real data is flowing. Stream open and close are logged with their duration and result.
- **A reconnect check for the phone,** which distinguishes a companion that is down from a daemon that is down from an idle stream that was dropped. Unknown companion paths answer locally instead of proxying a confusing error from the daemon.
- **IPv6 addresses are advertised in a form that parses,** with brackets around the address.

### Changed

- **The composer's input bar is tidier:** the attach and slash controls are real rounded-square buttons matching the send button, with hover and active states, a crisp vector glyph instead of a text character, and the cluster aligned to the first line of the text box at both font densities.

## [0.6.51] - 2026-09-04

### Changed

- **The "retrying..." indicators clear as soon as the retried run streams again.** Previously they were only cleared at a terminal state, so the retry note stayed visible for the entire retried turn. They now drop the moment fresh output arrives.

## [0.6.50] - 2026-09-04

### Changed

- **The interrupted-turn note hides once history moves on.** It shows only while the interrupted message is still the newest in the transcript, such as a question still awaiting your answer or a fresh stop, so it no longer lingers as stale clutter on an earlier turn. Real failures are unaffected.

## [0.6.49] - 2026-09-04

### Changed

- **Interrupted turns no longer render as errors.** An assistant message stopped by the question hand-back or by the stop button now shows a muted "turn interrupted" note instead of a red error block, and no longer offers a misleading retry chip. Real failures are unchanged.

## [0.6.48] - 2026-09-04

### Added

- **Clickable question options.** The question tool renders its options as buttons that send the answer as a normal chat message, never through a reply route no published server offers, and one click marks the chosen option.
- **Question input survives the interrupt,** because the server clears the tool's input when the question is interrupted, which would otherwise show the aborted-tool error instead of the options.

### Changed

- A half-streamed question now waits for parseable input and is never interrupted early, so no empty "no question data" card appears.
- Interrupting a question now waits for the previous step to settle, so the follow-up answer starts a clean turn instead of inheriting the interrupted one.
- Question options are accent-tinted buttons with bold labels and descriptions, instead of lettered monospace lines that read like thinking output.

## [0.6.47] - 2026-09-03

_No user-facing changes._

## [0.6.46] - 2026-09-02

### Changed

- **Questions are plain text again, and the interactive forms are removed.** The question tool renders as static text with lettered options, because every stuck state lived in machinery promising an interactive round-trip the server cannot complete, and text in and out cannot wedge.

### Fixed

- **A prompt sent into a live run no longer disappears into the queue.** Sending now decides whether to steer or to send plainly from fresh server state instead of a local flag that could be stale, so a reply is no longer filed into the queue where it is only delivered after you press stop.

## [0.6.45] - 2026-09-02

### Added

- **Interactive question forms, one form per question.** The question tool renders clickable options plus a free-text "Other" row again, replacing the plain-text renderer from 0.6.24. Because no published server offers a question reply route, the extension now **hands the turn back when a question arrives**: it fires the same interrupt as the stop button, once per question, so every answer is sent as a real chat message that starts a new turn instead of waiting forever in a queue. The interface stops showing the session as busy while a question is open, an answer clicked while a run is active is sent as steering, and a clicked answer locks so a server refresh cannot reopen the form.

### Fixed

- **Companion settings now take effect.** The change listener matched a setting path that never fires, so editing companion settings still forced a full daemon reconnect and toggling the server in the settings interface never started it.
- **The companion validates the host header (security).** A request with no host header is refused, and a bind to the local address requires a local host, which closes a rebinding hole that the origin check alone misses: a rebound request arrives with no origin, and the companion injects the daemon's credentials server-side.
- **Companion errors are reported once** instead of twice, and a companion update is applied atomically: all values are validated before anything is written, so a late failure cannot leave the settings half-updated.
- **The usage drawer no longer renders another scope's numbers** when you switch scope quickly.
- **The companion drawer's copy action reports a failure** instead of pretending it worked.

## [0.6.44] - 2026-09-01

### Fixed

- **Companion server hardening.** Starting and stopping are serialized, so a drawer action and a settings change can no longer race into two servers and a spurious address-in-use warning. A request from an origin the companion does not allow is refused before it is forwarded, closing a drive-by hole: browsers skip that check on simple requests, and the companion injects the daemon's credentials server-side, so a local server with no password could have been driven by a web page. A failing request answers with an error instead of hanging the connection, and a client that disconnects mid-stream now closes the upstream request instead of leaking it.
- **Start Daemon returns the address the phone can actually reach,** rather than the daemon's own local address.
- **Changing the companion's listen settings no longer reconnects the daemon.**
- **Failures that are not real errors now show their real message** instead of a generic one, when sending a message and when loading an attachment.

## [0.6.43] - 2026-09-01

### Fixed

- **Companion drawer polish:** start and stop buttons instead of a checkbox, one save that applies every bind and sign-in field, cross-origin settings moved into an advanced section, and a clearer message when a window needs reloading after an update.

## [0.6.42] - 2026-09-01

### Added

- **A companion drawer inside the extension, instead of a settings page.** It has an enable toggle, the host, port, username and password, cross-origin settings, the live address with copy and restart actions, and the app link.

## [0.6.41] - 2026-09-01

### Changed

- **The companion's default port is now 12421,** so it no longer collides with the daemon's own default port.

## [0.6.40] - 2026-09-01

### Fixed

- **The companion server entry moved from the title bar into the overflow menu,** alongside the other drawers, and the settings command can now open a filtered view.

## [0.6.39] - 2026-09-01

### Added

- **A companion server owned by the extension.** It serves a stable address with its own sign-in, so remote clients and the phone app reach the daemon through one predictable address, with events streamed through the same route the interface uses rather than by polling. Binding to all interfaces without a password is refused. Commands start the companion, show its address and restart it, and the phone can start the daemon too.
- **A date range on the usage drawer,** with a start and end date and a time zone.

### Changed

- The companion starts with the extension and restarts when its settings change, with the first window winning if another already holds the port.

## [0.6.38] - 2026-08-31

### Fixed

- **The background service starts silently on Windows.** Spawning it no longer flashes a console window: the launcher prefers a sibling executable or a direct script invocation over a command shell, and the fallback creates the process with no window.
- **The model manager's filter is themed and its hide and show buttons work on the filtered list,** where the provider toggle previously evaluated only the visible slice and could show the wrong label.

### Changed

- The README's documented pin and its stated defaults were corrected to match the shipped behaviour.

## [0.6.37] - 2026-08-29

### Added

- **The inbox gains terminal parity:** an edit action on a queued item re-queues it after loading the prompt into the composer, attachments on a queued item appear as chips in the drawer and as ghost text, and the header shows a steer or queue badge.

## [0.6.36] - 2026-08-28

### Fixed

- **The subagent view is pinned to its newest entry at the bottom.**
- **The bottom strip is grouped and ephemeral,** like the terminal interface: subagents are grouped by agent with a count and a "more" line, the strip hides itself when there are none, and a finished batch lingers briefly before it disappears.

## [0.6.35] - 2026-08-28

### Changed

- **Auto-start is now opt-in.** `opencode2.server.autoStart` defaults to off, and the explicit start and restart actions still start a fresh service even when it is off. Waiting for discovery is more patient, and starting the service checks the exit code and keeps its error output.

### Fixed

- **Sessions show as busy again after a window reload,** by reading the server's active sessions on reconnect.
- **The branch chip is scoped to the composer's folder** and its comparison opens in a read-only view instead of an unsaved document.

## [0.6.34] - 2026-08-28

### Added

- **The usage drawer can scope its numbers** to everything, to the current project, or to the current session.

### Fixed

- **The per-model breakdown counts only models that actually used tokens,** so models that were never used no longer appear.

## [0.6.32] - 2026-08-28

### Fixed

- **The plan and build accent no longer flickers** on your own messages after a server refresh.

## [0.6.31] - 2026-08-28

### Added

- **Session awareness:** unread dots driven by the server's idle and viewed state, and a running indicator that reflects sessions active in any window.
- **Automatic session titles, opt-in,** which generate and apply a title when a session gets going, while never overwriting a title you set by hand.
- **A usage and statistics drawer:** totals for tokens, cost, streak and active days, a 42-day activity chart, tool reliability, and spend by model.
- **A working-tree badge on the branch chip,** showing how many lines have been added and removed in the current folder.

## [0.6.30] - 2026-08-28

### Added

- **The usage and statistics drawer appears,** reading token and cost totals from the server and handling the different shapes older servers send.

## [0.6.28] - 2026-08-27

### Fixed

- **Only newly tagged messages get the plan or build accent,** so historic messages that were sent before the feature existed stay plain, and the send arrow was resized.

## [0.6.27] - 2026-08-27

### Added

- **File mentions are scoped to the working folder,** and external links open in your browser.

### Fixed

- Your own messages carry a subtle accent border that follows the active plan or build mode, and reasoning text is italic and muted.

## [0.6.25] - 2026-08-27

### Changed

- **Auto-acknowledged permissions render as plain text** rather than an interactive card, so only genuinely interactive asks keep allow and deny buttons.

### Fixed

- **Replies lost during a reconnect are re-sent** instead of being silently dropped.

## [0.6.24] - 2026-08-27

### Changed

- **The question tool renders as plain text** with lettered options, because the interactive card could get stuck showing that it was running.

## [0.6.23] - 2026-08-27

### Fixed

- The question tool's availability is detected from the server instead of being controlled by a setting, and the setting that used to disable questions is removed.

## [0.6.22] - 2026-08-27

### Fixed

- **Answering a question that the server cannot accept now says so** instead of hanging on a silent fallback.

## [0.6.21] - 2026-08-26

### Fixed

- **A compaction that drops the model no longer wedges the session.** The extension now recovers once per session, within 30 seconds of the compaction, by switching back to a working model and resending.

## [0.6.19] - 2026-08-26

### Added

- **Folder access is confirmed even in auto-allow mode,** with a per-session "Allow for session" button, and permission cards render even when no session is active.
- **Message actions:** copy, regenerate, and load a message back into the composer for editing.
- **Completed tool cards collapse automatically,** and a watchdog recovers a question that the server never resolves.

## [0.6.18] - 2026-08-26

### Fixed

- **A server that has no question route is reported clearly** rather than hanging, after confirming that no published server version offers one.

## [0.6.15 - 0.6.17] - 2026-08-26

### Added

- **Batched question answers,** with a continue counter showing how many have been answered, and a collapsible list for a batch. The question list now merges the folder and session views, and pasted system reminders are filtered out of the transcript.

## [0.6.10 - 0.6.14] - 2026-08-26

### Fixed

- **Pasted system reminders are hidden** from the transcript, the busy glow moved to the send button, steering and queueing behave the way their labels say, queued follow-ups appear as ghost bubbles, and a compaction shows a pill in the feed.

## [0.6.9] - 2026-08-26

### Added

- **Plan-mode messages are no longer duplicated,** the whole interface carries a mode tint, a session is created lazily on your first send rather than on open, and a start button appears when no instance is running. Support was added for Windows, where the service is hidden, and Linux.

## [0.6.7] - 2026-08-26

### Fixed

- **New sessions carry a validated model.** A fresh session used to fail silently, persisting nothing, because of provider data policy, and now binds a validated model with a free fallback.
- **A diff is shown for review before it is applied,** in the editor's own comparison view.
- **A visualizer for the code execution tool,** with a per-server toggle.
- **A subagent inspector** that lists child sessions and their progress.
- **A plan checklist** that renders the agent's implementation plan.
- **A reconnect banner** offering a restart, and the last session is restored when you come back.

## [0.3.37] - 2026-08-25

_No user-facing changes._
