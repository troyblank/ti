import type { Config } from '../../config.ts';
import { isRecord } from '../../utils/isRecord.ts';

export type EmbeddingConfig = Pick<Config, 'ollamaUrl' | 'ollamaEmbeddingModel' | 'ollamaTimeoutMs'>;

// A passage from a document, or a question asked about the documents. Some models are trained to
// expect each marked differently, so the two are embedded differently and can then be compared.
export type EmbeddingKind = 'document' | 'query';

// Turns each text into a vector, in the same order. Aborting the signal cancels the request in flight.
export type EmbedTexts = (texts: string[], kind: EmbeddingKind, signal?: AbortSignal) => Promise<number[][]>;

// The embedding model could not be used: Ollama is unreachable or timed out, the model was never pulled,
// or the reply was not usable. Not raised when the caller cancelled the request on purpose.
export class EmbeddingUnavailableError extends Error {}

// nomic-embed-text is trained with these labels in front of the text; without them search quality drops.
// Other models are used as they come. The prefix follows from the model name, which is stored with the
// vectors, so the model name alone says how the stored text was labeled.
const PREFIXES: Record<string, Record<EmbeddingKind, string>> = {
	'nomic-embed-text': { document: 'search_document: ', query: 'search_query: ' },
};

// Ollama names a model `name` or `name:tag`; both are the same model here.
export const prefixFor = (model: string, kind: EmbeddingKind): string =>
	PREFIXES[model.replace(/:.*$/, '')]?.[kind] ?? '';

// Chunks are sent to Ollama in groups, so a long rulebook is not one huge request that has to finish
// inside a single timeout, and Ollama never holds hundreds of inputs at once.
export const EMBED_BATCH_SIZE = 32;

const isVector = (value: unknown): value is number[] =>
	Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'number');

// Ollama's embed response is `{ embeddings: [[...], ...] }`, one vector per input, in order.
const readEmbeddings = (body: unknown, expected: number): number[][] => {
	if (!isRecord(body) || !Array.isArray(body.embeddings) || body.embeddings.length !== expected) {
		throw new Error('Ollama response did not include one embedding per input.');
	}

	const embeddings: unknown[] = body.embeddings;

	if (!embeddings.every(isVector)) {
		throw new Error('Ollama response included an embedding that is not a list of numbers.');
	}

	return embeddings;
};

const embedBatch = async (
	{ ollamaUrl, ollamaEmbeddingModel, ollamaTimeoutMs }: EmbeddingConfig,
	texts: string[],
	signal: AbortSignal | undefined,
): Promise<number[][]> => {
	const deadline = AbortSignal.timeout(ollamaTimeoutMs);

	try {
		const response = await fetch(`${ollamaUrl}/api/embed`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model: ollamaEmbeddingModel, input: texts }),
			signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
		});

		if (!response.ok) {
			// Reading the body releases the connection and keeps Ollama's reason
			// (e.g. a model that was never pulled) in the log.
			const detail = await response.text();

			throw new Error(`status ${response.status}: ${detail}`);
		}

		return readEmbeddings(await response.json(), texts.length);
	} catch (error) {
		// The caller gave up. Let its own reason through so it can tell this from a failure.
		if (signal?.aborted) {
			throw error;
		}

		throw new EmbeddingUnavailableError(`Embedding with "${ollamaEmbeddingModel}" at ${ollamaUrl} failed: ${String(error)}`, {
			cause: error,
		});
	}
};

// Embeds with the configured local model, so document text never leaves the machine running Ollama.
export const createEmbedTexts =
	(config: EmbeddingConfig): EmbedTexts =>
	async (texts, kind, signal) => {
		const prefix = prefixFor(config.ollamaEmbeddingModel, kind);
		const vectors: number[][] = [];

		for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
			const batch = texts.slice(start, start + EMBED_BATCH_SIZE).map((text) => `${prefix}${text}`);

			vectors.push(...(await embedBatch(config, batch, signal)));
		}

		return vectors;
	};
