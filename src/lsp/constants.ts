export const DEFAULT_MAX_REFERENCES = 200;
export const DEFAULT_MAX_SYMBOLS = 200;
export const DEFAULT_MAX_DIAGNOSTICS = 200;
export const DEFAULT_MAX_DIRECTORY_FILES = 50;

// Default timeouts — override per-server via `.pi/lsp-client.json` or
// `~/.pi/lsp-client.json` (`requestTimeoutMs` / `initTimeoutMs` fields), since
// some servers (e.g. kotlin-language-server on a multi-module Gradle project)
// take far longer than others to answer `initialize`.
export const REQUEST_TIMEOUT_MS = 15_000;
/** Call-hierarchy requests: tsserver's first one in a session loads every project (20-30s observed). */
export const CALL_HIERARCHY_TIMEOUT_MS = 90_000;
/** The request that makes tsserver load the configured project: 20-40 s observed on a small project. */
export const PROJECT_LOAD_TIMEOUT_MS = 180_000;
export const INIT_TIMEOUT_MS = 60_000;
export const IDLE_TIMEOUT_MS = 5 * 60_000;
export const REAPER_INTERVAL_MS = 60_000;
export const STOP_HARD_KILL_TIMEOUT_MS = 5_000;
export const STOP_SIGKILL_GRACE_MS = 1_000;
