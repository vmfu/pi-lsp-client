import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
	buildCandidates,
	collectForPlan,
	findIdentifierOffsets,
	type IdentifierCandidate,
	inferServerForRoot,
	isValidIdentifier,
	locationKey,
	planSymbolSearch,
	positionsToTry,
	type ResolvedSymbol,
	resolveSymbols,
	type SymbolClient,
	splitQualifiedName,
} from "../src/lsp/symbol-search.js";
import type {
	Location,
	LocationLink,
	PrepareRenameDefaultBehavior,
	PrepareRenameResult,
	Range,
} from "../src/lsp/types.js";

const loc = (uri: string, line: number, character: number): Location => ({
	uri,
	range: { start: { line, character }, end: { line, character } },
});
const key = (position: { filePath: string; line: number; character: number }): string =>
	`${position.filePath}:${position.line}:${position.character}`;
const cand = (filePath: string, line: number, character: number, score = 0): IdentifierCandidate => ({
	filePath,
	line,
	character,
	score,
});

type RenameAnswer = PrepareRenameResult | PrepareRenameDefaultBehavior | Range | null;

class StubClient implements SymbolClient {
	readonly opens: Array<[string, boolean | undefined]> = [];
	readonly ensureCalls: string[] = [];
	refreshCalls = 0;
	readonly prepareCalls: string[] = [];
	readonly definitionCalls: string[] = [];
	readonly referenceCalls: string[] = [];
	readonly notRenameable = new Set<string>();
	readonly definitions = new Map<string, Location[]>();
	referenceResults: Location[] = [];

	async openFile(filePath: string): Promise<void> {
		this.opens.push([filePath, undefined]);
	}

	async ensureProjectLoaded(filePath: string): Promise<void> {
		this.ensureCalls.push(filePath);
	}

	async refreshOpenFiles(): Promise<void> {
		this.refreshCalls++;
	}

	async prepareRename(filePath: string, line: number, character: number): Promise<RenameAnswer> {
		const id = key({ filePath, line, character });
		this.prepareCalls.push(id);
		if (this.notRenameable.has(id)) return null;
		return { range: { start: { line: line - 1, character }, end: { line: line - 1, character: character + 1 } } };
	}

	async definition(
		filePath: string,
		line: number,
		character: number,
	): Promise<Location | LocationLink | Array<Location | LocationLink> | null> {
		const id = key({ filePath, line, character });
		this.definitionCalls.push(id);
		return this.definitions.get(id) ?? null;
	}

	async references(filePath: string, line: number, character: number): Promise<Location[]> {
		this.referenceCalls.push(key({ filePath, line, character }));
		return this.referenceResults;
	}
}

describe("splitQualifiedName", () => {
	it("#given a dotted name #when splitting #then uses the last segment and keeps the qualifier", () => {
		// given / when / then
		expect(splitQualifiedName("client.query")).toEqual({ identifier: "query", qualifier: "client" });
		expect(splitQualifiedName("a.b.c")).toEqual({ identifier: "c", qualifier: "a.b" });
	});

	it("#given a bare name #when splitting #then has no qualifier", () => {
		// given / when / then
		expect(splitQualifiedName("handleRequest")).toEqual({ identifier: "handleRequest", qualifier: null });
		expect(splitQualifiedName(".leading")).toEqual({ identifier: "leading", qualifier: null });
	});
});

describe("isValidIdentifier", () => {
	it("#given identifiers #when validating #then accepts ASCII identifiers with $ and _ only", () => {
		// given / when / then
		expect(isValidIdentifier("handleRequest")).toBe(true);
		expect(isValidIdentifier("$foo")).toBe(true);
		expect(isValidIdentifier("_bar2")).toBe(true);
		expect(isValidIdentifier("with space")).toBe(false);
		expect(isValidIdentifier("a.b")).toBe(false);
		expect(isValidIdentifier("")).toBe(false);
	});
});

describe("findIdentifierOffsets", () => {
	it("#given a line with several occurrences #when scanning #then returns whole-word offsets only", () => {
		// given
		const line = "const foo = foo.bar; xfoo foo_ $foo foo";

		// when
		const offsets = findIdentifierOffsets(line, "foo");

		// then (declaration, property access, trailing usage; not xfoo, foo_ or $foo)
		expect(offsets).toEqual([6, 12, 36]);
	});

	it("#given an identifier starting with $ #when scanning #then matches it as an identifier character", () => {
		// given / when / then
		expect(findIdentifierOffsets("const $foo = 1; $foo;", "$foo")).toEqual([6, 16]);
		expect(findIdentifierOffsets("value foo_ foo", "foo")).toEqual([11]);
	});
});

