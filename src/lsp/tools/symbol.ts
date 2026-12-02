import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { withLspClient } from "../client-wrapper.js";
import { formatResolvedSymbols } from "../formatters.js";
import {
	collectForPlan,
	isValidIdentifier,
	planSymbolSearch,
	type ResolvedSymbol,
	resolveSymbols,
	splitQualifiedName,
} from "../symbol-search.js";
import { handleMissingDependencyError, progress } from "../utils.js";

const DEFAULT_MAX_CANDIDATES = 40;
const DEFAULT_MAX_SYMBOLS = 5;

const Params = Type.Object({
	name: Type.String({
		description:
			"Symbol name, e.g. 'handleRequest'. Dotted names like 'client.query' prefer occurrences written that way.",
	}),
	filePath: Type.Optional(
		Type.String({
			description:
				"File where the symbol occurs. Strongly recommended for common names (result, err, handler): restricts resolution to identifiers in that file.",
		}),
	),
	language: Type.Optional(
		Type.String({
			description:
				"Server id when filePath is omitted, e.g. 'typescript', 'pyright'. Default: inferred from the project manifest.",
		}),
	),
	root: Type.Optional(
		Type.String({
			description:
				"Project directory to search under. Default: the current working directory. Pass it to inspect another project.",
		}),
	),
	include: Type.Optional(
		StringEnum(["both", "definition", "references"] as const, { description: "What to return (default 'both')" }),
	),
	maxCandidates: Type.Optional(
		Type.Number({ description: `Max grep candidates to validate with LSP (default ${DEFAULT_MAX_CANDIDATES})` }),
	),
	maxSymbols: Type.Optional(
		Type.Number({ description: `Max distinct same-named symbols to report (default ${DEFAULT_MAX_SYMBOLS})` }),
	),
});

type SymbolErrorKind =
	| "missing_dependency"
	| "not_configured"
	| "unknown_server"
	| "file_not_found"
	| "not_found"
	| "invalid_name";

export interface LspSymbolDetails {
	name: string;
	filePath?: string;
	language?: string;
	/** Project root that was searched (params.root or ctx.cwd). */
	root: string;
	serverId: string | null;
	candidateCount: number;
	validatedCount: number;
	truncated: boolean;
	hintMissed: boolean;
	symbols: ResolvedSymbol[];
	error?: string;
	errorKind?: SymbolErrorKind;
}

export const lsp_symbol = defineTool({
	name: "lsp_symbol",
	label: "LSP Symbol",
	description:
		"Resolve a symbol by NAME (no line/column needed): where it is defined and every reference, " +
		"validated by the language server. Prefer this over grep when you need all usages of a function, class or variable.",
	parameters: Params,
	async execute(_toolCallId, params, signal, onUpdate, ctx) {
		const root = params.root ?? ctx.cwd;
		const base = {
			name: params.name,
			root,
			...(params.filePath !== undefined ? { filePath: params.filePath } : {}),
			...(params.language !== undefined ? { language: params.language } : {}),
		};
		const empty = {
			serverId: null,
			candidateCount: 0,
			validatedCount: 0,
			truncated: false,
			hintMissed: false,
			symbols: [],
		};

		const plan = planSymbolSearch(root, params.filePath, params.language);
		if (plan.status === "error") {
			return {
				content: [{ type: "text", text: plan.message }],
				details: { ...base, ...empty, error: plan.message, errorKind: plan.errorKind } satisfies LspSymbolDetails,
			};
		}

		const { identifier } = splitQualifiedName(params.name);
		if (!isValidIdentifier(identifier)) {
			const message = `"${params.name}" is not a valid identifier.`;
			return {
				content: [{ type: "text", text: message }],
				details: {
					...base,
					...empty,
					serverId: plan.serverId,
					error: message,
					errorKind: "invalid_name",
				} satisfies LspSymbolDetails,
			};
		}

		try {
			const abort = signal === undefined ? {} : { signal };
			const collected = await collectForPlan(root, plan, params.name, signal);

			if (collected.candidates.length === 0) {
				const message = `No occurrence of "${identifier}" found under ${root} (${plan.extensions.join(" ")}).`;
				return {
					content: [{ type: "text", text: message }],
					details: {
						...base,
						...empty,
						serverId: plan.serverId,
						truncated: collected.truncated,
						error: message,
						errorKind: "not_found",
					} satisfies LspSymbolDetails,
				};
			}

			const first = collected.candidates[0];
			const anchor = plan.anchor ?? first?.filePath;
			if (anchor === undefined) {
				const message = `No file to anchor the language server for "${identifier}".`;
				return {
					content: [{ type: "text", text: message }],
					details: {
						...base,
						...empty,
						serverId: plan.serverId,
						error: message,
						errorKind: "not_found",
					} satisfies LspSymbolDetails,
				};
			}

			const includeReferences = params.include !== "definition";
			onUpdate?.(
				progress(
					`Resolving "${params.name}" (the first LSP query in a session may take ~30 s while the project loads)…`,
				),
			);
			const symbols = await withLspClient<ResolvedSymbol[]>(
				anchor,
				(client) =>
					resolveSymbols(client, collected.candidates, {
						maxCandidates: params.maxCandidates ?? DEFAULT_MAX_CANDIDATES,
						maxSymbols: params.maxSymbols ?? DEFAULT_MAX_SYMBOLS,
						includeReferences,
						...abort,
					}),
				"symbol",
				abort,
			);

			const validatedCount = symbols.reduce((total, symbol) => total + symbol.positions.length, 0);
			const text = formatResolvedSymbols(root, params.name, symbols, {
				candidateCount: collected.candidates.length,
				validatedCount,
				truncated: collected.truncated,
				hintMissed: collected.hintMissed,
			});

			return {
				content: [{ type: "text", text }],
				details: {
					...base,
					serverId: plan.serverId,
					candidateCount: collected.candidates.length,
					validatedCount,
					truncated: collected.truncated,
					hintMissed: collected.hintMissed,
					symbols,
				} satisfies LspSymbolDetails,
			};
		} catch (e) {
			const message = handleMissingDependencyError(e);
			if (message) {
				return {
					content: [{ type: "text", text: message }],
					details: {
						...base,
						...empty,
						serverId: plan.serverId,
						error: message,
						errorKind: "missing_dependency",
					} satisfies LspSymbolDetails,
				};
			}
			throw e;
		}
	},
});
