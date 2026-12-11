import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { projectDocumentsDirectory } from '../projects/storage.ts';
import { createSearchChunks, type SearchChunks } from './search.ts';

const MODEL = 'nomic-embed-text';

type StoredChunk = { text: string; vector: number[]; page?: number };

// Writes a document the way an upload does: chunks.json and embeddings.json under the project.
const writeDocument = async (
	dataDir: string,
	projectId: string,
	chunks: StoredChunk[],
	{ model = MODEL, documentId = randomUUID() }: { model?: string; documentId?: string } = {},
): Promise<string> => {
	const directory = path.join(projectDocumentsDirectory(dataDir, projectId), documentId);
	const stored = chunks.map(({ text, page = 1 }, position) => ({
		id: `${documentId}:${position}`,
		projectId,
		documentId,
		filename: 'rules.pdf',
		page,
		position,
		text,
	}));

	await fs.mkdir(directory, { recursive: true });
	await fs.writeFile(path.join(directory, 'chunks.json'), JSON.stringify({ size: 1000, overlap: 150, chunks: stored }));
	await fs.writeFile(
		path.join(directory, 'embeddings.json'),
		JSON.stringify({ model, embeddings: stored.map((chunk, index) => ({ chunkId: chunk.id, vector: chunks[index]?.vector })) }),
	);

	return directory;
};

