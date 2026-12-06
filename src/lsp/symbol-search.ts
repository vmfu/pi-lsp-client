import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import type { Readable } from "node:stream";
import type { LspClient } from "./client.js";
import { formatServerLookupError } from "./client-wrapper.js";
import { getMergedServers, type ServerWithSource } from "./config-loader.js";
import { uriToPath } from "./formatters.js";
import { LSP_INSTALL_HINTS } from "./server-definitions.js";
import { isServerInstalled } from "./server-installation.js";
import { findServerForExtension, getAllServers } from "./server-resolution.js";
import type { Location, LocationLink, PrepareRenameDefaultBehavior, PrepareRenameResult, Range } from "./types.js";

/**
 * Name-based symbol resolution for agents.
 *
 * Language models know the *name* of a symbol, not its line/column. This module
 * mirrors Crush's resolveSymbol pipeline: grep word-boundary candidates, then let
 * the language server validate each candidate (comments and string literals are
 * rejected by prepareRename), group candidates by the definition they resolve to,
 * and fetch references once per distinct symbol.
 */

export interface IdentifierCandidate {
	filePath: string;
	/** 1-based line. */
	line: number;
	/** 0-based column. */
	character: number;
	/** Higher is more likely to be the symbol the caller means. */
	score: number;
}

export interface ResolvedSymbol {
	definitionKey: string;
	definitions: Location[];
	/** Highest-scoring validated position; use it for follow-up LSP requests. */
	representative: IdentifierCandidate;
	positions: IdentifierCandidate[];
	/** null when references were not requested. */
	references: Location[] | null;
}

/** Structural subset of LspClient used by the resolver, so it can be unit tested with a stub. */
export interface SymbolClient {
	openFile(filePath: string): Promise<void>;
	/** Makes project-wide answers complete on tsserver (see LspClient.ensureProjectLoaded). */
	ensureProjectLoaded(filePath: string): Promise<void>;
	/** Re-syncs opened documents that changed on disk since their last sync. */
	refreshOpenFiles(): Promise<void>;
	prepareRename(
		filePath: string,
		line: number,
		character: number,
	): Promise<PrepareRenameResult | PrepareRenameDefaultBehavior | Range | null>;
	definition(
		filePath: string,
		line: number,
		character: number,
	): Promise<Location | LocationLink | Array<Location | LocationLink> | null>;
	references(filePath: string, line: number, character: number, includeDeclaration?: boolean): Promise<Location[]>;
}

export type SymbolSearchPlan =
	| {
			status: "ok";
			/** File whose extension selects the language server; null until a candidate exists. */
			anchor: string | null;
			extensions: string[];
			filePathHint: string | null;
			serverId: string;
	  }
	| {
			status: "error";
			message: string;
			errorKind: "missing_dependency" | "not_configured" | "unknown_server" | "file_not_found";
	  };

export interface CollectOptions {
	root: string;
	identifier: string;
	qualifier: string | null;
	extensions: string[];
	filePathHint?: string;
	signal?: AbortSignal;
}

export interface ResolveOptions {
	maxCandidates?: number;
	maxSymbols?: number;
	includeReferences?: boolean;
	signal?: AbortSignal;
}

export interface Position {
	filePath: string;
	/** 1-based line. */
	line: number;
	character: number;
}

export type SymbolSearchPlanOk = Extract<SymbolSearchPlan, { status: "ok" }>;

/**
 * Collects candidates for a plan. When the hinted file does not contain the identifier,
 * falls back to a project-wide search and reports `hintMissed`.
 */
export async function collectForPlan(
	root: string,
	plan: SymbolSearchPlanOk,
	name: string,
	signal: AbortSignal | undefined,
): Promise<{ candidates: IdentifierCandidate[]; truncated: boolean; hintMissed: boolean; hinted: boolean }> {
	const { identifier, qualifier } = splitQualifiedName(name);
	const abort = signal === undefined ? {} : { signal };
	const hint = plan.filePathHint;
	const options: CollectOptions = { root, identifier, qualifier, extensions: plan.extensions, ...abort };

	if (hint === null) {
		const collected = await collectFrom(options, root);
		return {
			candidates: buildCandidates(collected.hits, options),
			truncated: collected.truncated,
			hintMissed: false,
			hinted: false,
		};
	}

	// The hint file may live outside `root`: search it directly, widen only if it has no occurrence.
	const scoped = await collectFrom(options, hint);
	const scopedCandidates = buildCandidates(scoped.hits, options);
	if (scopedCandidates.length > 0) {
		return { candidates: scopedCandidates, truncated: scoped.truncated, hintMissed: false, hinted: true };
	}

	const widened = await collectFrom(options, root);
	return {
		candidates: buildCandidates(widened.hits, options),
		truncated: widened.truncated,
		hintMissed: true,
		hinted: true,
	};
}

