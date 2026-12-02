import { relative } from "node:path";
import { fileURLToPath } from "node:url";

import { SEVERITY_MAP, SYMBOL_KIND_MAP } from "./language-mappings.js";
import type {
	CallHierarchyIncomingCall,
	CallHierarchyItem,
	CallHierarchyOutgoingCall,
	Diagnostic,
	DocumentSymbol,
	Location,
	LocationLink,
	PrepareRenameDefaultBehavior,
	PrepareRenameResult,
	Range,
	SeverityFilter,
	SymbolInfo,
} from "./types.js";
import type { ApplyResult } from "./workspace-edit.js";

export function uriToPath(uri: string): string {
	return fileURLToPath(uri);
}

export function formatLocation(loc: Location | LocationLink): string {
	if ("targetUri" in loc) {
		const uri = uriToPath(loc.targetUri);
		const line = loc.targetRange.start.line + 1;
		const char = loc.targetRange.start.character;
		return `${uri}:${line}:${char}`;
	}

	const uri = uriToPath(loc.uri);
	const line = loc.range.start.line + 1;
	const char = loc.range.start.character;
	return `${uri}:${line}:${char}`;
}

export function formatSymbolKind(kind: number): string {
	return SYMBOL_KIND_MAP[kind] ?? `Unknown(${kind})`;
}

export function formatSeverity(severity: number | undefined): string {
	if (!severity) return "unknown";
	return SEVERITY_MAP[severity] ?? `unknown(${severity})`;
}

export function formatDocumentSymbol(symbol: DocumentSymbol, indent = 0): string {
	const prefix = "  ".repeat(indent);
	const kind = formatSymbolKind(symbol.kind);
	const line = symbol.range.start.line + 1;
	let result = `${prefix}${symbol.name} (${kind}) - line ${line}`;

	if (symbol.children && symbol.children.length > 0) {
		for (const child of symbol.children) {
			result += `\n${formatDocumentSymbol(child, indent + 1)}`;
		}
	}

	return result;
}

export function formatSymbolInfo(symbol: SymbolInfo): string {
	const kind = formatSymbolKind(symbol.kind);
	const loc = formatLocation(symbol.location);
	const container = symbol.containerName ? ` (in ${symbol.containerName})` : "";
	return `${symbol.name} (${kind})${container} - ${loc}`;
}

export function formatDiagnostic(diag: Diagnostic): string {
	const severity = formatSeverity(diag.severity);
	const line = diag.range.start.line + 1;
	const char = diag.range.start.character;
	const source = diag.source ? `[${diag.source}]` : "";
	const code = diag.code ? ` (${diag.code})` : "";
	return `${severity}${source}${code} at ${line}:${char}: ${diag.message}`;
}

export function filterDiagnosticsBySeverity(diagnostics: Diagnostic[], severityFilter?: SeverityFilter): Diagnostic[] {
	if (!severityFilter || severityFilter === "all") {
		return diagnostics;
	}

	const severityMap: Record<string, number> = {
		error: 1,
		warning: 2,
		information: 3,
		hint: 4,
	};

	const targetSeverity = severityMap[severityFilter];
	if (targetSeverity === undefined) return diagnostics;
	return diagnostics.filter((d) => d.severity === targetSeverity);
}

export function formatPrepareRenameResult(
	result: PrepareRenameResult | PrepareRenameDefaultBehavior | Range | null,
): string {
	if (!result) return "Cannot rename at this position";

	if ("defaultBehavior" in result) {
		return result.defaultBehavior ? "Rename supported (using default behavior)" : "Cannot rename at this position";
	}

	if ("range" in result && result.range) {
		const startLine = result.range.start.line + 1;
		const startChar = result.range.start.character;
		const endLine = result.range.end.line + 1;
		const endChar = result.range.end.character;
		const placeholder = result.placeholder ? ` (current: "${result.placeholder}")` : "";
		return `Rename available at ${startLine}:${startChar}-${endLine}:${endChar}${placeholder}`;
	}

	if ("start" in result && "end" in result) {
		const startLine = result.start.line + 1;
		const startChar = result.start.character;
		const endLine = result.end.line + 1;
		const endChar = result.end.character;
		return `Rename available at ${startLine}:${startChar}-${endLine}:${endChar}`;
	}

	return "Cannot rename at this position";
}

