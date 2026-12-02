import { handleRequest, type Request } from "./server.js";

export function runServer(req: Request): string {
	return handleRequest(req);
}