const SKIP_DIRS = new Set([
	"node_modules",
	".git",
	"dist",
	"build",
	"out",
	"coverage",
	".next",
	".cache",
	".turbo",
	".venv",
	"target",
]);
const MAX_FALLBACK_FILES = 20000;
const MAX_FALLBACK_HITS = 5000;
const MAX_RG_BUFFER_CHARS = 16_000_000;
const LSP_CONCURRENCY = 8;
const UNRESOLVED_KEY = "@unresolved";

interface LineHit {
	filePath: string;
	line: number;
	lineText: string;
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

export function splitQualifiedName(name: string): { identifier: string; qualifier: string | null } {
	const parts = name.split(".").filter((part) => part.length > 0);
	const identifier = parts.at(-1) ?? name;
	const qualifier = parts.length > 1 ? parts.slice(0, -1).join(".") : null;
	return { identifier, qualifier };
}

export function isValidIdentifier(identifier: string): boolean {
	return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(identifier);
}

export function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 0-based offsets of whole-identifier occurrences on a line (ASCII identifier rules, $ allowed). */
export function findIdentifierOffsets(lineText: string, identifier: string): number[] {
	const pattern = new RegExp(`(?<![\\w$])${escapeRegExp(identifier)}(?![\\w$])`, "g");
	const offsets: number[] = [];
	for (const match of lineText.matchAll(pattern)) {
		if (match.index !== undefined) offsets.push(match.index);
	}
	return offsets;
}

export function scoreCandidate(lineText: string, identifier: string, qualifier: string | null): number {
	let score = 0;
	if (qualifier !== null && lineText.includes(`${qualifier}.`)) score += 10;
	const declaration = new RegExp(
		`(?:function\\*?|class|interface|type|enum|const|let|var|def|fn|struct|impl|mod)\\s+${escapeRegExp(identifier)}(?![\\w$])`,
	);
	if (declaration.test(lineText)) score += 3;
	return score;
}

// ---------------------------------------------------------------------------
// Search planning
// ---------------------------------------------------------------------------

const MANIFEST_SERVERS: Array<{ files: string[]; servers: string[] }> = [
	{ files: ["deno.json", "deno.jsonc"], servers: ["deno"] },
	{ files: ["package.json", "tsconfig.json"], servers: ["typescript"] },
	{ files: ["pyproject.toml", "requirements.txt", "setup.py", "Pipfile"], servers: ["pyright", "basedpyright"] },
	{ files: ["Cargo.toml"], servers: ["rust"] },
	{ files: ["go.mod"], servers: ["gopls"] },
	{ files: ["pom.xml", "build.gradle", "build.gradle.kts"], servers: ["jdtls"] },
	{ files: ["Gemfile"], servers: ["ruby-lsp", "solargraph"] },
	{ files: ["mix.exs"], servers: ["elixir-ls"] },
	{ files: ["composer.json"], servers: ["intelephense", "php"] },
	{ files: ["CMakeLists.txt", "compile_commands.json", "Makefile"], servers: ["clangd"] },
];

export function inferServerForRoot(
	root: string,
	servers: ServerWithSource[] = getMergedServers(),
): ServerWithSource | null {
	for (const { files, servers: candidates } of MANIFEST_SERVERS) {
		if (!files.some((file) => existsSync(join(root, file)))) continue;
		const match = servers.find((server) => candidates.includes(server.id) && isServerInstalled(server.command));
		if (match) return match;
	}
	return null;
}

export function planSymbolSearch(
	cwd: string,
	filePath: string | undefined,
	language: string | undefined,
): SymbolSearchPlan {
	if (filePath) {
		const absPath = resolve(filePath);
		if (!existsSync(absPath)) {
			return { status: "error", message: `File not found: ${absPath}`, errorKind: "file_not_found" };
		}
		const lookup = findServerForExtension(extname(absPath));
		if (lookup.status !== "found") {
			return {
				status: "error",
				message: formatServerLookupError(lookup),
				errorKind: lookup.status === "not_installed" ? "missing_dependency" : "not_configured",
			};
		}
		return {
			status: "ok",
			anchor: absPath,
			extensions: lookup.server.extensions,
			filePathHint: absPath,
			serverId: lookup.server.id,
		};
	}

	const servers = getMergedServers();
	if (language) {
		const server = servers.find((candidate) => candidate.id === language);
		if (!server) {
			const installed = getAllServers()
				.filter((candidate) => candidate.installed)
				.map((candidate) => candidate.id);
			return {
				status: "error",
				message: `Unknown LSP server id "${language}". Installed servers: ${installed.join(", ") || "none"}`,
				errorKind: "unknown_server",
			};
		}
		if (!isServerInstalled(server.command)) {
			const hint =
				LSP_INSTALL_HINTS[server.id] ?? `Install '${server.command[0] ?? server.id}' and ensure it is on PATH`;
			return {
				status: "error",
				message: [
					`LSP server '${server.id}' is configured but NOT INSTALLED.`,
					"",
					"To install:",
					`  ${hint}`,
				].join("\n"),
				errorKind: "missing_dependency",
			};
		}
		return { status: "ok", anchor: null, extensions: server.extensions, filePathHint: null, serverId: server.id };
	}

	const inferred = inferServerForRoot(cwd, servers);
	if (inferred) {
		return { status: "ok", anchor: null, extensions: inferred.extensions, filePathHint: null, serverId: inferred.id };
	}

	const installed = servers.filter((server) => isServerInstalled(server.command));
	const extensions = [...new Set(installed.flatMap((server) => server.extensions))];
	if (extensions.length === 0) {
		return {
			status: "error",
			message: "No installed LSP server found. Run /lsp status, then /lsp install <id>.",
			errorKind: "missing_dependency",
		};
	}
	const first = installed[0];
	return {
		status: "ok",
		anchor: null,
		extensions,
		filePathHint: null,
		serverId: first?.id ?? "unknown",
	};
}

// ---------------------------------------------------------------------------
// Candidate collection (ripgrep, with a pure-Node fallback)
// ---------------------------------------------------------------------------

interface LineHitCollector {
	hits: LineHit[];
	truncated: boolean;
}

function parseRipgrepLine(line: string, out: LineHit[]): void {
	if (line.length === 0) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null) return;
	const record = parsed as { type?: unknown; data?: unknown };
	if (record.type !== "match" || typeof record.data !== "object" || record.data === null) return;
	const data = record.data as { path?: { text?: unknown }; line_number?: unknown; lines?: { text?: unknown } };
	const path = data.path?.text;
	const lineNumber = data.line_number;
	const lineText = data.lines?.text;
	if (typeof path !== "string" || typeof lineNumber !== "number" || typeof lineText !== "string") return;
	out.push({ filePath: path, line: lineNumber, lineText: lineText.replace(/\r?\n$/, "") });
}

