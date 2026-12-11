import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../../config.ts';
import { isEnoent } from '../../utils/isEnoent.ts';
import { isGeneratedId } from '../../utils/isGeneratedId.ts';
import { isRecord } from '../../utils/isRecord.ts';
import { projectDocumentsDirectory } from '../projects/storage.ts';
import type { DocumentChunk } from './chunking.ts';
import { CHUNKS_NAME, EMBEDDINGS_NAME } from './storage.ts';

export type SearchConfig = Pick<Config, 'dataDir' | 'ollamaEmbeddingModel'>;

export type ScoredChunk = {
	chunk: DocumentChunk;
	// Cosine similarity with the question: 1 is the same direction (same meaning), 0 is unrelated.
	score: number;
};

// The `limit` chunks of one project that are closest in meaning to the question vector, best first.
// The vector comes from embedding the question as a 'query' with the configured model.
export type SearchChunks = (projectId: string, vector: number[], limit: number) => Promise<ScoredChunk[]>;

// One document's chunks with their vectors, ready to compare.
type SearchableDocument = {
	chunks: DocumentChunk[];
	dimension: number;
	// Every vector scaled to length 1 and laid end to end, `dimension` numbers per chunk, in chunk order.
	// With both sides at length 1, cosine similarity is a plain dot product.
	vectors: Float32Array;
};

const isNumberArray = (value: unknown): value is number[] =>
	Array.isArray(value) && value.every((entry) => typeof entry === 'number');

const isChunk = (value: unknown): value is DocumentChunk =>
	isRecord(value) &&
	typeof value.id === 'string' &&
	typeof value.projectId === 'string' &&
	typeof value.documentId === 'string' &&
	typeof value.filename === 'string' &&
	typeof value.page === 'number' &&
	typeof value.position === 'number' &&
	typeof value.text === 'string';

type StoredVector = { chunkId: string; vector: number[] };

const isStoredVector = (value: unknown): value is StoredVector =>
	isRecord(value) && typeof value.chunkId === 'string' && isNumberArray(value.vector);

// Undefined when the file is not there: documents uploaded before embeddings existed have none.
const readJson = async (filePath: string): Promise<unknown> => {
	try {
		return JSON.parse(await fs.readFile(filePath, 'utf8'));
	} catch (error) {
		if (isEnoent(error)) {
			return undefined;
		}

		throw error;
	}
};

// Scales a vector to length 1. A vector of all zeros has no direction, so it stays zeros and matches nothing.
const unitLength = (vector: number[]): number[] => {
	const length = Math.hypot(...vector);

	return vector.map((entry) => (length === 0 ? 0 : entry / length));
};

// Ollama calls a model `name` or `name:latest` interchangeably (`ollama list` prints the second), so they
// are the same model. Any other tag can be different weights and stays different.
const sameModel = (left: string, right: string): boolean => left.replace(/:latest$/, '') === right.replace(/:latest$/, '');