export function formatApplyResult(result: ApplyResult): string {
	const lines: string[] = [];

	if (result.success) {
		lines.push(`Applied ${result.totalEdits} edit(s) to ${result.filesModified.length} file(s):`);
		for (const file of result.filesModified) {
			lines.push(`  - ${file}`);
		}
	} else {
		lines.push("Failed to apply some changes:");
		for (const err of result.errors) {
			lines.push(`  Error: ${err}`);
		}
		if (result.filesModified.length > 0) {
			lines.push(`Successfully modified: ${result.filesModified.join(", ")}`);
		}
	}

	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Name-based symbol tools (lsp_symbol, lsp_callers)
// ---------------------------------------------------------------------------

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** path:line:character with the path relative to the project root when possible. */
export function formatPos(root: string, filePath: string, line: number, character: number): string {
	const rel = relative(root, filePath);
	return `${rel !== "" ? rel : filePath}:${line}:${character}`;
}

function countByFile(root: string, locations: Location[]): Array<[string, number]> {
	const counts = new Map<string, number>();
	for (const location of locations) {
		const absolute = uriToPath(location.uri);
		const file = relative(root, absolute) || absolute;
		counts.set(file, (counts.get(file) ?? 0) + 1);
	}
	return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

/** Structural view of ResolvedSymbol so formatters do not depend on symbol-search.ts. */
export interface SymbolView {
	definitions: Location[];
	positions: ReadonlyArray<{ filePath: string; line: number; character: number }>;
	references: Location[] | null;
}

export interface ResolvedSymbolsMeta {
	candidateCount: number;
	validatedCount: number;
	truncated: boolean;
	hintMissed: boolean;
	maxListed?: number;
}

export function formatResolvedSymbols(
	root: string,
	name: string,
	symbols: ReadonlyArray<SymbolView>,
	meta: ResolvedSymbolsMeta,
): string {
	const maxListed = meta.maxListed ?? 50;
	const head =
		`Symbol "${name}": ${plural(symbols.length, "distinct symbol")} ` +
		`(${plural(meta.validatedCount, "validated position")} of ${plural(meta.candidateCount, "candidate")}` +
		`${meta.truncated ? ", search truncated" : ""})`;
	const lines: string[] = [head];
	if (meta.hintMissed) {
		lines.push("Note: the hinted file does not contain the identifier; searched the whole project instead.");
	}
	if (symbols.length === 0) {
		lines.push(
			"No occurrence resolved to a real symbol: matches were in comments or strings, " +
				"or the declaration is outside the language server's project.",
		);
		return lines.join("\n");
	}

	for (const [index, symbol] of symbols.entries()) {
		const definition = symbol.definitions[0];
		const where = definition
			? formatPos(root, uriToPath(definition.uri), definition.range.start.line + 1, definition.range.start.character)
			: "unresolved";
		lines.push(`#${index + 1} definition ${where}`);
		if (symbol.references === null) {
			lines.push(`   ${plural(symbol.positions.length, "validated position")} (references not requested)`);
			continue;
		}
		const refs = symbol.references;
		if (refs.length === 0) {
			lines.push("   references: none");
			continue;
		}
		const byFile = countByFile(root, refs);
		lines.push(
			`   references: ${plural(refs.length, "reference")} in ${plural(byFile.length, "file")} — ` +
				byFile.map(([file, count]) => `${file} ×${count}`).join(", "),
		);
		for (const ref of refs.slice(0, maxListed)) {
			lines.push(`   - ${formatPos(root, uriToPath(ref.uri), ref.range.start.line + 1, ref.range.start.character)}`);
		}
		if (refs.length > maxListed) {
			lines.push(`   … ${refs.length - maxListed} more`);
		}
	}

	if (symbols.length > 1) {
		lines.push(
			`Tip: ${symbols.length} different symbols share this name. Pass filePath to pick the one in that file.`,
		);
	}
	return lines.join("\n");
}

export type CallHierarchyView = "incoming" | "outgoing" | "both";

export function formatCallHierarchy(
	root: string,
	name: string,
	symbol: SymbolView | null,
	item: CallHierarchyItem | null,
	incoming: CallHierarchyIncomingCall[],
	outgoing: CallHierarchyOutgoingCall[],
	direction: CallHierarchyView,
	externalCalls = 0,
): string {
	if (!symbol) {
		return `No symbol named "${name}" could be resolved by the language server.`;
	}
	const definition = symbol.definitions[0];
	const firstPosition = symbol.positions[0];
	const at = item
		? formatPos(root, uriToPath(item.uri), item.selectionRange.start.line + 1, item.selectionRange.start.character)
		: definition
			? formatPos(root, uriToPath(definition.uri), definition.range.start.line + 1, definition.range.start.character)
			: firstPosition
				? formatPos(root, firstPosition.filePath, firstPosition.line, firstPosition.character)
				: "?";
	const head = `${item?.name ?? name} (${at})`;
	if (!item) {
		return `${head}\nNot a callable symbol: call hierarchy needs a function, method or constructor.`;
	}

	const lines: string[] = [head];
	const names = [...incoming.map((call) => call.from.name), ...outgoing.map((call) => call.to.name)];
	const width = Math.min(
		32,
		names.reduce((longest, candidate) => Math.max(longest, candidate.length), 0),
	);
	const row = (itemName: string, uri: string, range: Range): string => {
		const shown = itemName.length > width ? `${itemName.slice(0, Math.max(1, width - 1))}…` : itemName.padEnd(width);
		return `  ${shown}  ${formatPos(root, uriToPath(uri), range.start.line + 1, range.start.character)}`;
	};

	if (direction !== "outgoing") {
		lines.push(incoming.length === 0 ? "← no callers" : `← ${plural(incoming.length, "caller")}`);
		for (const call of incoming) {
			lines.push(row(call.from.name, call.from.uri, call.from.selectionRange));
		}
	}
	if (direction !== "incoming") {
		lines.push(outgoing.length === 0 ? "→ no callees" : `→ ${plural(outgoing.length, "callee")}`);
		for (const call of outgoing) {
			lines.push(row(call.to.name, call.to.uri, call.to.selectionRange));
		}
	}
	if (externalCalls > 0) {
		lines.push(`(${externalCalls} call${externalCalls === 1 ? "" : "s"} into node_modules not shown)`);
	}
	return lines.join("\n");
}