describe('createSearchChunks', () => {
	let dataDir: string;
	let projectId: string;
	let search: SearchChunks;
	let warn: jest.SpiedFunction<typeof console.warn>;

	beforeEach(async () => {
		dataDir = await fs.mkdtemp(path.join(tmpdir(), 'ti-search-'));
		projectId = randomUUID();
		search = createSearchChunks({ dataDir, ollamaEmbeddingModel: MODEL });
		warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
	});

	afterEach(async () => {
		jest.restoreAllMocks();
		await fs.rm(dataDir, { recursive: true, force: true });
	});

	const texts = (results: { chunk: { text: string } }[]): string[] => results.map(({ chunk }) => chunk.text);

	it('Returns the chunks closest in meaning first, with their scores.', async () => {
		await writeDocument(dataDir, projectId, [
			{ text: 'opposite', vector: [-1, 0] },
			{ text: 'same', vector: [1, 0] },
			{ text: 'unrelated', vector: [0, 1] },
			{ text: 'near', vector: [1, 1] },
		]);

		const results = await search(projectId, [1, 0], 10);

		expect(texts(results)).toEqual(['same', 'near', 'unrelated', 'opposite']);
		expect(results.map(({ score }) => score)).toEqual([
			expect.closeTo(1, 5),
			expect.closeTo(Math.SQRT1_2, 5),
			expect.closeTo(0, 5),
			expect.closeTo(-1, 5),
		]);
	});

	it('Returns the whole stored chunk, so its document and page can be cited.', async () => {
		const documentId = randomUUID();

		await writeDocument(dataDir, projectId, [{ text: 'Free movement costs one action.', vector: [1, 0], page: 7 }], { documentId });

		await expect(search(projectId, [1, 0], 1)).resolves.toEqual([
			{
				chunk: {
					id: `${documentId}:0`,
					projectId,
					documentId,
					filename: 'rules.pdf',
					page: 7,
					position: 0,
					text: 'Free movement costs one action.',
				},
				score: expect.closeTo(1, 5),
			},
		]);
	});

	it('Compares direction, not size, so a long vector scores the same as a short one.', async () => {
		await writeDocument(dataDir, projectId, [{ text: 'big', vector: [500, 0] }]);

		const [result] = await search(projectId, [0.001, 0], 1);

		expect(result?.score).toBeCloseTo(1, 5);
	});

	it('Returns at most `limit` chunks.', async () => {
		await writeDocument(dataDir, projectId, [
			{ text: 'a', vector: [1, 0] },
			{ text: 'b', vector: [1, 1] },
			{ text: 'c', vector: [0, 1] },
		]);

		expect(texts(await search(projectId, [1, 0], 2))).toEqual(['a', 'b']);
		await expect(search(projectId, [1, 0], 0)).resolves.toEqual([]);
		await expect(search(projectId, [1, 0], -3)).resolves.toEqual([]);
	});

	it('Searches every document in the project together.', async () => {
		await writeDocument(dataDir, projectId, [{ text: 'rulebook far', vector: [0, 1] }]);
		await writeDocument(dataDir, projectId, [{ text: 'faq near', vector: [1, 0.1] }]);

		expect(texts(await search(projectId, [1, 0], 5))).toEqual(['faq near', 'rulebook far']);
	});

	it('Never returns chunks from another project.', async () => {
		const otherProject = randomUUID();

		await writeDocument(dataDir, projectId, [{ text: 'mine', vector: [0, 1] }]);
		await writeDocument(dataDir, otherProject, [{ text: 'theirs', vector: [1, 0] }]);

		expect(texts(await search(projectId, [1, 0], 5))).toEqual(['mine']);
		expect(texts(await search(otherProject, [1, 0], 5))).toEqual(['theirs']);
	});

	it('Returns nothing for a project with no documents.', async () => {
		await expect(search(projectId, [1, 0], 5)).resolves.toEqual([]);
	});

	it('Skips documents that cannot be searched with the configured model.', async () => {
		await writeDocument(dataDir, projectId, [{ text: 'usable', vector: [1, 0] }]);
		// Made by another model, so its numbers mean something else.
		await writeDocument(dataDir, projectId, [{ text: 'other model', vector: [1, 0, 0] }], { model: 'mxbai-embed-large' });
		// A PDF with no text stores an empty list of vectors.
		await writeDocument(dataDir, projectId, []);

		// Uploaded before embeddings existed: has chunks but no vectors.
		const legacy = await writeDocument(dataDir, projectId, [{ text: 'legacy', vector: [1, 0] }]);

		await fs.rm(path.join(legacy, 'embeddings.json'));

		// Removed between listing the project and reading it.
		const vanishing = await writeDocument(dataDir, projectId, [{ text: 'vanishing', vector: [1, 0] }]);

		await fs.rm(path.join(vanishing, 'chunks.json'));

		// The NAS adds folders such as @eaDir next to real documents.
		await fs.mkdir(path.join(projectDocumentsDirectory(dataDir, projectId), '@eaDir'));

		expect(texts(await search(projectId, [1, 0], 5))).toEqual(['usable']);

		// The two documents a person has to act on are named in the log. Deleted and empty ones are not.
		expect(warn).toHaveBeenCalledTimes(2);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining(`"${path.basename(legacy)}" has no embeddings`));
		expect(warn).toHaveBeenCalledWith(expect.stringContaining('was embedded with "mxbai-embed-large", not "nomic-embed-text"'));
	});

	it.each([
		['nomic-embed-text:latest', 'nomic-embed-text'],
		['nomic-embed-text', 'nomic-embed-text:latest'],
		['nomic-embed-text:latest', 'nomic-embed-text:latest'],
	])('Treats a document embedded with "%s" as made by the configured "%s".', async (stored, configured) => {
		await writeDocument(dataDir, projectId, [{ text: 'same model', vector: [1, 0] }], { model: stored });

		const searchWith = createSearchChunks({ dataDir, ollamaEmbeddingModel: configured });

		expect(texts(await searchWith(projectId, [1, 0], 5))).toEqual(['same model']);
		expect(warn).not.toHaveBeenCalled();
	});

	it('Does not treat another tag of the model as the same model, since its weights can differ.', async () => {
		await writeDocument(dataDir, projectId, [{ text: 'other tag', vector: [1, 0] }], { model: 'nomic-embed-text:v1.5' });

		expect(await search(projectId, [1, 0], 5)).toEqual([]);
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it('Scores a chunk with an all-zero vector as 0 instead of failing.', async () => {
		await writeDocument(dataDir, projectId, [{ text: 'blank', vector: [0, 0] }]);

		const [result] = await search(projectId, [1, 0], 1);

		expect(result?.score).toBe(0);
	});

	it('Fails when the question vector is not the size of the stored vectors.', async () => {
		await writeDocument(dataDir, projectId, [{ text: 'two numbers', vector: [1, 0] }]);

		await expect(search(projectId, [1, 0, 0], 1)).rejects.toThrow('The question vector has 3 numbers but stored vectors have 2.');
	});

	describe('with stored files that are damaged', () => {
		const writeRaw = async (chunks: unknown, embeddings: unknown): Promise<void> => {
			const directory = path.join(projectDocumentsDirectory(dataDir, projectId), randomUUID());

			await fs.mkdir(directory, { recursive: true });
			await fs.writeFile(path.join(directory, 'chunks.json'), JSON.stringify(chunks));
			await fs.writeFile(path.join(directory, 'embeddings.json'), JSON.stringify(embeddings));
		};

		const chunk = { id: 'a:0', projectId: 'p', documentId: 'a', filename: 'f.pdf', page: 1, position: 0, text: 't' };

		it.each([
			['chunks.json is not a list of chunks', { chunks: [{ id: 'a:0' }] }, { model: MODEL, embeddings: [] }, 'Invalid chunks'],
			['chunks.json has no chunks', {}, { model: MODEL, embeddings: [] }, 'Invalid chunks'],
			['embeddings.json has no model', { chunks: [chunk] }, { embeddings: [] }, 'Invalid embeddings'],
			['embeddings.json holds a vector that is not numbers', { chunks: [chunk] }, { model: MODEL, embeddings: [{ chunkId: 'a:0', vector: ['x'] }] }, 'Invalid embeddings'],
			['a vector belongs to no chunk', { chunks: [chunk] }, { model: MODEL, embeddings: [{ chunkId: 'zzz:0', vector: [1] }] }, 'do not match its chunks'],
			[
				'vectors differ in size',
				{ chunks: [chunk, { ...chunk, id: 'a:1', position: 1 }] },
				{
					model: MODEL,
					embeddings: [
						{ chunkId: 'a:0', vector: [1, 0] },
						{ chunkId: 'a:1', vector: [1] },
					],
				},
				'do not match its chunks',
			],
		])('Fails when %s.', async (_name, chunks, embeddings, message) => {
			await writeRaw(chunks, embeddings);

			await expect(search(projectId, [1, 0], 1)).rejects.toThrow(message);
		});

		it('Fails when a file is not JSON.', async () => {
			const directory = await writeDocument(dataDir, projectId, [{ text: 'a', vector: [1, 0] }]);

			await fs.writeFile(path.join(directory, 'embeddings.json'), '{ not json');

			await expect(search(projectId, [1, 0], 1)).rejects.toThrow(SyntaxError);
		});

		it('Fails when the documents folder cannot be listed.', async () => {
			const documentsDir = projectDocumentsDirectory(dataDir, projectId);

			await fs.mkdir(path.dirname(documentsDir), { recursive: true });
			await fs.writeFile(documentsDir, 'not a folder');

			await expect(search(projectId, [1, 0], 1)).rejects.toThrow();
		});
	});

	describe('keeping documents in memory', () => {
		it('Finds documents uploaded after an earlier search.', async () => {
			await writeDocument(dataDir, projectId, [{ text: 'first', vector: [1, 0] }]);
			expect(texts(await search(projectId, [1, 0], 5))).toEqual(['first']);

			await writeDocument(dataDir, projectId, [{ text: 'second', vector: [1, 0.5] }]);
			expect(texts(await search(projectId, [1, 0], 5))).toEqual(['first', 'second']);
		});

		it('Stops returning a document once it is deleted.', async () => {
			const keep = await writeDocument(dataDir, projectId, [{ text: 'keep', vector: [1, 0] }]);
			const remove = await writeDocument(dataDir, projectId, [{ text: 'remove', vector: [0.9, 0.1] }]);

			expect(texts(await search(projectId, [1, 0], 5))).toEqual(['keep', 'remove']);

			await fs.rm(remove, { recursive: true });
			expect(texts(await search(projectId, [1, 0], 5))).toEqual(['keep']);

			await fs.rm(path.dirname(keep), { recursive: true });
			await expect(search(projectId, [1, 0], 5)).resolves.toEqual([]);
		});

		it('Reads each document from disk once.', async () => {
			const directory = await writeDocument(dataDir, projectId, [{ text: 'cached', vector: [1, 0] }]);

			await search(projectId, [1, 0], 5);
			// Documents never change once stored. If this one did, the search would not see it.
			await fs.rm(path.join(directory, 'embeddings.json'));

			expect(texts(await search(projectId, [1, 0], 5))).toEqual(['cached']);
		});

		it('Reads a document once when searches arrive together.', async () => {
			// A document from another model is logged each time it is read, so the log counts the reads.
			await writeDocument(dataDir, projectId, [{ text: 'other model', vector: [1, 0] }], { model: 'mxbai-embed-large' });

			await Promise.all([search(projectId, [1, 0], 5), search(projectId, [1, 0], 5), search(projectId, [1, 0], 5)]);

			expect(warn).toHaveBeenCalledTimes(1);
		});

		it('Keeps the documents that loaded when another is damaged, and reads the damaged one again once fixed.', async () => {
			const good = await writeDocument(dataDir, projectId, [{ text: 'good', vector: [1, 0] }]);
			const damaged = await writeDocument(dataDir, projectId, [{ text: 'damaged', vector: [0.5, 0.5] }]);
			const fixedEmbeddings = await fs.readFile(path.join(damaged, 'embeddings.json'), 'utf8');

			await fs.writeFile(path.join(damaged, 'embeddings.json'), '{ not json');
			await expect(search(projectId, [1, 0], 5)).rejects.toThrow(SyntaxError);

			// If the good document were read again it would now be logged and left out.
			await fs.rm(path.join(good, 'embeddings.json'));
			await fs.writeFile(path.join(damaged, 'embeddings.json'), fixedEmbeddings);

			expect(texts(await search(projectId, [1, 0], 5))).toEqual(['good', 'damaged']);
			expect(warn).not.toHaveBeenCalled();
		});

		it('Remembers a document that cannot be searched, so it is not read again.', async () => {
			const directory = await writeDocument(dataDir, projectId, [{ text: 'other model', vector: [1, 0] }], { model: 'mxbai-embed-large' });

			expect(await search(projectId, [1, 0], 5)).toEqual([]);

			await fs.writeFile(
				path.join(directory, 'embeddings.json'),
				JSON.stringify({ model: MODEL, embeddings: [{ chunkId: `${path.basename(directory)}:0`, vector: [1, 0] }] }),
			);

			expect(await search(projectId, [1, 0], 5)).toEqual([]);
		});
	});
});