// Null when the document cannot be searched with this model: it has no vectors, or they were made by another model.
// Both are logged once, because the document is then silently missing from every answer.
const loadDocument = async (directory: string, model: string): Promise<SearchableDocument | null> => {
	const [chunksFile, embeddingsFile] = await Promise.all([
		readJson(path.join(directory, CHUNKS_NAME)),
		readJson(path.join(directory, EMBEDDINGS_NAME)),
	]);

	// No chunks means the document was deleted while it was being read. There is nothing to search or to warn about.
	if (chunksFile === undefined) {
		return null;
	}

	if (embeddingsFile === undefined) {
		console.warn(`Document "${path.basename(directory)}" has no embeddings, so it is left out of search. Upload it again.`);

		return null;
	}

	if (!isRecord(chunksFile) || !Array.isArray(chunksFile.chunks) || !chunksFile.chunks.every(isChunk)) {
		throw new Error(`Invalid chunks in "${directory}".`);
	}

	if (!isRecord(embeddingsFile) || typeof embeddingsFile.model !== 'string' || !Array.isArray(embeddingsFile.embeddings) || !embeddingsFile.embeddings.every(isStoredVector)) {
		throw new Error(`Invalid embeddings in "${directory}".`);
	}

	// Vectors made by another model mean something else and cannot be compared with this model's.
	if (!sameModel(embeddingsFile.model, model)) {
		console.warn(
			`Document "${path.basename(directory)}" was embedded with "${embeddingsFile.model}", not "${model}", so it is left out of search. Upload it again.`,
		);

		return null;
	}

	const chunksById = new Map(chunksFile.chunks.map((chunk) => [chunk.id, chunk]));
	const stored = embeddingsFile.embeddings;
	const dimension = stored[0]?.vector.length ?? 0;
	const chunks: DocumentChunk[] = [];
	const vectors = new Float32Array(stored.length * dimension);

	stored.forEach(({ chunkId, vector }, index) => {
		const chunk = chunksById.get(chunkId);

		if (chunk === undefined || vector.length !== dimension) {
			throw new Error(`Embeddings in "${directory}" do not match its chunks.`);
		}

		chunks.push(chunk);
		vectors.set(unitLength(vector), index * dimension);
	});

	return { chunks, dimension, vectors };
};

const score = ({ vectors, dimension }: SearchableDocument, index: number, query: number[]): number => {
	const start = index * dimension;

	return query.reduce((total, entry, position) => total + entry * (vectors[start + position] as number), 0);
};

// Finds chunks by comparing the question's vector with every stored vector, one project at a time.
// That is exact, and at a few thousand chunks it takes milliseconds, so no vector database is needed.
// Documents never change once stored, so each is read once and kept in memory. Every search lists the
// project's documents first: new ones are loaded and deleted ones are dropped, with nothing to invalidate.
export const createSearchChunks = ({ dataDir, ollamaEmbeddingModel }: SearchConfig): SearchChunks => {
	// project id -> document id -> its vectors (null when it cannot be searched with this model).
	// The load itself is kept, not just its result, so searches that arrive together share one read.
	const cache = new Map<string, Map<string, Promise<SearchableDocument | null>>>();

	const documentsOf = async (projectId: string): Promise<(SearchableDocument | null)[]> => {
		const documentsDir = projectDocumentsDirectory(dataDir, projectId);
		let names: string[];

		try {
			names = await fs.readdir(documentsDir);
		} catch (error) {
			if (isEnoent(error)) {
				cache.delete(projectId);

				return [];
			}

			throw error;
		}

		// Entries that are not document ids are skipped: the NAS adds folders such as @eaDir.
		const ids = new Set(names.filter(isGeneratedId));
		const loads = cache.get(projectId) ?? new Map<string, Promise<SearchableDocument | null>>();

		cache.set(projectId, loads);

		for (const id of loads.keys()) {
			if (!ids.has(id)) {
				loads.delete(id);
			}
		}

		for (const id of ids) {
			if (!loads.has(id)) {
				const load = loadDocument(path.join(documentsDir, id), ollamaEmbeddingModel);

				loads.set(id, load);
				// A damaged document is not remembered, so it is read again once it has been fixed.
				// The others stay cached, so one bad file does not make every search read the rest again.
				load.catch(() => loads.delete(id));
			}
		}

		return Promise.all([...ids].map((id) => loads.get(id) as Promise<SearchableDocument | null>));
	};

	return async (projectId, vector, limit) => {
		const documents = await documentsOf(projectId);
		const query = unitLength(vector);
		const scored: ScoredChunk[] = [];

		for (const document of documents) {
			if (document === null || document.chunks.length === 0) {
				continue;
			}

			if (document.dimension !== query.length) {
				throw new Error(`The question vector has ${query.length} numbers but stored vectors have ${document.dimension}.`);
			}

			document.chunks.forEach((chunk, index) => {
				scored.push({ chunk, score: score(document, index, query) });
			});
		}

		return scored.sort((left, right) => right.score - left.score).slice(0, Math.max(limit, 0));
	};
};
