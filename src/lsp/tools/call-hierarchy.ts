import { sep } from "node:path";

import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { withLspClient } from "../client-wrapper.js";
import { formatCallHierarchy, uriToPath } from "../formatters.js";
import {
	collectForPlan,
	planSymbolSearch,
	positionsToTry,
	type ResolvedSymbol,
	resolveSymbols,
} from "../symbol-search.js";
import type { CallHierarchyIncomingCall, CallHierarchyItem, CallHierarchyOutgoingCall } from "../types.js";
import { handleMissingDependencyError, progress } from "../utils.js";

export type CallHierarchyDirection = "incoming" | "outgoing" | "both";

const HINTED_MAX_CANDIDATES = 10;
const PROJECT_MAX_CANDIDATES = 40;
const MAX_HIERARCHY_ITEMS = 3;

const Params = Type.Object({
	name: Type.String({ description: "Function or method name, e.g. 'handleRequest' or 'client.query'" }),
	filePath: Type.Optional(
		Type.String({ description: "File where the function is declared or called (recommended for common names)" }),
	),
	language: Type.Optional(
		Type.String({
			description:
				"Server id when filePath is omitted, e.g. 'typescript'. Default: inferred from the project manifest.",
		}),
	),
	root: Type.Optional(
		Type.String({
			description:
				"Project directory to search under. Default: the current working directory. Pass it to inspect another project.",
		}),
	),
	direction: Type.Optional(
		StringEnum(["incoming", "outgoing", "both"] as const, {
			description: "incoming = who calls it (default), outgoing = what it calls, both = both",
		}),
	),
});

type CallersErrorKind =
	| "missing_dependency"
	| "not_configured"
	| "unknown_server"
	| "file_not_found"
	| "not_found"
	| "not_callable";

export interface LspCallersDetails {
	name: string;
	filePath?: string;
	language?: string;
	direction: CallHierarchyDirection;
	root: string;
	serverId: string | null;
	candidateCount: number;
	symbol: ResolvedSymbol | null;
	item: CallHierarchyItem | null;
	incoming: CallHierarchyIncomingCall[];
	outgoing: CallHierarchyOutgoingCall[];
	/** Calls into node_modules (type-library noise such as Array.prototype.map) that were left out. */
	externalCalls: number;
	error?: string;
	errorKind?: CallersErrorKind;
}

interface HierarchyResult {
	symbol: ResolvedSymbol | null;
	item: CallHierarchyItem | null;
	incoming: CallHierarchyIncomingCall[];
	outgoing: CallHierarchyOutgoingCall[];
	externalCalls: number;
}

function isExternal(uri: string): boolean {
	return uriToPath(uri).split(sep).join("/").includes("/node_modules/");
}

function splitExternal<T>(calls: T[], uriOf: (call: T) => string): { kept: T[]; external: number } {
	const kept = calls.filter((call) => !isExternal(uriOf(call)));
	return { kept, external: calls.length - kept.length };
}

function dedupeCalls<T>(calls: T[], key: (call: T) => string): T[] {
	const seen = new Set<string>();
	return calls.filter((call) => {
		const id = key(call);
		if (seen.has(id)) return false;
		seen.add(id);
		return true;
	});
}

