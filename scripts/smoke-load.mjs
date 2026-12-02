// Loads the extension through pi's own resource loader (no model call) and prints
// what got registered. Run with pi's bundled node:
//   PI_CODING_AGENT_DIR=F:/PI node scripts/smoke-load.mjs
import { pathToFileURL } from "node:url";

const pkg = pathToFileURL(
	process.env.PI_PKG_DIR ?? "F:/PI/install/releases/1.7.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js",
).href;
const { DefaultResourceLoader, getAgentDir } = await import(pkg);

const resourceLoader = new DefaultResourceLoader({ cwd: process.cwd(), agentDir: getAgentDir() });
await resourceLoader.reload();
const result = resourceLoader.getExtensions();

const extensions = result.extensions ?? result;
console.log(`extensions loaded: ${extensions.length}`);
for (const extension of extensions) {
	console.log(`- ${extension.path ?? extension.name ?? "<unnamed>"}  keys: ${Object.keys(extension).join(",")}`);
	const raw = extension.tools;
	const toolList =
		raw instanceof Map ? [...raw.values()] : Array.isArray(raw) ? raw : raw ? Object.values(raw) : [];
	console.log(`  tools (${toolList.length}):`);
	for (const tool of toolList) {
		const d = tool.definition ?? tool; console.log(`    ${d.name}  exposure=${d.exposure ?? "direct"}  namespace=${d.namespace?.name ?? "-"}  ${Object.keys(tool).join(",")}`);
	}
}
for (const error of result.errors ?? []) console.log(`ERROR: ${typeof error === "string" ? error : JSON.stringify(error)}`);
for (const warning of result.warnings ?? []) console.log(`WARN: ${typeof warning === "string" ? warning : JSON.stringify(warning)}`);
process.exit(0);
