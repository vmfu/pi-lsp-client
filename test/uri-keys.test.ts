import { describe, expect, it } from "vitest";

import { canonicalUriKey } from "../src/lsp/transport.js";

describe("canonicalUriKey", () => {
	it.skipIf(process.platform !== "win32")(
		"#given the two URI spellings typescript-language-server uses on Windows #when keying #then they collide",
		() => {
			// given: the client opens file:///F:/PI/x.ts, the server reports file:///f%3A/PI/x.ts
			// when / then
			expect(canonicalUriKey("file:///f%3A/PI/x.ts", "win32")).toBe(canonicalUriKey("file:///F:/PI/x.ts", "win32"));
		},
	);

	it.skipIf(process.platform === "win32")(
		"#given a POSIX file URI #when keying #then is the resolved path and case-sensitive",
		() => {
			// given / when / then
			expect(canonicalUriKey("file:///home/me/A.ts", "linux")).toBe("/home/me/A.ts");
			expect(canonicalUriKey("file:///home/me/a.ts", "linux")).not.toBe(
				canonicalUriKey("file:///home/me/A.ts", "linux"),
			);
		},
	);

	it("#given a non-file URI #when keying #then is returned unchanged", () => {
		// given / when / then
		expect(canonicalUriKey("untitled:Untitled-1", "win32")).toBe("untitled:Untitled-1");
	});
});