describe("buildCandidates", () => {
	it("#given hits in several files and a hint #when building #then keeps only the hinted file", () => {
		// given
		const root = process.cwd();
		const hinted = join(root, "src/a.ts");
		const hits = [
			{ filePath: hinted, line: 3, lineText: "export function run() {}" },
			{ filePath: join(root, "src/b.ts"), line: 1, lineText: "run();" },
		];

		// when
		const candidates = buildCandidates(hits, {
			root,
			identifier: "run",
			qualifier: null,
			extensions: [".ts"],
			filePathHint: hinted,
		});

		// then
		expect(candidates.map((c) => key(c))).toEqual([`${hinted}:3:16`]);
	});

	it("#given plain, qualified and declaration lines #when building #then orders best-first", () => {
		// given
		const root = process.cwd();
		const hits = [
			{ filePath: join(root, "a.ts"), line: 1, lineText: "run();" },
			{ filePath: join(root, "b.ts"), line: 2, lineText: "client.run();" },
			{ filePath: join(root, "c.ts"), line: 3, lineText: "export function run() {}" },
			{ filePath: join(root, "d.ts"), line: 4, lineText: "run(); run();" },
		];

		// when
		const candidates = buildCandidates(hits, { root, identifier: "run", qualifier: "client", extensions: [".ts"] });

		// then: qualified (+10) > declaration (+3) > plain; two positions on one line
		expect(candidates.map((c) => `${c.filePath.split(/[\\/]/).pop()}:${c.line}:${c.character}`)).toEqual([
			"b.ts:2:7",
			"c.ts:3:16",
			"a.ts:1:0",
			"d.ts:4:0",
			"d.ts:4:7",
		]);
	});

	it("#given an invalid identifier #when building #then returns nothing", () => {
		// given / when / then
		expect(
			buildCandidates([{ filePath: "/x.ts", line: 1, lineText: "a b" }], {
				root: "/",
				identifier: "a b",
				qualifier: null,
				extensions: [".ts"],
			}),
		).toEqual([]);
	});
});

describe("resolveSymbols", () => {
	it("#given validated, comment and distinct positions #when resolving #then groups by definition best-first", async () => {
		// given
		const client = new StubClient();
		const defX = loc("file:///x.ts", 0, 0);
		const defY = loc("file:///y.ts", 0, 0);
		const a = cand("/a.ts", 10, 3, 5);
		const b = cand("/a.ts", 12, 0, 1); // inside a comment
		const c = cand("/c.ts", 1, 0, 2);
		const d = cand("/d.ts", 1, 0, 0);
		client.notRenameable.add(key(b));
		client.definitions.set(key(a), [defX]);
		client.definitions.set(key(c), [defX]);
		client.definitions.set(key(d), [defY]);
		client.referenceResults = [loc("file:///x.ts", 0, 0), loc("file:///x.ts", 0, 0), loc("file:///a.ts", 9, 3)];

		// when
		const symbols = await resolveSymbols(client, [a, b, c, d], { includeReferences: true });

		// then
		expect(symbols.map((s) => s.definitionKey)).toEqual([locationKey(defX), locationKey(defY)]);
		const first: ResolvedSymbol | undefined = symbols[0];
		expect(first?.positions.map(key)).toEqual([key(a), key(c)]);
		expect(first?.representative).toEqual(a);
		expect(first?.references).toHaveLength(2);
		expect(symbols[1]?.positions.map(key)).toEqual([key(d)]);
		expect(client.prepareCalls).toHaveLength(4);
		expect(client.definitionCalls).toHaveLength(3);
		expect(client.referenceCalls).toEqual([key(a), key(d)]);
		expect(client.opens).toHaveLength(4); // one open per validated candidate
		expect(client.ensureCalls).toEqual(["/a.ts"]);
		expect(client.refreshCalls).toBe(1);
	});

	it("#given maxSymbols and maxCandidates #when resolving #then honours both limits", async () => {
		// given
		const client = new StubClient();
		const many = Array.from({ length: 10 }, (_, i) => cand("/f.ts", i + 1, 0, i));
		for (const [index, position] of many.entries()) {
			client.definitions.set(key(position), [loc(`file:///d${index}.ts`, 0, 0)]);
		}

		// when
		const symbols = await resolveSymbols(client, many, { maxCandidates: 4, maxSymbols: 2 });

		// then
		expect(client.prepareCalls).toHaveLength(4);
		expect(symbols).toHaveLength(2);
		expect(symbols.every((s) => s.references === null)).toBe(true);
	});

	it("#given a server error for one position #when resolving #then skips it without failing", async () => {
		// given
		const client = new StubClient();
		client.prepareRename = async (filePath: string): Promise<RenameAnswer> => {
			if (filePath === "/bad.ts") throw new Error("boom");
			return null;
		};

		// when / then
		await expect(resolveSymbols(client, [cand("/bad.ts", 1, 0), cand("/ok.ts", 1, 0)])).resolves.toEqual([]);
	});
});

