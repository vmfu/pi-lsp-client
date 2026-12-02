import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterAll, describe, expect, it } from "vitest";

import { disposeDefaultLspManager } from "../../src/lsp/manager.js";
import { getAllServers } from "../../src/lsp/server-resolution.js";
import { type LspCallersDetails, lsp_callers } from "../../src/lsp/tools/call-hierarchy.js";
import { type LspSymbolDetails, lsp_symbol } from "../../src/lsp/tools/symbol.js";

const fixture = resolve(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "ts-project");
const ctx = { cwd: fixture } as ExtensionToolContext;
const serverInstalled = getAllServers().some((server) => server.id === "typescript" && server.installed);

describe.skipIf(!serverInstalled)("lsp_symbol and lsp_callers against typescript-language-server", () => {
	afterAll(async () => {
		await disposeDefaultLspManager();
	}, 30_000);

	it("#given the fixture project #when resolving handleRequest by name #then returns definition and references", async () => {
		// given / when
		const outcome = await lsp_symbol.execute("t1", { name: "handleRequest" }, undefined, undefined, ctx);
		const details = outcome.details as LspSymbolDetails | undefined;

		// then
		expect(outcome.isError).toBeFalsy();
		expect(details?.serverId).toBe("typescript");
		expect(details?.symbols).toHaveLength(1);
		const symbol = details?.symbols[0];
		expect(symbol?.definitions[0]?.uri).toMatch(/src[\\/]server\.ts$/);
		expect(symbol?.references?.map((ref) => ref.uri)).toEqual(
			expect.arrayContaining([expect.stringMatching(/server\.ts$/), expect.stringMatching(/caller\.ts$/)]),
		);
		// declaration + handler arrow + runServer call + the import specifier; the comment and string literal are not counted
		expect(symbol?.references).toHaveLength(4);
	}, 120_000);

	it("#given handleRequest #when asking for the call hierarchy #then reports runServer and readBody", async () => {
		// given / when
		const outcome = await lsp_callers.execute(
			"t2",
			{ name: "handleRequest", direction: "both" },
			undefined,
			undefined,
			ctx,
		);
		const details = outcome.details as LspCallersDetails | undefined;

		// then
		expect(details?.item?.name).toBe("handleRequest");
		expect(details?.incoming.map((call) => call.from.name)).toContain("runServer");
		expect(details?.outgoing.map((call) => call.to.name)).toEqual(["readBody"]);
	}, 120_000);

	it("#given a filePath hint in another file #when resolving #then anchors resolution there", async () => {
		// given / when
		const outcome = await lsp_symbol.execute(
			"t3",
			{ name: "handleRequest", filePath: resolve(fixture, "src/caller.ts") },
			undefined,
			undefined,
			ctx,
		);
		const details = outcome.details as LspSymbolDetails | undefined;

		// then
		// import specifier + call site, both in caller.ts
		expect(details?.hintMissed).toBe(false);
		expect(details?.candidateCount).toBe(2);
		expect(details?.symbols[0]?.positions.map((p) => p.filePath)).toEqual([
			resolve(fixture, "src/caller.ts"),
			resolve(fixture, "src/caller.ts"),
		]);
	}, 120_000);

	it("#given a name that only exists in a comment #when resolving #then reports no symbol", async () => {
		// given / when
		const outcome = await lsp_symbol.execute("t4", { name: "mentioned" }, undefined, undefined, ctx);
		const details = outcome.details as LspSymbolDetails | undefined;

		// then (one comment line, one string literal; neither is a symbol)
		expect(details?.candidateCount).toBe(2);
		expect(details?.symbols).toHaveLength(0);
		expect(outcome.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("No occurrence resolved"),
		});
	}, 120_000);
});
