// Probe: are pulled diagnostics under-reported before the configured project is loaded?
// Usage: node scripts/probe-diagnostics-load.mjs <projectRoot> <file> [commandJSON]
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [rootArg, fileArg, cmdArg] = process.argv.slice(2);
const root = resolve(rootArg ?? "F:/PI/extensions/pi-lsp-client");
const file = resolve(fileArg ?? "src/lsp/__probe__.ts");
const uri = pathToFileURL(file).href;
const command = cmdArg ? JSON.parse(cmdArg) : ["typescript-language-server", "--stdio"];

const child = spawn(command[0], command.slice(1), { cwd: root, shell: process.platform === "win32" && !command[0].endsWith("node.exe"), stdio: ["pipe", "pipe", "pipe"] });
child.stderr.on("data", (d) => process.stderr.write(`[stderr] ${d}`.slice(0, 300)));
let buffer = "";
let nextId = 1;
let pushed;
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
		} else if (msg.method === "textDocument/publishDiagnostics") {
			console.log(`[push] uri=${msg.params.uri} n=${msg.params.diagnostics?.length}`);
			if (msg.params.uri.toLowerCase() === uri.toLowerCase()) pushed = msg.params.diagnostics;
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const diags = async (label) => {
	pushed = undefined;
	const text = readFileSync(file, "utf-8");
	notify("textDocument/didChange", { textDocument: { uri, version: Date.now() }, contentChanges: [{ text }] });
	await sleep(2500);
	const items = pushed ?? [];
	console.log(`${label}: ${items.length} pushed diagnostics ${items.map((d) => d.message.slice(0, 70)).join(" | ")}`);
};

console.log("client uri:", uri);
const rootUri = pathToFileURL(root).href;
await send("initialize", { processId: null, rootUri, rootPath: root, workspaceFolders: [{ uri: rootUri, name: "workspace" }], capabilities: { textDocument: { typeDefinition: {}, diagnostic: {}, publishDiagnostics: {} }, workspace: { workspaceFolders: true, configuration: true } } });
notify("initialized", {});
notify("textDocument/didOpen", { textDocument: { uri, languageId: "typescript", version: 1, text: readFileSync(file, "utf-8") } });
await diags("cold (inferred project)");
const td = await send("textDocument/typeDefinition", { textDocument: { uri }, position: { line: 0, character: 6 } });
console.log(`typeDefinition took ${td?.ms}ms`);
await diags("after configured project loaded");
child.kill();
process.exit(0);
