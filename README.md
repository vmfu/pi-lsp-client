# pi-lsp-client (vmfu fork)

Language Server Protocol tools for the [pi coding agent](https://pi.dev): a shared server pool with refCount lifecycle, a `/lsp` inspector, and **name-based** symbol tools built for how an LLM reads code.

Forked from [code-yeongyu/pi-lsp-client](https://github.com/code-yeongyu/pi-lsp-client) (MIT). `main` is upstream `main` plus the changes below; `git fetch upstream && git merge upstream/main` brings in new upstream commits.

## What this fork adds

| Tool | Why |
|---|---|
| `lsp_symbol` | Resolve a symbol **by name**: definition and every reference. Grep candidates are validated with `prepareRename` (comments and strings are dropped), grouped by definition, references are fetched once per symbol. |
| `lsp_callers` | Call hierarchy by name: who calls it, what it calls. `node_modules` noise is left out. |

And the fixes that make the upstream tools correct on tsserver:

- **Project load.** tsserver answers references, symbols and diagnostics from an inferred project (open files only, default compiler options) until the configured project has loaded. The client now forces that load once per session, so results cover the whole project.
- **Diagnostics on Windows.** Pushed diagnostics were keyed by the server's `file:///f%3A/...` spelling while the client looked up `file:///F:/...`; they are keyed by canonical path now. Post-edit diagnostics work.
- **Faster.** No 1 s wait after `didOpen`; a directory scan takes seconds instead of 1.5 s per file. The first request in a session still waits ~30 s while tsserver loads the project, shown as progress.
- Position-based tools are `codemode`-exposed (callable from scripts, not declared to the model); the name-based tools are declared.

## Install (pi)

```bash
git clone https://github.com/vmfu/pi-lsp-client ~/.pi/agent/extensions/pi-lsp-client
cd ~/.pi/agent/extensions/pi-lsp-client && npm install --omit=dev
```

Restart pi or run `/reload`. Needs Node >= 22.19 at runtime (pi's bundled node qualifies) and an installed server, for example `npm i -g typescript-language-server typescript`.

## Development

`npm install`, then run the checks with Node >= 22.19: `npx tsgo --noEmit`, `npx biome check .`, `npm test`, `npm run test:integration` (real typescript-language-server on a fixture project). `scripts/smoke-load.mjs` loads the extension through pi's resource loader without a model call; `scripts/probe-*.mjs` speak raw JSON-RPC to a server for debugging.

The full tool reference and lifecycle notes follow in the upstream README.

---

## Upstream README

Language Server Protocol integration for the [pi coding agent](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent). Faithful port of the LSP tool stack from [oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent), with shared server pool, refCount lifecycle, idle reaping, typed crash retry, and a `/lsp` inspector.

## Origin

This package is a port of the LSP tools originally written for [oh-my-openagent (omo)](https://github.com/code-yeongyu/oh-my-openagent) by Yeongyu Kim ([@code-yeongyu](https://github.com/code-yeongyu)). The omo source for the tools lives at `src/tools/lsp/` in that repository.

The same author re-licensed the ported source under MIT for distribution in the pi-coding-agent ecosystem. omo itself remains under SUL-1.0; this package's MIT scope covers only the code that ships in this repository. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

## Quick Demo

```text
> Show me the type errors in src/foo.ts.

[lsp_diagnostics] src/foo.ts
E:2 W:1 • 1 file
  E 14:5  Type 'string' is not assignable to type 'number'.
  E 27:1  Cannot find name 'unknownVar'.
  W  9:3  'helper' is declared but its value is never read.
```

```text
> Rename `oldFoo` to `newFoo` everywhere.

[lsp_prepare_rename] src/lib.ts:42:7
Rename available at 42:7-42:13 (current: "oldFoo")

[lsp_rename] src/lib.ts:42:7 → "newFoo"
✓ Applied 7 edits to 4 files
  - src/lib.ts
  - src/cli.ts
  - src/main.ts
  - test/lib.test.ts
```

## Installation

The package targets the [`pi`](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent) coding agent. Pi loads extensions from `~/.pi/agent/extensions/`, project `.pi/extensions/`, or via the `--extension` / `-e` CLI flag.

Pick whichever route fits:

```bash
# 1. From npm (once published)
pi install npm:pi-lsp-client

# 2. From git (once the repository is pushed)
pi install git:github.com/code-yeongyu/pi-lsp-client

# 3. Manual placement (always works)
git clone https://github.com/code-yeongyu/pi-lsp-client ~/.pi/agent/extensions/pi-lsp-client
cd ~/.pi/agent/extensions/pi-lsp-client && npm install

# 4. Dev / one-shot test
pi -e /path/to/pi-lsp-client/src/index.ts
```

After installation, restart pi (or run `/reload` inside an interactive session). All eight tools register automatically and become callable by the LLM.

## Tools

The two **name-based** tools are declared to the model; the six position-based tools are registered with `exposure: "codemode"` (callable from codemode scripts, listed under the `lsp` namespace, not declared). See [Local fork notes](#local-fork-notes).

### `lsp_symbol`

Resolve a symbol by **name** instead of line/column: where it is defined and every reference, validated by the language server. This is the tool to reach for instead of grep when you need all usages of a function, class, variable or property.

| Parameter | Type | Description |
| --- | --- | --- |
| `name` | `string` (required) | e.g. `handleRequest`; dotted names like `client.query` prefer occurrences written that way |
| `filePath` | `string` (optional) | Restricts resolution to identifiers in that file. Strongly recommended for common names (`result`, `err`, `handler`) |
| `language` | `string` (optional) | Server id when `filePath` is omitted (`typescript`, `pyright`…). Default: inferred from the project manifest (`package.json` → typescript, `Cargo.toml` → rust…) |
| `root` | `string` (optional) | Project directory to search under. Default: the current working directory; pass it to inspect another project |
| `include` | `both` \| `definition` \| `references` | Default `both` |
| `maxCandidates` / `maxSymbols` | `number` | grep candidates validated with LSP (40) / distinct same-named symbols reported (5) |

How it works: ripgrep word-boundary candidates (Node walker fallback) → `textDocument/prepareRename` discards comments and string literals → candidates are grouped by the definition they resolve to → `textDocument/references` once per distinct symbol. The text output lists the definition, the number of references per file and up to 50 `path:line:col` locations; the full structure is in `details.symbols[]` for codemode scripts.

Before resolving, the client makes tsserver load the configured project (`ensureProjectLoaded`, see [Local fork notes](#local-fork-notes)). Without it, references and symbols only cover open files and diagnostics use default compiler options. The first such request in a server session takes 20-40 s on a small project (the same load VS Code waits for); every later request is fast.

```
Symbol "handleRequest": 1 distinct symbol (4 validated positions of 4 candidates)
#1 definition src/server.ts:5:16
   references: 4 in 2 files — src/server.ts ×2, src/caller.ts ×2
   - src/server.ts:5:16
   - src/server.ts:16:52
   - src/caller.ts:2:24
   - src/caller.ts:4:9
```

### `lsp_callers`

Call hierarchy by **name**: who calls a function/method (incoming) and what it calls (outgoing). Use it before changing a signature, or to understand how code flows through a project.

| Parameter | Type | Description |
| --- | --- | --- |
| `name` | `string` (required) | Function or method name |
| `filePath`, `language`, `root` | optional | Same meaning as for `lsp_symbol` |
| `direction` | `incoming` \| `outgoing` \| `both` | Default `incoming` |

```
handleRequest (src/server.ts:5:16)
← 2 callers
  runServer           src/caller.ts:4:9
  handler             src/server.ts:16:24
→ 1 callee
  readBody            src/server.ts:5:29
```

The first call-hierarchy request in a server session is slow: tsserver loads every project (20-30 s observed on Windows), later requests answer in milliseconds. These requests use a 90 s timeout instead of the 15 s default, and the tool reports progress through `onUpdate`. Calls into `node_modules` (type-library noise such as `Array.prototype.map`) are left out and counted in `details.externalCalls`.

### `lsp_diagnostics`

Errors, warnings, and hints from the language server BEFORE running build. Works for both single files and directories (extension auto-detected).

| Parameter | Type | Description |
|-----------|------|-------------|
| `filePath` | `string` (required) | File or directory path. |
| `severity` | `"error" \| "warning" \| "information" \| "hint" \| "all"` (optional) | Filter by severity. Default `all`. |

### `lsp_goto_definition`

Jump to the definition of the symbol at a given position.

| Parameter | Type | Description |
|-----------|------|-------------|
| `filePath` | `string` (required) | Source file. |
| `line` | `number` (required) | 1-based line number. |
| `character` | `number` (required) | 0-based column. |

### `lsp_find_references`

Find all usages of the symbol at a given position across the entire workspace.

| Parameter | Type | Description |
|-----------|------|-------------|
| `filePath` | `string` (required) | Source file. |
| `line` | `number` (required) | 1-based line number. |
| `character` | `number` (required) | 0-based column. |
| `includeDeclaration` | `boolean` (optional) | Include the declaration itself. Default `true`. |

### `lsp_symbols`

Document outline (`scope: "document"`) or workspace-wide symbol search (`scope: "workspace"`, requires `query`).

| Parameter | Type | Description |
|-----------|------|-------------|
| `filePath` | `string` (required) | Source file (used as LSP context). |
| `scope` | `"document" \| "workspace"` (required) | Outline vs search. |
| `query` | `string` (optional) | Symbol name (required for workspace scope). |
| `limit` | `number` (optional) | Max results. Default 200. |

### `lsp_prepare_rename`

Validate that a rename is possible at a given position. Always run this before `lsp_rename`.

| Parameter | Type | Description |
|-----------|------|-------------|
| `filePath` | `string` (required) | Source file. |
| `line` | `number` (required) | 1-based line number. |
| `character` | `number` (required) | 0-based column. |

### `lsp_rename`

Apply a rename across the workspace. Mutates files. Runs `executionMode: "sequential"` so it never races other mutating tools.

| Parameter | Type | Description |
|-----------|------|-------------|
| `filePath` | `string` (required) | Source file. |
| `line` | `number` (required) | 1-based line number. |
| `character` | `number` (required) | 0-based column. |
| `newName` | `string` (required) | New symbol name. |

## Commands

### `/lsp`

Interactive inspector for the active server pool. Shows server id, root, refCount, pendingWaiters, lastUsedAt, isInitializing, alive, and command. Press `Escape` or `Ctrl-C` to close. In non-interactive mode (no TUI), prints a one-line summary instead.

### `/lsp status`

One-line summary of which servers are installed (no full inspector).

### `/lsp install <serverId>`

Run the documented install recipe for `<serverId>` (whitelisted in `AUTO_INSTALLABLE_SERVERS`). Status footer shows `Installing <id>...` while the install runs. On success, notifies; on failure, shows the install command's stderr tail.

If `<serverId>` is not in the auto-installable whitelist, the command surfaces the manual install hint from `LSP_INSTALL_HINTS` instead of running anything.

### `/lsp warmup <serverId>`

Spawn and initialize an installed server in the current working directory without waiting for any tool call. Useful before a long batch of LSP-driven work to amortize first-call latency.

## Built-in Servers

40+ language servers from omo's `BUILTIN_SERVERS`, including TypeScript (`typescript-language-server`), Python (`pyright`, `basedpyright`, `ruff`, `ty`), Go (`gopls`), Rust (`rust-analyzer`), C/C++ (`clangd`), Ruby (`ruby-lsp`), Bash (`bash-language-server`), YAML (`yaml-language-server`), Lua, Java, PHP, Dart, Swift, Kotlin, Zig, Nix, Haskell, Elixir, OCaml, Terraform, and more.

Each server has an `installed` check (PATH probe + extension probing) and an install hint (`LSP_INSTALL_HINTS`). A subset is auto-installable via `/lsp install <id>` (`AUTO_INSTALLABLE_SERVERS`).

Rust is manual-only: `/lsp install rust` prints the `rust-analyzer` install hint instead of running `rustup`. If `rust-analyzer` exits while loading `rust-src`, repair the active toolchain with `rustup component remove rust-src` and `rustup component add rust-src`, then warm up Rust again.

## Custom Servers / Configuration

Add custom servers by creating either:

- `.pi/lsp-client.json` (project-local, takes priority)
- `~/.pi/lsp-client.json` (user-global)

```json
{
  "lsp": {
    "my-server": {
      "command": ["my-lsp", "--stdio"],
      "extensions": [".myext"],
      "priority": 100,
      "env": { "MY_LSP_LOG": "1" }
    },
    "biome": {
      "disabled": true
    },
    "kotlin-language-server": {
      "command": ["kotlin-language-server"],
      "extensions": [".kt", ".kts"],
      "requestTimeoutMs": 90000,
      "initTimeoutMs": 90000
    }
  }
}
```

`disabled: true` removes a builtin server from resolution. Project config wins over user config. Builtins are the lowest priority (only used when no project/user override exists).

`requestTimeoutMs` and `initTimeoutMs` override the global `REQUEST_TIMEOUT_MS` / `INIT_TIMEOUT_MS` defaults (15s / 60s) for that one server only. Values must be positive numbers of milliseconds; anything else is ignored and the default applies. The config file is parsed as plain JSON, so comments are not allowed. Useful for servers whose `initialize` handshake does real project analysis (e.g. `kotlin-language-server` importing a large Gradle multi-module project) and routinely exceeds the defaults on some workspaces but not others.

## Lifecycle

- **Lazy spawn.** Servers spawn on first tool call for a matching extension. No eager warmup of the entire registry.
- **Refcount.** Each `withLspClient(...)` call increments refCount on entry and decrements in `finally`. Idle reaping fires only when refCount hits zero AND lastUsedAt is older than the idle timeout.
- **Idle timeout: 5 minutes.** Idle clients are stopped and removed from the pool.
- **Init timeout: 60 seconds by default, overridable per-server.** A pending init older than the effective timeout is reaped, even if other callers are waiting on it. Set `initTimeoutMs` on a server entry in `.pi/lsp-client.json` to raise (or lower) this for that server only — see [Custom Servers / Configuration](#custom-servers--configuration).
- **Abort-aware acquisition.** `getClient(root, server, signal?)` participates in tool cancellation. If the signal aborts before init resolves, the caller is removed from the waiter list; if no callers remain, the initializing client is stopped and removed.
- **Crash retry.** When the JSON-RPC transport throws `LspConnectionClosedError` or `LspProcessExitedError` mid-call, the wrapper evicts the dead client and retries exactly once for idempotent read tools (`diagnostics`, `goto_definition`, `find_references`, `symbols`, `prepare_rename`). Mutating tools (`rename`) are never retried.
- **Session shutdown is the primary cleanup boundary.** `pi.on("session_shutdown", ...)` calls `disposeDefaultLspManager()` (stops all clients, clears the reaper interval, unregisters the process exit fallback) and clears `pi-lsp` status/widget keys.
- **No raw signal handlers.** No `SIGINT`/`SIGTERM` listeners — those would fight pi's TUI shutdown. Just `process.once("exit", ...)` as a sync fallback for unexpected exits, and the disposer is called from `session_shutdown` so the listener count never grows across `/reload`.

## Cross-Platform Notes

- Subprocess spawning uses `node:child_process.spawn` everywhere. On Windows the spawn helper enables `shell: true` and includes platform-specific path probing (`PATHEXT`, `Path` casing).
- The transport uses `vscode-jsonrpc/node` directly with the spawned process's `stdin`/`stdout` streams. No Bun-specific Web stream adapter.

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| "LSP server '<id>' is configured but NOT INSTALLED." | Run `/lsp install <id>` if the server is in the auto-installable whitelist, otherwise install it manually using the displayed hint. |
| "No LSP server configured for extension: .ext" | Add a custom entry in `.pi/lsp-client.json` (see [Custom Servers](#custom-servers--configuration)). |
| `rust-analyzer` exited while loading `rust-src` | Run `rustup component remove rust-src` and `rustup component add rust-src` for the active toolchain, then retry the LSP tool or `/lsp warmup rust`. |
| `lsp_rename` did not retry after a server crash | This is by design. Mutating tools never auto-retry to avoid double-applying edits. Re-issue the rename manually. |
| Footer status stuck after `/reload` | File a bug. The `session_shutdown` handler clears `pi-lsp` status/widget keys. If they persist, the cleanup boundary was bypassed. |
| Stale LSP child after `/reload` | Run `/lsp` to inspect the current snapshot. If `getSnapshot()` is empty but a child process is still alive, file a bug — `stopAll()` should have killed it. |

## Development

```bash
git clone https://github.com/code-yeongyu/pi-lsp-client
cd pi-lsp-client
bun install            # install dev dependencies (Bun 1.4.4, bun.lock)
bun run test           # run vitest (tests execute on Node)
bun run typecheck      # strict tsgo --noEmit
bun run check          # tsgo + biome
pi -e ./src/index.ts   # smoke-test inside a real pi session
```

Bun is the dev and CI toolchain; the extension runtime stays Node-only. `package-lock.json` is kept in sync so `npm ci && npm test` also works (CI runs it as an npm-consumer job). Requires Node >= 22.19.0 (pi's dependencies use `zlib` APIs missing from 22.12).

`npm run test:integration` runs the integration tests in `test/integration/` against the real `typescript-language-server` on a fixture project (skipped when the server is not installed). `scripts/probe-ts-server.mjs` speaks raw JSON-RPC to a server for debugging (`scripts/probe-project-load.mjs` and `scripts/probe-diagnostics-load.mjs` reproduce the project-load and URI-key findings above).

The test suite uses vitest. Test descriptions follow `#given .. #when .. #then` style; bodies use plain `// given / // when / // then` comments. No `any`, no enums.

## Local fork notes

This copy lives in `<agent-dir>/extensions/pi-lsp-client` (branch `local`) and tracks upstream (`origin/main`) so it can be merged with `git merge origin/main`. Differences from upstream:

- **`lsp_symbol` and `lsp_callers`** — name-based symbol resolution and call hierarchy (see above). Implementation in `src/lsp/symbol-search.ts`, `src/lsp/tools/symbol.ts`, `src/lsp/tools/call-hierarchy.ts`.
- **Tool exposure.** Position-based tools are registered with `exposure: "codemode"` and the namespace `lsp`, so they do not spend prompt budget; scripts find them with `searchTools("lsp")`. The name-based tools stay declared.
- **`openFile(path)`** no longer waits after `didOpen`; only diagnostics wait (500 ms) for pushed results, and only when the server does not support pull.
- **`ensureProjectLoaded(path)`** sends one `textDocument/typeDefinition` per client. tsserver answers references, symbols and diagnostics from an *inferred* project (open files only, default compiler options) until the configured project has loaded, and only a few requests wait for that load. Called before symbol resolution and before diagnostics.
- **Canonical diagnostic keys.** typescript-language-server on Windows reports `file:///f%3A/PI/x.ts` for a document opened as `file:///F:/PI/x.ts`; pushed diagnostics are now keyed by resolved path, so they are found.
- **`sendRequest(method, params, timeoutMs?)`** accepts a per-request timeout override; call-hierarchy requests use `CALL_HIERARCHY_TIMEOUT_MS`, the project load uses `PROJECT_LOAD_TIMEOUT_MS`.
- **`Type` is imported from `typebox`** (pi ≥ 1.7 maps the host copy), peer dependency declared accordingly.
- **Windows-friendly tests.** Line endings are forced to LF (`.gitattributes`), formatter tests build platform-agnostic file URIs, and the suite must run on Node ≥ 22.19 (use pi's bundled node if the system Node is older).

## License

[MIT](LICENSE). See [NOTICE](NOTICE) for re-license disclosure relative to omo.

## Related

- [senpi](https://github.com/code-yeongyu/senpi) — the fork/runtime these extensions are extracted from.
- [Ultraworkers Discord](https://discord.gg/PUwSMR9XNk) — community link from the senpi README.
- [Dori](https://sisyphuslabs.ai) — the product powered by senpi under the hood.

## Acknowledgements

- **Yeongyu Kim** ([@code-yeongyu](https://github.com/code-yeongyu)) — author of the original LSP tools in [oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent), and of this pi port.
- **Mario Zechner** ([@badlogic](https://github.com/badlogic)) — author of [pi-mono](https://github.com/badlogic/pi-mono) and the pi-coding-agent extension API this package targets.
- **Microsoft** — author of the [vscode-jsonrpc](https://github.com/microsoft/vscode-languageserver-node) transport library used here.