async function collectWithRipgrep(options: CollectOptions): Promise<LineHitCollector | null> {
	const args = [
		"--json",
		"--no-config",
		"--no-messages",
		"--fixed-strings",
		"--word-regexp",
		"--max-count",
		"200",
		"--max-filesize",
		"4M",
		"--glob",
		"!node_modules/**",
		"--glob",
		"!dist/**",
		"--glob",
		"!build/**",
	];
	for (const ext of options.extensions) {
		args.push("--glob", `*${ext}`);
	}
	args.push("--", options.identifier, options.root);

	return new Promise((resolvePromise) => {
		const collector: LineHitCollector = { hits: [], truncated: false };
		let settled = false;
		const done = (value: LineHitCollector | null): void => {
			if (settled) return;
			settled = true;
			resolvePromise(value);
		};

		let spawned: ChildProcessByStdio<null, Readable, Readable> | undefined;
		try {
			spawned = spawn("rg", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		} catch {
			done(null);
			return;
		}
		if (!spawned) {
			done(null);
			return;
		}
		const child = spawned;

		const onAbort = (): void => {
			child.kill();
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		child.once("error", () => done(null));

		let buffer = "";
		child.stdout.setEncoding("utf-8");
		child.stdout.on("data", (chunk: string) => {
			buffer += chunk;
			if (buffer.length > MAX_RG_BUFFER_CHARS) {
				collector.truncated = true;
				buffer = buffer.slice(-1024);
				return;
			}
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				parseRipgrepLine(buffer.slice(0, newline), collector.hits);
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
			}
		});
		child.stderr.resume();
		child.once("close", () => {
			options.signal?.removeEventListener("abort", onAbort);
			parseRipgrepLine(buffer, collector.hits);
			done(collector);
		});
	});
}

async function scanFile(filePath: string, options: CollectOptions, out: LineHit[]): Promise<void> {
	const text = await readFile(filePath, "utf-8");
	const lines = text.split("\n");
	for (let index = 0; index < lines.length; index++) {
		const lineText = lines[index];
		if (lineText !== undefined && lineText.includes(options.identifier)) {
			out.push({ filePath, line: index + 1, lineText: lineText.replace(/\r$/, "") });
		}
	}
}

/** Pure-Node fallback. `root` may be a directory (walked) or a single file. */
async function collectByWalking(options: CollectOptions): Promise<LineHitCollector> {
	const collector: LineHitCollector = { hits: [], truncated: false };
	const wanted = new Set(options.extensions);
	let files = 0;

	if (isFile(options.root)) {
		await scanFile(options.root, options, collector.hits);
		return collector;
	}

	const walk = async (dir: string): Promise<void> => {
		if (collector.hits.length >= MAX_FALLBACK_HITS || files >= MAX_FALLBACK_FILES || options.signal?.aborted) {
			collector.truncated = true;
			return;
		}
		const entries = await readdir(dir, { withFileTypes: true });
		for (const entry of entries) {
			if (collector.hits.length >= MAX_FALLBACK_HITS || options.signal?.aborted) break;
			if (entry.isDirectory()) {
				if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
				await walk(join(dir, entry.name));
				continue;
			}
			if (!entry.isFile() || !wanted.has(extname(entry.name))) continue;
			files++;
			await scanFile(join(dir, entry.name), options, collector.hits);
		}
	};

	await walk(options.root);
	return collector;
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** Searches one target (directory or file) with ripgrep, falling back to the Node walker. */
async function collectFrom(options: CollectOptions, target: string): Promise<LineHitCollector> {
	const scoped = { ...options, root: target };
	return (await collectWithRipgrep(scoped)) ?? (await collectByWalking(scoped));
}

/** Turns raw line hits into scored, deduplicated, best-first identifier positions. */
export function buildCandidates(hits: LineHit[], options: CollectOptions): IdentifierCandidate[] {
	if (!isValidIdentifier(options.identifier)) return [];
	const hint = options.filePathHint ? resolve(options.filePathHint) : null;
	const candidates: IdentifierCandidate[] = [];
	const seen = new Set<string>();

	for (const hit of hits) {
		const absPath = resolve(hit.filePath);
		if (hint !== null && absPath !== hint) continue;
		for (const character of findIdentifierOffsets(hit.lineText, options.identifier)) {
			const key = `${absPath}:${hit.line}:${character}`;
			if (seen.has(key)) continue;
			seen.add(key);
			candidates.push({
				filePath: absPath,
				line: hit.line,
				character,
				score: scoreCandidate(hit.lineText, options.identifier, options.qualifier),
			});
		}
	}

	return candidates.sort((a, b) => b.score - a.score);
}

export async function collectCandidates(
	options: CollectOptions,
): Promise<{ candidates: IdentifierCandidate[]; truncated: boolean }> {
	if (!isValidIdentifier(options.identifier)) return { candidates: [], truncated: false };
	const target = options.filePathHint !== undefined ? resolve(options.filePathHint) : options.root;
	const collected = await collectFrom(options, target);
	return { candidates: buildCandidates(collected.hits, options), truncated: collected.truncated };
}

// ---------------------------------------------------------------------------
// LSP validation and grouping
// ---------------------------------------------------------------------------

export function normalizeLocations(
	value: Location | LocationLink | Array<Location | LocationLink> | null | undefined,
): Location[] {
	if (value === null || value === undefined) return [];
	const items = Array.isArray(value) ? value : [value];
	return items.map((item) => ("targetUri" in item ? { uri: item.targetUri, range: item.targetSelectionRange } : item));
}

export function locationKey(location: Location): string {
	return `${location.uri}#${location.range.start.line}:${location.range.start.character}`;
}

export function dedupeLocations(locations: Location[]): Location[] {
	const seen = new Set<string>();
	const out: Location[] = [];
	for (const location of locations) {
		const key = locationKey(location);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(location);
	}
	return out;
}

/** Runs fn over items with bounded concurrency; undefined results are dropped. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R | undefined>): Promise<R[]> {
	const results = new Array<R | undefined>(items.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const index = next++;
			const item = items[index];
			if (item === undefined) return;
			results[index] = await fn(item);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
	return results.filter((result): result is R => result !== undefined);
}

function isRenameable(result: PrepareRenameResult | PrepareRenameDefaultBehavior | Range | null): boolean {
	if (result === null) return false;
	if ("defaultBehavior" in result) return result.defaultBehavior === true;
	if ("start" in result && "end" in result) return true;
	return "range" in result;
}

interface ValidatedPosition {
	candidate: IdentifierCandidate;
	definitions: Location[];
	definitionKey: string;
}

export async function resolveSymbols(
	client: SymbolClient,
	candidates: IdentifierCandidate[],
	options: ResolveOptions = {},
): Promise<ResolvedSymbol[]> {
	const maxCandidates = options.maxCandidates ?? 40;
	const maxSymbols = options.maxSymbols ?? 5;
	const limited = candidates.slice(0, maxCandidates);
	const anchor = limited[0];
	if (anchor) {
		await client.ensureProjectLoaded(anchor.filePath);
	}

	const validated = await mapLimit(
		limited,
		LSP_CONCURRENCY,
		async (candidate): Promise<ValidatedPosition | undefined> => {
			if (options.signal?.aborted) return undefined;
			try {
				await client.openFile(candidate.filePath);
				const renameable = await client.prepareRename(candidate.filePath, candidate.line, candidate.character);
				if (!isRenameable(renameable)) return undefined;
				const definitions = normalizeLocations(
					await client.definition(candidate.filePath, candidate.line, candidate.character),
				);
				const definitionKey =
					definitions.length > 0
						? definitions.map(locationKey).sort().join("|")
						: `${UNRESOLVED_KEY}:${candidate.filePath}`;
				return { candidate, definitions, definitionKey };
			} catch {
				// A position the server cannot answer for (e.g. file outside its project) is not a match.
				return undefined;
			}
		},
	);

	const groups = new Map<string, ResolvedSymbol>();
	for (const entry of validated) {
		const existing = groups.get(entry.definitionKey);
		if (existing) {
			existing.positions.push(entry.candidate);
			continue;
		}
		groups.set(entry.definitionKey, {
			definitionKey: entry.definitionKey,
			definitions: entry.definitions,
			representative: entry.candidate,
			positions: [entry.candidate],
			references: null,
		});
	}

	const symbols = [...groups.values()].sort((a, b) => b.positions.length - a.positions.length).slice(0, maxSymbols);

	if (options.includeReferences) {
		await client.refreshOpenFiles();
		await Promise.all(
			symbols.map(async (symbol) => {
				if (symbol.definitions.length === 0) return;
				try {
					const references = await client.references(
						symbol.representative.filePath,
						symbol.representative.line,
						symbol.representative.character,
						true,
					);
					symbol.references = dedupeLocations(references);
				} catch {
					symbol.references = [];
				}
			}),
		);
	}

	return symbols;
}

export function definitionPosition(location: Location): Position {
	return {
		filePath: uriToPath(location.uri),
		line: location.range.start.line + 1,
		character: location.range.start.character,
	};
}

/** Positions worth trying for a follow-up request: definition first, then validated occurrences. With the caller's file given, positions in that file come first: a property function with a common name (`execute`) then resolves to its own implementation instead of the interface declaration in a library `.d.ts`. */
export function positionsToTry(symbol: ResolvedSymbol, limit = 3, preferFilePath?: string): Position[] {
	const fromDefinitions = symbol.definitions.map(definitionPosition);
	const fromPositions: Position[] = symbol.positions.map((position) => ({
		filePath: position.filePath,
		line: position.line,
		character: position.character,
	}));
	const normalize = (p: string): string => resolve(p).split("\\").join("/").toLowerCase();
	const preferred = preferFilePath === undefined ? undefined : normalize(preferFilePath);
	const inPreferred = (position: Position): boolean => preferred !== undefined && normalize(position.filePath) === preferred;
	const order =
		preferred === undefined
			? [...fromDefinitions, ...fromPositions]
			: [
					...fromDefinitions.filter(inPreferred),
					...fromPositions.filter(inPreferred),
					...fromDefinitions.filter((p) => !inPreferred(p)),
					...fromPositions.filter((p) => !inPreferred(p)),
				];
	const seen = new Set<string>();
	const out: Position[] = [];
	for (const position of order) {
		const key = `${position.filePath}:${position.line}:${position.character}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(position);
		if (out.length >= limit) break;
	}
	return out;
}

export function relativePath(from: string, to: string): string {
	return relative(from, to) || to;
}

export type { LspClient };
