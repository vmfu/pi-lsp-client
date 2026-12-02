import { readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { LspClientConnection } from "./connection.js";
import { CALL_HIERARCHY_TIMEOUT_MS, PROJECT_LOAD_TIMEOUT_MS, REQUEST_TIMEOUT_MS } from "./constants.js";
import { getLanguageId } from "./language-mappings.js";
import type {
	CallHierarchyIncomingCall,
	CallHierarchyItem,
	CallHierarchyOutgoingCall,
	Diagnostic,
	DocumentSymbol,
	Location,
	LocationLink,
	Position,
	PrepareRenameDefaultBehavior,
	PrepareRenameResult,
	Range,
	SymbolInfo,
	WorkspaceEdit,
} from "./types.js";

/** How long a push-based server gets to publish diagnostics after a sync before the cache is read. */
const DIAGNOSTICS_SETTLE_MS = 500;

const KEYWORDS = new Set([
	"const",
	"let",
	"var",
	"function",
	"class",
	"interface",
	"type",
	"enum",
	"import",
	"export",
	"from",
	"return",
	"if",
	"else",
	"for",
	"while",
	"do",
	"switch",
	"case",
	"break",
	"continue",
	"new",
	"this",
	"async",
	"await",
	"extends",
	"implements",
	"default",
	"declare",
	"namespace",
	"module",
	"readonly",
	"public",
	"private",
	"protected",
	"static",
	"get",
	"set",
	"of",
	"in",
	"try",
	"catch",
	"finally",
	"throw",
	"typeof",
	"instanceof",
	"void",
	"delete",
	"yield",
]);

export class LspClient extends LspClientConnection {
	private readonly openedFiles = new Set<string>();
	private readonly documentVersions = new Map<string, number>();
	private readonly lastSyncedText = new Map<string, string>();
	private readonly diagnosticPullErrors: Error[] = [];
	/** Set once a request that waits for the configured project (tsserver) has completed. */
	private projectLoaded = false;

	getDiagnosticPullErrors(): readonly Error[] {
		return this.diagnosticPullErrors;
	}

	/** Opens a document, or sends its current on-disk text when it changed since the last sync. */
	async openFile(filePath: string): Promise<void> {
		const absPath = resolve(filePath);
		const uri = pathToFileURL(absPath).href;
		const text = readFileSync(absPath, "utf-8");

		if (!this.openedFiles.has(absPath)) {
			await this.sendNotification("textDocument/didOpen", {
				textDocument: {
					uri,
					languageId: getLanguageId(extname(absPath)),
					version: 1,
					text,
				},
			});
			this.openedFiles.add(absPath);
			this.documentVersions.set(uri, 1);
			this.lastSyncedText.set(uri, text);
			return;
		}

		if (this.lastSyncedText.get(uri) === text) {
			return;
		}

		const nextVersion = (this.documentVersions.get(uri) ?? 1) + 1;
		this.documentVersions.set(uri, nextVersion);
		this.lastSyncedText.set(uri, text);

		await this.sendNotification("textDocument/didChange", {
			textDocument: { uri, version: nextVersion },
			contentChanges: [{ text }],
		});
		await this.sendNotification("textDocument/didSave", {
			textDocument: { uri },
			text,
		});
	}

	/** Re-syncs every opened document whose on-disk text changed since the last sync. */
	async refreshOpenFiles(): Promise<void> {
		for (const absPath of this.openedFiles) {
			await this.openFile(absPath);
		}
	}

	/**
	 * tsserver answers requests from an inferred project (open files only, default compiler
	 * options) until the configured project (tsconfig.json) has loaded, and only some requests
	 * wait for that load. One such request makes later references, diagnostics and symbols
	 * project-wide. Cheap after the first call; the first call can take 20-40 s on a small
	 * project, longer on a large one. The wait is unavoidable for correct results.
	 */
	async ensureProjectLoaded(filePath: string): Promise<void> {
		if (this.projectLoaded) return;
		const absPath = resolve(filePath);
		await this.openFile(absPath);
		const position = await this.firstSymbolPosition(absPath);
		if (!position) {
			this.projectLoaded = true;
			return;
		}

		try {
			await this.sendRequest<unknown>(
				"textDocument/typeDefinition",
				{ textDocument: { uri: pathToFileURL(absPath).href }, position },
				PROJECT_LOAD_TIMEOUT_MS,
			);
			this.projectLoaded = true;
		} catch (error) {
			// A server without the request has nothing to wait for; a timeout leaves the flag unset so the next call retries.
			if (isUnsupportedRequestError(error)) {
				this.projectLoaded = true;
			}
		}
	}

	/** A position that is a real symbol: the first document symbol, else the first non-keyword identifier. */
	private async firstSymbolPosition(filePath: string): Promise<Position | null> {
		const absPath = resolve(filePath);
		try {
			const symbols = await this.documentSymbols(absPath);
			const first = symbols[0];
			if (first && "selectionRange" in first) return first.selectionRange.start;
			if (first && "location" in first) return first.location.range.start;
		} catch {
			// fall through to the textual heuristic
		}

		const text = readFileSync(absPath, "utf-8");
		for (const match of text.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)(?![\w$])/g)) {
			const identifier = match[1];
			const offset = match.index;
			if (identifier === undefined || offset === undefined || KEYWORDS.has(identifier)) continue;
			const before = text.slice(0, offset);
			const line = before.length - before.replace(/\n/g, "").length;
			const character = offset - (before.lastIndexOf("\n") + 1);
			return { line, character };
		}
		return null;
	}

	async definition(
		filePath: string,
		line: number,
		character: number,
	): Promise<Location | LocationLink | Array<Location | LocationLink> | null> {
		const absPath = resolve(filePath);
		await this.openFile(absPath);
		return this.sendRequest<Location | LocationLink | Array<Location | LocationLink> | null>(
			"textDocument/definition",
			{
				textDocument: { uri: pathToFileURL(absPath).href },
				position: { line: line - 1, character },
			},
		);
	}

	async references(filePath: string, line: number, character: number, includeDeclaration = true): Promise<Location[]> {
		const absPath = resolve(filePath);
		await this.openFile(absPath);
		return this.sendRequest<Location[]>("textDocument/references", {
			textDocument: { uri: pathToFileURL(absPath).href },
			position: { line: line - 1, character },
			context: { includeDeclaration },
		});
	}

	async documentSymbols(filePath: string): Promise<Array<DocumentSymbol | SymbolInfo>> {
		const absPath = resolve(filePath);
		await this.openFile(absPath);
		return this.sendRequest<Array<DocumentSymbol | SymbolInfo>>("textDocument/documentSymbol", {
			textDocument: { uri: pathToFileURL(absPath).href },
		});
	}

	async workspaceSymbols(query: string): Promise<SymbolInfo[]> {
		return this.sendRequest<SymbolInfo[]>("workspace/symbol", { query });
	}

	async diagnostics(filePath: string): Promise<{ items: Diagnostic[] }> {
		const absPath = resolve(filePath);
		const uri = pathToFileURL(absPath).href;
		await this.openFile(absPath);
		await this.ensureProjectLoaded(absPath);

		try {
			const result = await this.sendRequest<{ items?: Diagnostic[] }>("textDocument/diagnostic", {
				textDocument: { uri },
			});
			if (result?.items) {
				return { items: result.items };
			}
		} catch (error) {
			if (!isUnsupportedRequestError(error)) {
				this.diagnosticPullErrors.push(error instanceof Error ? error : new Error(String(error)));
			}
		}

		// Push-based servers publish after the sync; give them a moment before reading the cache.
		await new Promise((r) => setTimeout(r, DIAGNOSTICS_SETTLE_MS));
		return { items: this.getStoredDiagnostics(uri) };
	}

	async prepareRename(
		filePath: string,
		line: number,
		character: number,
	): Promise<PrepareRenameResult | PrepareRenameDefaultBehavior | Range | null> {
		const absPath = resolve(filePath);
		await this.openFile(absPath);
		return this.sendRequest<PrepareRenameResult | PrepareRenameDefaultBehavior | Range | null>(
			"textDocument/prepareRename",
			{
				textDocument: { uri: pathToFileURL(absPath).href },
				position: { line: line - 1, character },
			},
		);
	}

	async rename(filePath: string, line: number, character: number, newName: string): Promise<WorkspaceEdit | null> {
		const absPath = resolve(filePath);
		await this.openFile(absPath);
		return this.sendRequest<WorkspaceEdit | null>("textDocument/rename", {
			textDocument: { uri: pathToFileURL(absPath).href },
			position: { line: line - 1, character },
			newName,
		});
	}

	/**
	 * tsserver's first call-hierarchy request in a session waits for the configured project to
	 * load (20-30 s observed); later requests answer in milliseconds. These requests therefore
	 * use CALL_HIERARCHY_TIMEOUT_MS unless the server configured something longer.
	 */
	private callHierarchyTimeoutMs(): number {
		return Math.max(this.server.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, CALL_HIERARCHY_TIMEOUT_MS);
	}

	async prepareCallHierarchy(filePath: string, line: number, character: number): Promise<CallHierarchyItem[]> {
		const absPath = resolve(filePath);
		await this.openFile(absPath);
		const result = await this.sendRequest<CallHierarchyItem[] | null>(
			"textDocument/prepareCallHierarchy",
			{
				textDocument: { uri: pathToFileURL(absPath).href },
				position: { line: line - 1, character },
			},
			this.callHierarchyTimeoutMs(),
		);
		this.projectLoaded = true;
		return Array.isArray(result) ? result : [];
	}

	async incomingCalls(item: CallHierarchyItem): Promise<CallHierarchyIncomingCall[]> {
		const result = await this.sendRequest<CallHierarchyIncomingCall[] | null>(
			"callHierarchy/incomingCalls",
			{ item },
			this.callHierarchyTimeoutMs(),
		);
		return Array.isArray(result) ? result : [];
	}

	async outgoingCalls(item: CallHierarchyItem): Promise<CallHierarchyOutgoingCall[]> {
		const result = await this.sendRequest<CallHierarchyOutgoingCall[] | null>(
			"callHierarchy/outgoingCalls",
			{ item },
			this.callHierarchyTimeoutMs(),
		);
		return Array.isArray(result) ? result : [];
	}
}

/** Method-not-found errors (-32601) and their textual variants from servers that do not implement a request. */
export function isUnsupportedRequestError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const code = "code" in error && typeof error.code === "number" ? error.code : undefined;
	if (code === -32601) return true;
	return /unsupported|not supported|method not found|unknown request/i.test(error.message);
}