export const lsp_callers = defineTool({
	name: "lsp_callers",
	label: "LSP Callers",
	description:
		"Call hierarchy for a function/method resolved by NAME: who calls it (incoming) and what it calls (outgoing). " +
		"Use before changing a signature or to understand how code flows through a complex project.",
	parameters: Params,
	async execute(_toolCallId, params, signal, onUpdate, ctx) {
		const root = params.root ?? ctx.cwd;
		const direction = (params.direction ?? "incoming") as CallHierarchyDirection;
		const base = {
			name: params.name,
			direction,
			root,
			...(params.filePath !== undefined ? { filePath: params.filePath } : {}),
			...(params.language !== undefined ? { language: params.language } : {}),
		};
		const empty = {
			serverId: null,
			candidateCount: 0,
			symbol: null,
			item: null,
			incoming: [],
			outgoing: [],
			externalCalls: 0,
		};

		const plan = planSymbolSearch(root, params.filePath, params.language);
		if (plan.status === "error") {
			return {
				content: [{ type: "text", text: plan.message }],
				details: { ...base, ...empty, error: plan.message, errorKind: plan.errorKind } satisfies LspCallersDetails,
			};
		}

		try {
			const abort = signal === undefined ? {} : { signal };
			const collected = await collectForPlan(root, plan, params.name, signal);

			if (collected.candidates.length === 0) {
				const message = `No occurrence of "${params.name}" found under ${root} (${plan.extensions.join(" ")}).`;
				return {
					content: [{ type: "text", text: message }],
					details: {
						...base,
						...empty,
						serverId: plan.serverId,
						error: message,
						errorKind: "not_found",
					} satisfies LspCallersDetails,
				};
			}

			const first = collected.candidates[0];
			const anchor = plan.anchor ?? first?.filePath;
			if (anchor === undefined) {
				const message = `No file to anchor the language server for "${params.name}".`;
				return {
					content: [{ type: "text", text: message }],
					details: {
						...base,
						...empty,
						serverId: plan.serverId,
						error: message,
						errorKind: "not_found",
					} satisfies LspCallersDetails,
				};
			}

			const result = await withLspClient<HierarchyResult>(
				anchor,
				async (client) => {
					const symbols = await resolveSymbols(client, collected.candidates, {
						maxCandidates: collected.hinted ? HINTED_MAX_CANDIDATES : PROJECT_MAX_CANDIDATES,
						maxSymbols: 1,
						includeReferences: false,
						...abort,
					});
					const symbol = symbols[0] ?? null;
					if (!symbol) return { symbol: null, item: null, incoming: [], outgoing: [], externalCalls: 0 };

					// The first call-hierarchy request in a server session is slow (tsserver loads every project).
					onUpdate?.(
						progress(
							`Preparing call hierarchy for ${params.name} (the first LSP query in a session may take ~30 s while the project loads)…`,
						),
					);
					let items: CallHierarchyItem[] = [];
					for (const position of positionsToTry(symbol, 3, params.filePath)) {
						items = await client.prepareCallHierarchy(position.filePath, position.line, position.character);
						if (items.length > 0) break;
					}
					const item = items[0] ?? null;
					if (!item) return { symbol, item: null, incoming: [], outgoing: [], externalCalls: 0 };

					const limited = items.slice(0, MAX_HIERARCHY_ITEMS);
					onUpdate?.(progress(`Fetching ${direction} calls for ${item.name}…`));
					const [incomingLists, outgoingLists] = await Promise.all([
						direction === "outgoing"
							? Promise.resolve<CallHierarchyIncomingCall[][]>([])
							: Promise.all(limited.map((entry) => client.incomingCalls(entry))),
						direction === "incoming"
							? Promise.resolve<CallHierarchyOutgoingCall[][]>([])
							: Promise.all(limited.map((entry) => client.outgoingCalls(entry))),
					]);
					const incomingSplit = splitExternal(
						dedupeCalls(
							incomingLists.flat(),
							(call) =>
								`${call.from.uri}#${call.from.selectionRange.start.line}:${call.from.selectionRange.start.character}`,
						),
						(call) => call.from.uri,
					);
					const outgoingSplit = splitExternal(
						dedupeCalls(
							outgoingLists.flat(),
							(call) =>
								`${call.to.uri}#${call.to.selectionRange.start.line}:${call.to.selectionRange.start.character}`,
						),
						(call) => call.to.uri,
					);
					return {
						symbol,
						item,
						incoming: incomingSplit.kept,
						outgoing: outgoingSplit.kept,
						externalCalls: incomingSplit.external + outgoingSplit.external,
					};
				},
				"callHierarchy",
				abort,
			);

			const text = formatCallHierarchy(
				root,
				params.name,
				result.symbol,
				result.item,
				result.incoming,
				result.outgoing,
				direction,
				result.externalCalls,
			);
			return {
				content: [{ type: "text", text }],
				details: {
					...base,
					serverId: plan.serverId,
					candidateCount: collected.candidates.length,
					symbol: result.symbol,
					item: result.item,
					incoming: result.incoming,
					outgoing: result.outgoing,
					externalCalls: result.externalCalls,
					...(result.item ? {} : { error: text, errorKind: "not_callable" as const }),
				} satisfies LspCallersDetails,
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
					} satisfies LspCallersDetails,
				};
			}
			throw e;
		}
	},
});
