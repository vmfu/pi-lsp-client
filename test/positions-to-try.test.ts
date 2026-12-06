import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { type IdentifierCandidate, type ResolvedSymbol, positionsToTry } from "../src/lsp/symbol-search.js";

const location = (filePath: string, line: number) => ({
	uri: pathToFileURL(filePath).href,
	range: { start: { line, character: 0 }, end: { line, character: 1 } },
});
const candidate = (filePath: string, line: number): IdentifierCandidate => ({ filePath, line, character: 8, score: 1 });

describe("positionsToTry", () => {
	const implementation = "F:/x/src/tools/symbol.ts";
	const declaration = "F:/x/node_modules/lib/types.d.ts";
	const symbol: ResolvedSymbol = {
		definitionKey: "k",
		definitions: [location(declaration, 538)],
		representative: candidate(implementation, 40),
		positions: [candidate(implementation, 40), candidate(implementation, 77)],
		references: null,
	};

	it("puts the definition first without a preferred file", () => {
		const order = positionsToTry(symbol);
		expect(order[0]?.filePath.endsWith("types.d.ts")).toBe(true);
	});

	it("puts the caller's own file first when it is given: the implementation before the library declaration", () => {
		const order = positionsToTry(symbol, 3, implementation);
		expect(order[0]?.filePath).toBe(implementation);
		expect(order[0]?.line).toBe(40);
		expect(order.map((p) => p.filePath.endsWith("types.d.ts"))).toEqual([false, false, true]);
	});

	it("is insensitive to separators, case and relative paths of the preferred file", () => {
		const order = positionsToTry(symbol, 3, "f:\\x\\src\\tools\\..\\tools\\symbol.ts");
		expect(order[0]?.filePath).toBe(implementation);
	});
});
