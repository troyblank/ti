import { jest } from '@jest/globals';

// Stands in for Ollama's /api/embed: one small fixed-size vector per input, so tests need no model.
// Returns the spy so a test can look at the requests, or replace it with a failing one.
export const mockEmbeddings = () =>
	jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
		const { input } = JSON.parse(String(init?.body)) as { input: string[] };

		return new Response(JSON.stringify({ embeddings: input.map((_text, index) => [index, 0.5]) }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	});
