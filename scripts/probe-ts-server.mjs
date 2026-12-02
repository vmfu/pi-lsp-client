// Probe: references scope and call-hierarchy latency of a TS language server.
// Usage: node scripts/probe-ts-server.mjs <projectRoot> <file> <line> <character> [commandJSON]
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

const child = spawn(command[0], command.slice(1), {
	cwd: root,
	shell: process.platform === "win32" && command.length > 0 && !command[0].endsWith("node.exe"),
	stdio: ["pipe", "pipe", "pipe"],
});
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
			// Answer server-initiated requests so servers that wait for the client do not stall.
			console.log(`[server->client] ${msg.method}`);
			const items = Array.isArray(msg.params?.items) ? msg.params.items.map(() => null) : null;
			write({ jsonrpc: "2.0", id: msg.id, result: msg.method === "workspace/configuration" ? items : null });
		} else if (msg.method === "window/logMessage") {
			console.log(`[log/${msg.params.type}] ${msg.params.message.slice(0, 160)}`);
		}
	}
});
function send(method, params, timeoutMs = 90000) {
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
			console.log(`[${method}] ${Date.now() - started}ms ${m.error ? "ERROR " + JSON.stringify(m.error).slice(0, 160) : "ok"}`);
			res(m);
		});
	});
}
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });
const summarize = (m) => {
	const refs = m?.result ?? [];
	const files = new Set(refs.map((r) => (r.uri ?? r.targetUri ?? "").split("/").pop()));
	return `${refs.length} in ${files.size} files: ${[...files].join(", ")}`;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rootUri = pathToFileURL(root).href;
await send("initialize", {
	processId: null,
	rootUri,
	rootPath: root,
	workspaceFolders: [{ uri: rootUri, name: "workspace" }],
	capabilities: {
		textDocument: { references: {}, callHierarchy: true, documentSymbol: { hierarchicalDocumentSymbolSupport: true } },
		workspace: { symbol: {}, workspaceFolders: true, configuration: true, applyEdit: true },
	},
});
notify("initialized", {});
notify("textDocument/didOpen", { textDocument: { uri, languageId: "typescript", version: 1, text: readFileSync(file, "utf-8") } });
await sleep(500);
console.log("E1 references (only def file open)      →", summarize(await send("textDocument/references", { textDocument: { uri }, position, context: { includeDeclaration: true } })));
const nav = await send("workspace/symbol", { query: "renderSymbolCall" });
console.log("E2 workspace/symbol renderSymbolCall   →", summarize(nav));
const prep = await send("textDocument/prepareCallHierarchy", { textDocument: { uri }, position });
console.log("E3 prepareCallHierarchy                 →", prep?.result?.length ?? 0, "items");
if (prep?.result?.[0]) {
	const inc = await send("callHierarchy/incomingCalls", { item: prep.result[0] });
	const out = await send("callHierarchy/outgoingCalls", { item: prep.result[0] });
	const names = (list) => (list ?? []).map((c) => (c.from ?? c.to).name).slice(0, 6).join(",");
	console.log(`E4 incoming=${inc?.result?.length} [${names(inc?.result)}]  outgoing=${out?.result?.length} [${names(out?.result)}]`);
}
child.kill();
process.exit(0);
