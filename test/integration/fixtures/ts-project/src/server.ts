export interface Request {
	path: string;
}

export function handleRequest(req: Request): string {
	return readBody(req.path);
}

export function readBody(path: string): string {
	return path.trim();
}

// handleRequest is mentioned in a comment; the resolver must ignore this line.
const note = "// handleRequest in a comment and the word mentioned";

export const handler = (req: Request): string => handleRequest(req);

export const notes: string[] = [note];
