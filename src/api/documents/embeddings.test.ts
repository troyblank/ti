import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createEmbedTexts, EMBED_BATCH_SIZE, EmbeddingUnavailableError, prefixFor } from './embeddings.ts';

const config = { ollamaUrl: 'http://ollama.test:11434', ollamaEmbeddingModel: 'nomic-embed-text', ollamaTimeoutMs: 60_000 };

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// A fetch that never answers, and fails with the signal's reason once the request is cancelled.
const hangUntilAborted = () =>
	jest.spyOn(globalThis, 'fetch').mockImplementation(
		(_url, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
			}),
	);

describe('prefixFor', () => {
	it.each([
		['nomic-embed-text', 'document', 'search_document: '],
		['nomic-embed-text', 'query', 'search_query: '],
		['nomic-embed-text:latest', 'document', 'search_document: '],
		['nomic-embed-text:v1.5', 'query', 'search_query: '],
		['mxbai-embed-large', 'document', ''],
		['mxbai-embed-large:latest', 'query', ''],
	] as const)('Labels text for %s as a %s with "%s".', (model, kind, expected) => {
		expect(prefixFor(model, kind)).toBe(expected);
	});
});

describe('createEmbedTexts', () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});

	it('Asks Ollama to embed the texts with the configured model and returns the vectors in order.', async () => {
		const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(json({ embeddings: [[1, 2], [3, 4]] }));

		await expect(createEmbedTexts(config)(['one', 'two'], 'document')).resolves.toEqual([[1, 2], [3, 4]]);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock.mock.calls[0]?.[0]).toBe('http://ollama.test:11434/api/embed');
		expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model: 'nomic-embed-text', input: ['search_document: one', 'search_document: two'] }),
		});
	});

	it('Labels a question differently from a document passage, as the model expects.', async () => {
		const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(json({ embeddings: [[1]] }));

		await createEmbedTexts(config)(['How do I win?'], 'query');

		expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
			model: 'nomic-embed-text',
			input: ['search_query: How do I win?'],
		});
	});

	it('Sends the text unchanged to a model that has no labels.', async () => {
		const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(json({ embeddings: [[1]] }));

		await createEmbedTexts({ ...config, ollamaEmbeddingModel: 'mxbai-embed-large' })(['one'], 'document');

		expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ model: 'mxbai-embed-large', input: ['one'] });
	});

	it('Does not call Ollama when there is nothing to embed.', async () => {
		const fetchMock = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('should not be called'));

		await expect(createEmbedTexts(config)([], 'document')).resolves.toEqual([]);

		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('Sends a long list in batches and keeps the vectors in order.', async () => {
		const texts = Array.from({ length: EMBED_BATCH_SIZE + 1 }, (_value, index) => `text ${index}`);
		const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			const { input } = JSON.parse(String(init?.body)) as { input: string[] };

			return json({ embeddings: input.map((text) => [Number(text.replace('search_document: text ', ''))]) });
		});

		const vectors = await createEmbedTexts(config)(texts, 'document');

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(vectors).toEqual(texts.map((_text, index) => [index]));
	});

	it('Cancels the request and lets the caller own reason through when the caller aborts.', async () => {
		hangUntilAborted();
		const controller = new AbortController();
		const reason = new Error('client gone');
		const pending = createEmbedTexts(config)(['one'], 'document', controller.signal);

		controller.abort(reason);

		await expect(pending).rejects.toBe(reason);
	});

	it('Reports Ollama as unavailable when it takes longer than the timeout.', async () => {
		hangUntilAborted();

		await expect(createEmbedTexts({ ...config, ollamaTimeoutMs: 10 })(['one'], 'document')).rejects.toBeInstanceOf(
			EmbeddingUnavailableError,
		);
	});

	it('Reports Ollama as unavailable, with the cause, when it cannot be reached.', async () => {
		const cause = new Error('connect ECONNREFUSED');

		jest.spyOn(globalThis, 'fetch').mockRejectedValue(cause);

		const failure = await createEmbedTexts(config)(['one'], 'document').catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(EmbeddingUnavailableError);
		expect((failure as Error).message).toMatch(/"nomic-embed-text" at http:\/\/ollama\.test:11434 failed: .*ECONNREFUSED/);
		expect((failure as Error).cause).toBe(cause);
	});

	it('Reports the reason Ollama gives when it returns an error status.', async () => {
		jest.spyOn(globalThis, 'fetch').mockResolvedValue(json({ error: 'model "nomic-embed-text" not found' }, 404));

		await expect(createEmbedTexts(config)(['one'], 'document')).rejects.toThrow(
			/failed: .*status 404: .*nomic-embed-text.* not found/,
		);
	});

	it.each([
		['a non-object payload', 'nope'],
		['a payload without embeddings', {}],
		['embeddings that are not a list', { embeddings: 'x' }],
		['fewer embeddings than inputs', { embeddings: [] }],
		['an embedding that is not a list', { embeddings: ['x'] }],
		['an empty embedding', { embeddings: [[]] }],
		['an embedding with a non-number', { embeddings: [[1, 'a']] }],
	])('Reports Ollama as unavailable for %s.', async (_label, body) => {
		jest.spyOn(globalThis, 'fetch').mockResolvedValue(json(body));

		const failure = await createEmbedTexts(config)(['one'], 'document').catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(EmbeddingUnavailableError);
		expect((failure as Error).message).toMatch(/Ollama response/);
	});
});
