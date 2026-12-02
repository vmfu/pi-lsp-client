// Probe: which request makes tsserver wait for the configured project (so references become project-wide)?
// Usage: node scripts/probe-project-load.mjs <projectRoot> <file> <line> <character> [commandJSON]
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [rootArg, fileArg, lineArg, charArg, cmdArg] = process.argv.slice(2);
const root = resolve(rootArg ?? "F:/PI/extensions/pi-lsp-client");
const file = resolve(fileArg ?? "src/lsp/symbol-search.ts");
const position = { line: Number(lineArg ?? 572) - 1, character: Number(charArg ?? 22) };
const uri = pathToFileURL(file).href;
const command = cmdArg ? JSON.parse(cmdArg) : ["typescript-language-server", "--stdio"];

const child = spawn(command[0], command.slice(1), { cwd: root, shell: process.platform === "win32" && !command[0].endsWith("node.exe"), stdio: ["pipe", "pipe", "pipe"] });
child.stderr.on("data", (d) => process.stderr.write(`[stderr] ${d}`.slice(0, 300)));
let buffer = "";
let nextId = 1;
const pending = new Map();
const write = (msg) => {
	const body = JSON.stringify(msg);
	child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
};
child.stdout.setEncoding("utf-8");
child.stdout.on("data", (chunk) => {
	buffer += chunk;
	for (;;) {
		const sep = buffer.indexOf("\r\n\r\n");
		if (sep < 0) return;
		const m = /content-length:\s*(\d+)/i.exec(buffer.slice(0, sep));
		if (!m) return;
		const len = Number(m[1]);
		if (buffer.length < sep + 4 + len) return;
		const msg = JSON.parse(buffer.slice(sep + 4, sep + 4 + len));
		buffer = buffer.slice(sep + 4 + len);
		if (msg.id !== undefined && pending.has(msg.id)) {
			pending.get(msg.id)(msg);
			pending.delete(msg.id);
		} else if (msg.id !== undefined && msg.method) {
			const items = Array.isArray(msg.params?.items) ? msg.params.items.map(() => null) : null;
			write({ jsonrpc: "2.0", id: msg.id, result: msg.method === "workspace/configuration" ? items : null });
		}
	}
});
function send(method, params, timeoutMs = 120000) {
	const id = nextId++;
	write({ jsonrpc: "2.0", id, method, params });
	const started = Date.now();
	return new Promise((res) => {
		const t = setTimeout(() => {
			pending.delete(id);
			console.log(`[${method}] NO RESPONSE after ${timeoutMs}ms`);
			res(null);
		}, timeoutMs);
		pending.set(id, (m) => {
			clearTimeout(t);
			res({ ms: Date.now() - started, m });
		});
	});
}
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });
const refCount = async () => {
	const r = await send("textDocument/references", { textDocument: { uri }, position, context: { includeDeclaration: true } });
	const refs = r?.m?.result ?? [];
	return `${refs.length} in ${new Set(refs.map((x) => x.uri.split("/").pop())).size} files (${r?.ms}ms)`;
};

const rootUri = pathToFileURL(root).href;
await send("initialize", {
	processId: null,
	rootUri,
	rootPath: root,
	workspaceFolders: [{ uri: rootUri, name: "workspace" }],
	capabilities: { textDocument: { references: {}, callHierarchy: true, rename: {}, completion: {}, implementation: {}, typeDefinition: {}, inlayHint: {} }, workspace: { symbol: {}, workspaceFolders: true, configuration: true, applyEdit: true } },
});
notify("initialized", {});
notify("textDocument/didOpen", { textDocument: { uri, languageId: "typescript", version: 1, text: readFileSync(file, "utf-8") } });
console.log("0) references after open                →", await refCount());

const candidates = [
	["completion", () => send("textDocument/completion", { textDocument: { uri }, position: { line: position.line, character: position.character + 3 } })],
	["rename(same name)", () => send("textDocument/rename", { textDocument: { uri }, position, newName: "resolveSymbols" })],
	["implementation", () => send("textDocument/implementation", { textDocument: { uri }, position })],
	["typeDefinition", () => send("textDocument/typeDefinition", { textDocument: { uri }, position })],
	["inlayHint", () => send("textDocument/inlayHint", { textDocument: { uri }, range: { start: { line: 0, character: 0 }, end: { line: 5, character: 0 } } })],
	["prepareCallHierarchy", () => send("textDocument/prepareCallHierarchy", { textDocument: { uri }, position })],
];
for (const [name, run] of candidates) {
	const r = await run();
	const summary = r?.m?.error ? "ERROR " + JSON.stringify(r.m.error).slice(0, 100) : `items=${Array.isArray(r?.m?.result) ? r.m.result.length : typeof r?.m?.result}`;
	console.log(`${name} took ${r?.ms}ms (${summary})`);
	console.log(`   references after ${name} →`, await refCount());
}
child.kill();
process.exit(0);