describe("positionsToTry", () => {
	it("#given a symbol with a definition and positions #when collecting positions #then tries the definition first without duplicates", () => {
		// given (the definition position equals the representative position and is deduplicated)
		const defPath = join(tmpdir(), "def.ts");
		const definition = loc(pathToFileURL(defPath).href, 4, 2);
		const symbol: ResolvedSymbol = {
			definitionKey: locationKey(definition),
			definitions: [definition],
			representative: cand(defPath, 5, 2, 9),
			positions: [
				cand(defPath, 5, 2, 9),
				cand("/use.ts", 1, 0, 0),
				cand("/other.ts", 2, 2, 0),
				cand("/z.ts", 9, 0, 0),
			],
			references: null,
		};

		// when
		const positions = positionsToTry(symbol);

		// then (limit 3: the fourth position is dropped)
		expect(positions).toEqual([
			{ filePath: defPath, line: 5, character: 2 },
			{ filePath: "/use.ts", line: 1, character: 0 },
			{ filePath: "/other.ts", line: 2, character: 2 },
		]);
	});
});

describe("planSymbolSearch", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-lsp-plan-"));
	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("#given a project with package.json and an installed typescript server #when inferring #then picks typescript", () => {
		// given
		writeFileSync(join(dir, "package.json"), "{}");
		const servers = [
			{
				id: "typescript",
				command: [process.execPath],
				extensions: [".ts", ".tsx"],
				priority: -100,
				source: "builtin" as const,
			},
		];

		// when / then
		expect(inferServerForRoot(dir, servers)?.id).toBe("typescript");
	});

	it("#given an unknown language #when planning #then reports the installed servers", () => {
		// given / when
		const plan = planSymbolSearch(dir, undefined, "no-such-server");

		// then
		expect(plan.status).toBe("error");
		if (plan.status === "error") {
			expect(plan.errorKind).toBe("unknown_server");
			expect(plan.message).toContain("no-such-server");
		}
	});

	it("#given a missing file #when planning #then reports file_not_found", () => {
		// given / when
		const plan = planSymbolSearch(dir, join(dir, "missing.ts"), undefined);

		// then
		expect(plan).toMatchObject({ status: "error", errorKind: "file_not_found" });
	});
});

describe("collectForPlan", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-lsp-collect-"));
	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("#given a hint file outside the project root #when collecting #then searches the file directly", async () => {
		// given
		const root = join(dir, "project");
		const hint = join(dir, "elsewhere", "hint.ts");
		mkdirSync(join(dir, "elsewhere"), { recursive: true });
		writeFileSync(hint, "export function outside() {}\noutside();\n");
		const plan = {
			status: "ok" as const,
			anchor: hint,
			extensions: [".ts"],
			filePathHint: hint,
			serverId: "typescript",
		};

		// when
		const collected = await collectForPlan(root, plan, "outside", undefined);

		// then
		expect(collected.hintMissed).toBe(false);
		expect(collected.candidates.map((c) => `${c.line}:${c.character}`)).toEqual(["1:16", "2:0"]);
	});

	it("#given a hint file without the identifier #when collecting #then widens to the root and reports hintMissed", async () => {
		// given
		const root = join(dir, "project2");
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "a.ts"), "const wide = 1;\n");
		const hint = join(dir, "elsewhere", "empty.ts");
		writeFileSync(hint, "export const other = 1;\n");
		const plan = {
			status: "ok" as const,
			anchor: hint,
			extensions: [".ts"],
			filePathHint: hint,
			serverId: "typescript",
		};

		// when
		const collected = await collectForPlan(root, plan, "wide", undefined);

		// then
		expect(collected.hintMissed).toBe(true);
		expect(collected.candidates.map((c) => c.filePath)).toEqual([join(root, "a.ts")]);
	});
});
