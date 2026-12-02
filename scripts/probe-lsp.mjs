// Manual probe: speaks raw LSP to typescript-language-server on the fixture project.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve("test/integration/fixtures/ts-project");
const files = {
	server: resolve(root, "src/server.ts"),
	caller: resolve(root, "src/caller.ts"),
};
const uriOf = (p) => pathToFileURL(p).href;

const child = spawn("typescript-language-server", ["--stdio"], { cwd: root, shell: true, stdio: ["pipe", "pipe", "pipe"] });
child.stderr.on("data", (d) => process.stderr.write(`[stderr] ${d}`));

let buffer = "";
let nextId = 1;
const pending = new Map();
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
		} else if (msg.method === "window/logMessage") {
			console.log(`[log/${msg.params.type}] ${msg.params.message.slice(0, 300)}`);
		} else if (msg.method) {
			console.log(`[notify] ${msg.method}`);
		}
	}
});

function send(method, params, timeoutMs = 15000) {
	const id = nextId++;
	const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
	child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
	const started = Date.now();
	return new Promise((res) => {
		const t = setTimeout(() => {
			pending.delete(id);
			console.log(`[${method}] NO RESPONSE after ${timeoutMs}ms`);
			res(null);
		}, timeoutMs);
		pending.set(id, (m) => {
			clearTimeout(t);
			console.log(`[${method}] ${Date.now() - started}ms ${m.error ? "ERROR " + JSON.stringify(m.error).slice(0, 200) : "ok"}`);
			res(m);
		});
	});
}
function notify(method, params) {
	const body = JSON.stringify({ jsonrpc: "2.0", method, params });
	child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}

await send("initialize", { processId: null, rootUri: pathToFileURL(root).href, capabilities: { textDocument: { callHierarchy: true } } });
notify("initialized", {});
for (const p of Object.values(files)) {
	notify("textDocument/didOpen", { textDocument: { uri: uriOf(p), languageId: "typescript", version: 1, text: readFileSync(p, "utf-8") } });
}
await new Promise((r) => setTimeout(r, 1500));

const serverUri = uriOf(files.server);
const callerUri = uriOf(files.caller);
const ds = await send("textDocument/documentSymbol", { textDocument: { uri: serverUri } });
console.log("  documentSymbol names:", ds?.result?.map((s) => s.name));
const def = await send("textDocument/definition", { textDocument: { uri: callerUri }, position: { line: 3, character: 9 } });
console.log("  definition@caller 3:9 →", JSON.stringify(def?.result).slice(0, 160));
const refs = await send("textDocument/references", { textDocument: { uri: serverUri }, position: { line: 4, character: 16 }, context: { includeDeclaration: true } });
console.log("  references@def →", refs?.result?.length);
const p1 = await send("textDocument/prepareCallHierarchy", { textDocument: { uri: serverUri }, position: { line: 4, character: 16 } }, 60000);
console.log("  prepareCallHierarchy@def →", JSON.stringify(p1?.result ?? p1?.error ?? null).slice(0, 300));
const p2 = await send("textDocument/prepareCallHierarchy", { textDocument: { uri: callerUri }, position: { line: 3, character: 8 } }, 5000);
console.log("  prepareCallHierarchy@callsite →", JSON.stringify(p2?.result ?? p2?.error).slice(0, 300));
const p3 = await send("textDocument/prepareCallHierarchy", { textDocument: { uri: serverUri }, position: { line: 8, character: 16 } }, 5000);
console.log("  prepareCallHierarchy@readBody def →", JSON.stringify(p3?.result ?? p3?.error).slice(0, 300));
child.kill();
process.exit(0);
