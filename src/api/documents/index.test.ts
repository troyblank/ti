import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { createApp } from '../../app.ts';
import { errorHandler } from '../../middleware/errors.ts';
import { buildPdf } from '../../testing/buildPdf.ts';
import { buildScannedPdf } from '../../testing/buildScannedPdf.ts';
import { mockEmbeddings } from '../../testing/mockEmbeddings.ts';
import { isEnoent } from '../../utils/isEnoent.ts';
import { setRequestProject } from '../projects/requestProject.ts';
import { EmbeddingUnavailableError, type EmbedTexts } from './embeddings.ts';
import { UnreadablePdfError } from './extraction.ts';
import type { RecognizePages } from './ocr.ts';
import { createDocumentsRouter, displayFilename } from './index.ts';

const PDF = buildPdf(['Free movement costs one action.']);
const STORED_FILES = ['chunks.json', 'embeddings.json', 'metadata.json', 'original.pdf', 'text.json'];

const configFor = (dataDir: string, maxPdfBytes = 1024 * 1024) => ({
	corsOrigins: ['http://localhost:5173'],
	ollamaUrl: 'http://ollama.test:11434',
	ollamaModel: 'llama3.2:3b',
	ollamaEmbeddingModel: 'nomic-embed-text',
	ollamaTimeoutMs: 60_000,
	dataDir,
	maxPdfBytes,
});

// A readable PDF whose %PDF- marker starts `offset` bytes into the file.
const pdfWithMarkerAt = (offset: number): Buffer => Buffer.concat([Buffer.alloc(offset, 0x20), PDF]);

// Only has the marker, so the upload check passes but there is nothing to read.
const markerOnlyAt = (offset: number): Buffer => {
	const bytes = Buffer.alloc(offset + '%PDF-'.length, 0x20);

	bytes.set(Buffer.from('%PDF-'), offset);

	return bytes;
};

const listDocuments = async (root: string, folder = 'documents'): Promise<string[]> => {
	try {
		return await fs.readdir(path.join(root, folder));
	} catch (error) {
		if (isEnoent(error)) {
			return [];
		}

		throw error;
	}
};

const waitFor = async (condition: () => Promise<boolean>) => {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		if (await condition()) {
			return;
		}

		await new Promise((resolve) => setTimeout(resolve, 10));
	}

	throw new Error('Condition was not met in time.');
};

// Uploads embed their chunks with Ollama; tests answer that request instead of needing a model.
beforeEach(() => {
	mockEmbeddings();
});

describe('displayFilename', () => {
	it.each([
		['the name is empty', ''],
		['the name is blank', '   '],
		['the name is a dot', '.'],
		['the name is a parent directory', '..'],
		['the name is only a directory', '/'],
	])('Uses document.pdf when %s.', (_label, original) => {
		expect(displayFilename(original)).toBe('document.pdf');
	});

	it('Keeps the file name and drops any directory.', () => {
		expect(displayFilename('../../rules.pdf')).toBe('rules.pdf');
		expect(displayFilename('rules.pdf')).toBe('rules.pdf');
	});

	it('Leaves a name of 255 characters unchanged and shortens a longer one.', () => {
		const atLimit = 'a'.repeat(255);
		const tooLong = `${'b'.repeat(300)}.pdf`;

		expect(displayFilename(atLimit)).toBe(atLimit);
		expect(displayFilename(tooLong)).toBe(tooLong.slice(0, 255));
		expect(displayFilename(tooLong)).toHaveLength(255);
	});
});

describe('GET /api/projects/:projectId/documents', () => {
	let dataDir: string;
	let app: ReturnType<typeof createApp>;
	let projectId: string;

	const documentsUrl = () => `/api/projects/${projectId}/documents`;
	const documentsFolder = () => path.join(dataDir, 'projects', projectId, 'documents');

	// Writes a stored document directly, so a test controls its metadata exactly.
	const storeDocument = async (metadata: Record<string, unknown>, id = String(metadata.id)) => {
		const directory = path.join(documentsFolder(), id);

		await fs.mkdir(directory, { recursive: true });
		await fs.writeFile(path.join(directory, 'metadata.json'), JSON.stringify(metadata));
	};

	const metadataFor = (id: string, uploadedAt: string, filename = 'rules.pdf') => ({
		id,
		filename,
		size: 1234,
		pageCount: 12,
		uploadedAt,
	});

	beforeEach(async () => {
		dataDir = await fs.mkdtemp(path.join(tmpdir(), 'ti-documents-list-'));
		app = createApp(configFor(dataDir));

		const created = await request(app).post('/api/projects').send({ name: 'Frosthaven' });

		projectId = created.body.id;
	});

	afterEach(async () => {
		jest.restoreAllMocks();
		await fs.rm(dataDir, { recursive: true, force: true });
	});

	it('Returns an empty list for a project with no documents.', async () => {
		const response = await request(app).get(documentsUrl());

		expect(response.status).toBe(200);
		expect(response.headers['content-type']).toMatch(/application\/json/);
		expect(response.body).toEqual([]);
	});

	it('Lists an uploaded PDF with the same details the upload returned.', async () => {
		const uploaded = await request(app).post(documentsUrl()).attach('file', PDF, 'rules.pdf');

		const response = await request(app).get(documentsUrl());

		expect(response.status).toBe(200);
		expect(response.body).toEqual([uploaded.body]);
	});

	it('Lists documents oldest first.', async () => {
		const first = randomUUID();
		const second = randomUUID();
		const third = randomUUID();

		await storeDocument(metadataFor(second, '2026-12-02T10:00:00.000Z', 'faq.pdf'));
		await storeDocument(metadataFor(third, '2026-12-03T10:00:00.000Z', 'errata.pdf'));
		await storeDocument(metadataFor(first, '2026-12-01T10:00:00.000Z', 'rules.pdf'));

		const response = await request(app).get(documentsUrl());

		expect(response.body.map((document: { id: string }) => document.id)).toEqual([first, second, third]);
	});

	it('Keeps documents uploaded at the same moment in a steady order.', async () => {
		const ids = [randomUUID(), randomUUID(), randomUUID()].sort();

		await storeDocument(metadataFor(ids[2], '2026-12-01T10:00:00.000Z'));
		await storeDocument(metadataFor(ids[0], '2026-12-01T10:00:00.000Z'));
		await storeDocument(metadataFor(ids[1], '2026-12-01T10:00:00.000Z'));

		const response = await request(app).get(documentsUrl());

		expect(response.body.map((document: { id: string }) => document.id)).toEqual(ids);
	});

	it('Lists only the documents of the project asked for.', async () => {
		const other = await request(app).post('/api/projects').send({ name: 'Gloomhaven' });

		await request(app).post(documentsUrl()).attach('file', PDF, 'mine.pdf');
		await request(app).post(`/api/projects/${other.body.id}/documents`).attach('file', PDF, 'theirs.pdf');

		const response = await request(app).get(documentsUrl());

		expect(response.body.map((document: { filename: string }) => document.filename)).toEqual(['mine.pdf']);
	});

	it('Does not list the text or the PDF itself, only the document details.', async () => {
		await request(app).post(documentsUrl()).attach('file', PDF, 'rules.pdf');

		const response = await request(app).get(documentsUrl());

		expect(Object.keys(response.body[0]).sort()).toEqual(['filename', 'id', 'pageCount', 'size', 'uploadedAt']);
	});

	it('Skips folders that are not documents, such as the ones a NAS adds.', async () => {
		const id = randomUUID();

		await storeDocument(metadataFor(id, '2026-12-01T10:00:00.000Z'));
		await fs.mkdir(path.join(documentsFolder(), '@eaDir'));
		await fs.writeFile(path.join(documentsFolder(), '.DS_Store'), 'junk');

		const response = await request(app).get(documentsUrl());

		expect(response.status).toBe(200);
		expect(response.body.map((document: { id: string }) => document.id)).toEqual([id]);
	});

	it('Lists a document stored before text extraction, without a page count, beside newer ones.', async () => {
		const oldId = randomUUID();
		const newId = randomUUID();

		await storeDocument({ id: oldId, filename: 'old.pdf', size: 99, uploadedAt: '2026-11-01T10:00:00.000Z' });
		await storeDocument(metadataFor(newId, '2026-12-01T10:00:00.000Z'));

		const response = await request(app).get(documentsUrl());

		expect(response.status).toBe(200);
		expect(response.body).toEqual([
			{ id: oldId, filename: 'old.pdf', size: 99, uploadedAt: '2026-11-01T10:00:00.000Z' },
			metadataFor(newId, '2026-12-01T10:00:00.000Z'),
		]);
	});

	it('Responds with a generic JSON 500 when a document\'s details are damaged.', async () => {
		const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
		const id = randomUUID();

		await storeDocument({ id, filename: 'rules.pdf' });

		const response = await request(app).get(documentsUrl());

		expect(response.status).toBe(500);
		expect(response.body).toEqual({ error: 'Internal Server Error' });
		expect(consoleError.mock.calls[0]?.[0]).toEqual(new Error(`Invalid document metadata in "${id}".`));
	});

	it.each([
		['the details name a different document', (id: string) => ({ ...metadataFor(id, '2026-12-01T10:00:00.000Z'), id: randomUUID() })],
		['the filename is not text', (id: string) => ({ ...metadataFor(id, '2026-12-01T10:00:00.000Z'), filename: 5 })],
		['the size is not a number', (id: string) => ({ ...metadataFor(id, '2026-12-01T10:00:00.000Z'), size: '5' })],
		['the page count is not a number', (id: string) => ({ ...metadataFor(id, '2026-12-01T10:00:00.000Z'), pageCount: '12' })],
		['the upload time is missing', (id: string) => ({ ...metadataFor(id, '2026-12-01T10:00:00.000Z'), uploadedAt: undefined })],
	])('Responds with a generic JSON 500 when %s.', async (_label, damaged) => {
		jest.spyOn(console, 'error').mockImplementation(() => {});
		const id = randomUUID();

		await storeDocument(damaged(id), id);

		const response = await request(app).get(documentsUrl());

		expect(response.status).toBe(500);
		expect(response.body).toEqual({ error: 'Internal Server Error' });
	});

	it('Responds with a generic JSON 500 when a document has no details file.', async () => {
		const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

		await fs.mkdir(path.join(documentsFolder(), randomUUID()), { recursive: true });

		const response = await request(app).get(documentsUrl());

		expect(response.status).toBe(500);
		expect(consoleError.mock.calls[0]?.[0]).toMatchObject({ code: 'ENOENT' });
	});

	it('Responds with a generic JSON 500 when the documents folder cannot be read.', async () => {
		const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

		await fs.mkdir(path.dirname(documentsFolder()), { recursive: true });
		await fs.writeFile(documentsFolder(), 'not a directory');

		const response = await request(app).get(documentsUrl());

		expect(response.status).toBe(500);
		expect(consoleError.mock.calls[0]?.[0]).toMatchObject({ code: 'ENOTDIR' });
	});

	it('Responds with a JSON 404 when the project does not exist.', async () => {
		const response = await request(app).get(`/api/projects/${randomUUID()}/documents`);

		expect(response.status).toBe(404);
		expect(response.body).toEqual({ error: 'Not Found' });
	});

	it('Responds with a JSON 404 when the project id is not a UUID.', async () => {
		const response = await request(app).get('/api/projects/not-a-uuid/documents');

		expect(response.status).toBe(404);
		expect(response.body).toEqual({ error: 'Not Found' });
	});
});

describe('DELETE /api/projects/:projectId/documents/:documentId', () => {
	let dataDir: string;
	let app: ReturnType<typeof createApp>;
	let projectId: string;

	const documentsUrl = (id = projectId) => `/api/projects/${id}/documents`;
	const upload = async (id = projectId) => {
		const response = await request(app).post(documentsUrl(id)).attach('file', PDF, 'rules.pdf');

		return String(response.body.id);
	};
	const listed = async (id = projectId) => (await request(app).get(documentsUrl(id))).body as { id: string }[];

	beforeEach(async () => {
		dataDir = await fs.mkdtemp(path.join(tmpdir(), 'ti-documents-delete-'));
		app = createApp(configFor(dataDir));

		const created = await request(app).post('/api/projects').send({ name: 'Frosthaven' });

		projectId = created.body.id;
	});

	afterEach(async () => {
		jest.restoreAllMocks();
		await fs.rm(dataDir, { recursive: true, force: true });
	});

	it('Removes the document and every file stored with it, and responds 204 with no body.', async () => {
		const id = await upload();
		const directory = path.join(dataDir, 'projects', projectId, 'documents', id);

		expect(await fs.readdir(directory)).not.toEqual([]);

		const response = await request(app).delete(`${documentsUrl()}/${id}`);

		expect(response.status).toBe(204);
		expect(response.text).toBe('');
		await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
		expect(await listed()).toEqual([]);
	});

	it('Leaves nothing behind in the incoming folder.', async () => {
		const id = await upload();

		await request(app).delete(`${documentsUrl()}/${id}`);

		expect(await fs.readdir(path.join(dataDir, 'incoming'))).toEqual([]);
	});

	it('Keeps the project\'s other documents.', async () => {
		const first = await upload();
		const second = await upload();

		await request(app).delete(`${documentsUrl()}/${first}`);

		expect((await listed()).map(({ id }) => id)).toEqual([second]);
	});

	it('Responds 404 the second time the same document is deleted.', async () => {
		const id = await upload();

		await request(app).delete(`${documentsUrl()}/${id}`);

		const response = await request(app).delete(`${documentsUrl()}/${id}`);

		expect(response.status).toBe(404);
		expect(response.body).toEqual({ error: 'Not Found' });
	});

	it('Responds 404 for a document id that does not exist.', async () => {
		const response = await request(app).delete(`${documentsUrl()}/${randomUUID()}`);

		expect(response.status).toBe(404);
	});

	it.each(['..', 'not-an-id', '%2e%2e%2f%2e%2e', 'project.json'])('Responds 404 and touches nothing for the id "%s".', async (id) => {
		const kept = await upload();

		const response = await request(app).delete(`${documentsUrl()}/${id}`);

		expect(response.status).toBe(404);
		expect((await listed()).map(({ id: listedId }) => listedId)).toEqual([kept]);
	});

	it('Accepts an uppercased document id, as it does for project ids.', async () => {
		const id = await upload();

		const response = await request(app).delete(`${documentsUrl()}/${id.toUpperCase()}`);

		expect(response.status).toBe(204);
		expect(await listed()).toEqual([]);
	});

	it('Cannot delete a document that belongs to another project.', async () => {
		const id = await upload();
		const other = (await request(app).post('/api/projects').send({ name: 'Gloomhaven' })).body.id as string;

		const response = await request(app).delete(`${documentsUrl(other)}/${id}`);

		expect(response.status).toBe(404);
		expect((await listed()).map(({ id: listedId }) => listedId)).toEqual([id]);
	});

	it('Responds 404 when the project does not exist.', async () => {
		const response = await request(app).delete(`${documentsUrl(randomUUID())}/${randomUUID()}`);

		expect(response.status).toBe(404);
	});

	it('Responds with a generic JSON 500 when the document cannot be removed.', async () => {
		const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
		const documents = path.join(dataDir, 'projects', projectId, 'documents');

		// A file where the documents folder should be makes the move fail with something other than "not found".
		await fs.writeFile(documents, 'not a directory');

		const response = await request(app).delete(`${documentsUrl()}/${randomUUID()}`);

		expect(response.status).toBe(500);
		expect(response.body).toEqual({ error: 'Internal Server Error' });
		expect(consoleError).toHaveBeenCalled();
	});
});

describe('POST /api/projects/:projectId/documents', () => {
	let dataDir: string;
	let app: ReturnType<typeof createApp>;
	let projectId: string;

	const uploadUrl = () => `/api/projects/${projectId}/documents`;
	const storedDirectory = (documentId: string) => path.join(dataDir, 'projects', projectId, 'documents', documentId);

	beforeEach(async () => {
		dataDir = await fs.mkdtemp(path.join(tmpdir(), 'ti-documents-'));
		app = createApp(configFor(dataDir));

		const created = await request(app).post('/api/projects').send({ name: 'Frosthaven' });

		expect(created.status).toBe(201);
		projectId = created.body.id;
	});

	afterEach(async () => {
		jest.restoreAllMocks();
		await fs.rm(dataDir, { recursive: true, force: true });
	});

	it('Stores an uploaded PDF and returns its id, name, size, page count, and upload time.', async () => {
		const response = await request(app).post(uploadUrl()).attach('file', PDF, 'rules.pdf');

		expect(response.status).toBe(201);
		expect(response.headers['content-type']).toMatch(/application\/json/);
		expect(response.body).toEqual({
			id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
			filename: 'rules.pdf',
			size: PDF.length,
			pageCount: 1,
			uploadedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
		});
		expect(new Date(response.body.uploadedAt).toISOString()).toBe(response.body.uploadedAt);
		expect(Math.abs(Date.now() - Date.parse(response.body.uploadedAt))).toBeLessThan(5000);

		const directory = storedDirectory(response.body.id);
		const stored = await fs.readFile(path.join(directory, 'original.pdf'));
		const metadata = JSON.parse(await fs.readFile(path.join(directory, 'metadata.json'), 'utf8'));

		expect(Buffer.compare(stored, PDF)).toBe(0);
		expect(metadata).toEqual(response.body);
		expect((await fs.readdir(directory)).sort()).toEqual(STORED_FILES);
		expect(await listDocuments(dataDir, 'incoming')).toEqual([]);
	});

	it('Saves the text of each page, numbered from 1, beside the PDF.', async () => {
		const rulebook = buildPdf(['Setup: place the board in the middle of the table.', 'Combat: roll two dice and add your strength.']);

		const response = await request(app).post(uploadUrl()).attach('file', rulebook, 'rules.pdf');

		expect(response.status).toBe(201);
		expect(response.body.pageCount).toBe(2);

		const text = JSON.parse(await fs.readFile(path.join(storedDirectory(response.body.id), 'text.json'), 'utf8'));

		expect(text).toEqual({
			pages: [
				{ page: 1, text: 'Setup: place the board in the middle of the table.' },
				{ page: 2, text: 'Combat: roll two dice and add your strength.' },
			],
		});
	});

	it('Stores the text as chunks that say which project, document, file and page they came from.', async () => {
		const rulebook = buildPdf(['Setup: place the board in the middle of the table.', '', 'Combat: roll two dice.']);

		const response = await request(app).post(uploadUrl()).attach('file', rulebook, 'rules.pdf');

		expect(response.status).toBe(201);

		const stored = JSON.parse(await fs.readFile(path.join(storedDirectory(response.body.id), 'chunks.json'), 'utf8'));
		const base = { projectId, documentId: response.body.id, filename: 'rules.pdf' };

		expect(stored).toEqual({
			size: 1000,
			overlap: 150,
			chunks: [
				{ ...base, id: `${response.body.id}:0`, page: 1, position: 0, text: 'Setup: place the board in the middle of the table.' },
				{ ...base, id: `${response.body.id}:1`, page: 3, position: 1, text: 'Combat: roll two dice.' },
			],
		});
	});

	it('Embeds every chunk with the local model and stores the vectors beside the chunks.', async () => {
		const rulebook = buildPdf(['Setup: place the board.', '', 'Combat: roll two dice.']);
		const fetchMock = mockEmbeddings();

		const response = await request(app).post(uploadUrl()).attach('file', rulebook, 'rules.pdf');

		expect(response.status).toBe(201);

		const stored = JSON.parse(await fs.readFile(path.join(storedDirectory(response.body.id), 'embeddings.json'), 'utf8'));

		expect(stored).toEqual({
			model: 'nomic-embed-text',
			embeddings: [
				{ chunkId: `${response.body.id}:0`, vector: [0, 0.5] },
				{ chunkId: `${response.body.id}:1`, vector: [1, 0.5] },
			],
		});
		// The first request is the probe made before OCR; the second embeds the chunks.
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(fetchMock.mock.calls[1]?.[0]).toBe('http://ollama.test:11434/api/embed');
		expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
			model: 'nomic-embed-text',
			input: ['search_document: Setup: place the board.', 'search_document: Combat: roll two dice.'],
		});
	});

	it('Stores no vectors, and embeds nothing beyond the probe, for a PDF with no text.', async () => {
		const fetchMock = mockEmbeddings();

		const response = await request(app).post(uploadUrl()).attach('file', buildPdf(['']), 'blank.pdf');

		expect(response.status).toBe(201);
		expect(JSON.parse(await fs.readFile(path.join(storedDirectory(response.body.id), 'embeddings.json'), 'utf8'))).toEqual({
			model: 'nomic-embed-text',
			embeddings: [],
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('Writes the vectors as compact JSON, since they are large and only read by the program.', async () => {
		const response = await request(app).post(uploadUrl()).attach('file', PDF, 'rules.pdf');
		const raw = await fs.readFile(path.join(storedDirectory(response.body.id), 'embeddings.json'), 'utf8');

		expect(raw).not.toMatch(/\t/);
		expect(raw.trimEnd().split('\n')).toHaveLength(1);
	});

	it('Answers 503, logs why, and keeps nothing when the embedding model cannot be reached.', async () => {
		const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

		jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('connect ECONNREFUSED'));

		const response = await request(app).post(uploadUrl()).attach('file', PDF, 'rules.pdf');

		expect(response.status).toBe(503);
		expect(response.body).toEqual({ error: 'Service Unavailable' });
		expect(consoleError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('ECONNREFUSED') }));
		expect(await listDocuments(dataDir, path.join('projects', projectId, 'documents'))).toEqual([]);
		expect(await listDocuments(dataDir, 'incoming')).toEqual([]);
	});

	it('Keeps a page that has no text so later page numbers still match the PDF.', async () => {
		const scanned = buildPdf(['The cover text of the rulebook.', '', 'The index text at the back.']);

		const response = await request(app).post(uploadUrl()).attach('file', scanned, 'scanned.pdf');

		expect(response.status).toBe(201);
		expect(response.body.pageCount).toBe(3);

		const text = JSON.parse(await fs.readFile(path.join(storedDirectory(response.body.id), 'text.json'), 'utf8'));

		expect(text.pages).toEqual([
			{ page: 1, text: 'The cover text of the rulebook.' },
			{ page: 2, text: '' },
			{ page: 3, text: 'The index text at the back.' },
		]);
	});

	it('Rejects a file that looks like a PDF but cannot be read and does not keep it.', async () => {
		const damaged = Buffer.from('%PDF-1.4\nthis is not really a pdf');

		const response = await request(app).post(uploadUrl()).attach('file', damaged, 'damaged.pdf');

		expect(response.status).toBe(422);
		expect(response.body).toEqual({ error: 'Unprocessable Entity' });
		expect(await listDocuments(dataDir, path.join('projects', projectId, 'documents'))).toEqual([]);
		expect(await listDocuments(dataDir, 'incoming')).toEqual([]);
	});

	it('Stores a PDF larger than the header check byte for byte.', async () => {
		const large = Buffer.concat([PDF, Buffer.alloc(256 * 1024, 'x')]);

		const response = await request(app).post(uploadUrl()).attach('file', large, 'large.pdf');

		expect(response.status).toBe(201);
		expect(response.body.size).toBe(large.length);

		const stored = await fs.readFile(path.join(storedDirectory(response.body.id), 'original.pdf'));

		expect(Buffer.compare(stored, large)).toBe(0);
	});

	it('Keeps a directory in the uploaded name out of the stored filename and the path.', async () => {
		const response = await request(app).post(uploadUrl()).attach('file', PDF, '../../rules.pdf');

		expect(response.status).toBe(201);
		expect(response.body.filename).toBe('rules.pdf');

		const directory = storedDirectory(response.body.id);

		expect((await fs.readdir(directory)).sort()).toEqual(STORED_FILES);
	});

	it('Keeps a Windows-style directory out of the stored filename.', async () => {
		const response = await request(app).post(uploadUrl()).attach('file', PDF, 'C:\\Users\\troy\\rules.pdf');

		expect(response.status).toBe(201);
		expect(response.body.filename).toBe('rules.pdf');
	});

	it('Keeps non-ASCII characters in the filename.', async () => {
		const response = await request(app).post(uploadUrl()).attach('file', PDF, 'Règles du jeu.pdf');

		expect(response.status).toBe(201);
		expect(response.body.filename).toBe('Règles du jeu.pdf');
	});

	it('Shortens a very long filename.', async () => {
		const tooLong = `${'b'.repeat(300)}.pdf`;

		const response = await request(app).post(uploadUrl()).attach('file', PDF, tooLong);

		expect(response.status).toBe(201);
		expect(response.body.filename).toBe(tooLong.slice(0, 255));
	});

	it('Gives every upload its own id.', async () => {
		const first = await request(app).post(uploadUrl()).attach('file', PDF, 'one.pdf');
		const second = await request(app).post(uploadUrl()).attach('file', PDF, 'two.pdf');

		expect(first.status).toBe(201);
		expect(second.status).toBe(201);
		expect(first.body.id).not.toBe(second.body.id);
		expect(await listDocuments(dataDir, path.join('projects', projectId, 'documents'))).toEqual(
			expect.arrayContaining([first.body.id, second.body.id]),
		);
	});

	it('Rejects a file that is not a PDF and does not keep it.', async () => {
		const response = await request(app).post(uploadUrl()).attach('file', Buffer.from('hello'), 'notes.pdf');

		expect(response.status).toBe(415);
		expect(response.body).toEqual({ error: 'Unsupported Media Type' });
		expect(await listDocuments(dataDir, path.join('projects', projectId, 'documents'))).toEqual([]);
	});

	it('Rejects a large file that is not a PDF and does not keep it.', async () => {
		const response = await request(app).post(uploadUrl()).attach('file', Buffer.alloc(512 * 1024, 'x'), 'archive.pdf');

		expect(response.status).toBe(415);
		expect(response.body).toEqual({ error: 'Unsupported Media Type' });
		expect(await listDocuments(dataDir, path.join('projects', projectId, 'documents'))).toEqual([]);
		expect(await listDocuments(dataDir, 'incoming')).toEqual([]);
	});

	it('Accepts a PDF whose header appears later in the first 1024 bytes.', async () => {
		const shifted = pdfWithMarkerAt(1019);
		const tolerant = createApp(configFor(dataDir, 4096));

		const response = await request(tolerant).post(uploadUrl()).attach('file', shifted, 'shifted.pdf');

		expect(response.status).toBe(201);
		expect(response.body.size).toBe(shifted.length);
	});

	it('Rejects a file whose PDF header starts after the first 1024 bytes and does not keep it.', async () => {
		const tooLate = markerOnlyAt(1020);
		const tolerant = createApp(configFor(dataDir, 2048));

		const response = await request(tolerant).post(uploadUrl()).attach('file', tooLate, 'late.pdf');

		expect(response.status).toBe(415);
		expect(response.body).toEqual({ error: 'Unsupported Media Type' });
		expect(await listDocuments(dataDir, path.join('projects', projectId, 'documents'))).toEqual([]);
	});

	it.each([
		['the body is JSON', () => request(app).post(uploadUrl()).send({ file: 'rules.pdf' })],
		['the file field is missing', () => request(app).post(uploadUrl())],
		['the PDF is sent under the wrong field name', () => request(app).post(uploadUrl()).attach('document', PDF, 'rules.pdf')],
		['a text field is included', () => request(app).post(uploadUrl()).field('note', 'hello').attach('file', PDF, 'rules.pdf')],
		[
			'more than one file is included',
			() => request(app).post(uploadUrl()).attach('file', PDF, 'one.pdf').attach('file', PDF, 'two.pdf'),
		],
	])('Responds with a JSON 400 when %s.', async (_label, send) => {
		const response = await send();

		expect(response.status).toBe(400);
		expect(response.body).toEqual({ error: 'Bad Request' });
		expect(await listDocuments(dataDir, path.join('projects', projectId, 'documents'))).toEqual([]);
	});

	it('Rejects a PDF larger than the size limit and does not keep it.', async () => {
		const small = createApp(configFor(dataDir, PDF.length - 1));

		const response = await request(small).post(uploadUrl()).attach('file', PDF, 'rules.pdf');

		expect(response.status).toBe(413);
		expect(response.body).toEqual({ error: 'Payload Too Large' });
		expect(await listDocuments(dataDir, path.join('projects', projectId, 'documents'))).toEqual([]);
	});

	it('Accepts a PDF that is exactly at the size limit.', async () => {
		const exact = createApp(configFor(dataDir, PDF.length));

		const response = await request(exact).post(uploadUrl()).attach('file', PDF, 'rules.pdf');

		expect(response.status).toBe(201);
		expect(response.body.size).toBe(PDF.length);
	});

	it('Responds with a generic JSON 500 when the upload cannot be written, and does not keep it.', async () => {
		const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

		await fs.rm(path.join(dataDir, 'incoming'), { recursive: true, force: true });
		await fs.writeFile(path.join(dataDir, 'incoming'), 'not a directory');

		const response = await request(app).post(uploadUrl()).attach('file', PDF, 'rules.pdf');

		expect(response.status).toBe(500);
		expect(response.body).toEqual({ error: 'Internal Server Error' });
		expect(consoleError.mock.calls[0]?.[0]).toMatchObject({ code: 'ENOTDIR' });
		expect(await listDocuments(dataDir, path.join('projects', projectId, 'documents'))).toEqual([]);
	});

	it('Responds with a generic JSON 500 when an upload is not tied to a project, and does not keep it.', async () => {
		const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
		const uploadApp = express();

		uploadApp.use('/api/documents', createDocumentsRouter(configFor(dataDir)));
		uploadApp.use(errorHandler);

		const response = await request(uploadApp).post('/api/documents').attach('file', PDF, 'rules.pdf');

		expect(response.status).toBe(500);
		expect(response.body).toEqual({ error: 'Internal Server Error' });
		expect(consoleError.mock.calls[0]?.[0]).toEqual(new Error('Project id is missing.'));
		expect(await listDocuments(dataDir, 'incoming')).toEqual([]);
		expect(await listDocuments(dataDir, path.join('projects', projectId, 'documents'))).toEqual([]);
	});

	it('Responds with a generic JSON 500 when the document metadata cannot be saved, and does not keep the upload.', async () => {
		const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
		const failure = new Error('disk full');
		const writeMetadata = (): Promise<void> => Promise.reject(failure);
		const uploadApp = express();

		uploadApp.use(
			'/api/projects/:projectId/documents',
			(request, response, next) => {
				setRequestProject(response, { id: String(request.params.projectId), name: 'Frosthaven', createdAt: '2026-12-01T00:00:00.000Z' });
				next();
			},
			createDocumentsRouter(configFor(dataDir), writeMetadata),
		);
		uploadApp.use(errorHandler);

		const response = await request(uploadApp).post(uploadUrl()).attach('file', PDF, 'rules.pdf');

		expect(response.status).toBe(500);
		expect(response.body).toEqual({ error: 'Internal Server Error' });
		expect(consoleError).toHaveBeenCalledWith(failure);
		expect(await listDocuments(dataDir, path.join('projects', projectId, 'documents'))).toEqual([]);
	});

	it('Responds with a generic JSON 500 when the data directory cannot be written.', async () => {
		const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
		const blocked = path.join(dataDir, 'blocked');
		await fs.writeFile(blocked, 'not a directory');
		const unwritable = createApp(configFor(path.join(blocked, 'nested')));

		const response = await request(unwritable).post(uploadUrl()).attach('file', PDF, 'rules.pdf');

		expect(response.status).toBe(500);
		expect(response.body).toEqual({ error: 'Internal Server Error' });
		expect(consoleError).toHaveBeenCalledTimes(1);
		expect(consoleError.mock.calls[0]?.[0]).toMatchObject({ code: 'ENOTDIR' });
		expect(await listDocuments(dataDir, path.join('projects', projectId, 'documents'))).toEqual([]);
	});

	it('Cleans up quietly when the client disconnects mid-upload.', async () => {
		const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
		const server = app.listen(0, '127.0.0.1');
		await once(server, 'listening');

		try {
			const boundary = 'ti-test-boundary';
			const client = http.request({
				host: '127.0.0.1',
				port: (server.address() as AddressInfo).port,
				method: 'POST',
				path: uploadUrl(),
				headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': 100_000 },
			});

			client.on('error', () => {});
			client.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="rules.pdf"\r\n\r\n%PDF-1.4\n`);

			await waitFor(async () => (await listDocuments(dataDir, 'incoming')).length === 1);
			client.destroy();
			await waitFor(async () => (await listDocuments(dataDir, 'incoming')).length === 0);
			await new Promise((resolve) => setTimeout(resolve, 50));
		} finally {
			server.closeAllConnections();
			server.close();
		}

		expect(consoleError).not.toHaveBeenCalled();
		expect(await listDocuments(dataDir, path.join('projects', projectId, 'documents'))).toEqual([]);
	});

	it('Stores the PDF only in the project it was uploaded to.', async () => {
		const other = await request(app).post('/api/projects').send({ name: 'Gloomhaven' });

		const response = await request(app).post(uploadUrl()).attach('file', PDF, 'rules.pdf');

		expect(other.status).toBe(201);
		expect(response.status).toBe(201);
		expect(await listDocuments(dataDir, path.join('projects', projectId, 'documents'))).toEqual([response.body.id]);
		expect(await listDocuments(dataDir, path.join('projects', other.body.id, 'documents'))).toEqual([]);
	});

	it('Responds with a JSON 404 when the project does not exist, and does not keep the upload.', async () => {
		const missing = randomUUID();

		const response = await request(app).post(`/api/projects/${missing}/documents`).attach('file', PDF, 'rules.pdf');

		expect(response.status).toBe(404);
		expect(response.body).toEqual({ error: 'Not Found' });
		expect(await listDocuments(dataDir, 'incoming')).toEqual([]);
		await expect(fs.access(path.join(dataDir, 'projects', missing))).rejects.toMatchObject({ code: 'ENOENT' });
	});

	it.each(['not-a-uuid', '00000000-0000-4000-8000-000000000001'.toUpperCase()])(
		'Responds with a JSON 404 when the project id is %s, and does not keep the upload.',
		async (id) => {
			const response = await request(app).post(`/api/projects/${id}/documents`).attach('file', PDF, 'rules.pdf');

			expect(response.status).toBe(404);
			expect(response.body).toEqual({ error: 'Not Found' });
			expect(await listDocuments(dataDir, 'incoming')).toEqual([]);
			expect(await fs.readdir(path.join(dataDir, 'projects'))).toEqual([projectId]);
		},
	);

	it('Responds with a JSON 404 when a project\'s documents are called with a method other than GET or POST.', async () => {
		const response = await request(app).put(uploadUrl());

		expect(response.status).toBe(404);
		expect(response.body).toEqual({ error: 'Not Found' });
	});

	it('Responds with a JSON 404 for a path under a project upload.', async () => {
		const response = await request(app).get(`${uploadUrl()}/${randomUUID()}`);

		expect(response.status).toBe(404);
		expect(response.body).toEqual({ error: 'Not Found' });
	});

	it('Responds with a JSON 404 for the old upload route, and does not keep the file.', async () => {
		const response = await request(app).post('/api/documents').attach('file', PDF, 'rules.pdf');

		expect(response.status).toBe(404);
		expect(response.body).toEqual({ error: 'Not Found' });
		expect(await listDocuments(dataDir, path.join('projects', projectId, 'documents'))).toEqual([]);
		expect(await listDocuments(dataDir, 'incoming')).toEqual([]);
	});
});

describe('POST /api/projects/:projectId/documents with scanned pages', () => {
	let dataDir: string;
	let projectId: string;

	const uploadUrl = () => `/api/projects/${projectId}/documents`;
	const storedDirectory = (documentId: string) => path.join(dataDir, 'projects', projectId, 'documents', documentId);
	const documentsFolder = () => path.join('projects', projectId, 'documents');
	const readText = async (documentId: string) =>
		JSON.parse(await fs.readFile(path.join(storedDirectory(documentId), 'text.json'), 'utf8'));

	// The documents router with OCR swapped for a stand-in, so these tests do not wait on a real OCR run.
	const appWithOcr = (recognize: RecognizePages, embed?: EmbedTexts) => {
		const app = express();

		app.use(
			'/api/projects/:projectId/documents',
			(request, response, next) => {
				setRequestProject(response, { id: String(request.params.projectId), name: 'Frosthaven', createdAt: '2026-12-01T00:00:00.000Z' });
				next();
			},
			createDocumentsRouter(configFor(dataDir), undefined, recognize, embed),
		);
		app.use(errorHandler);

		return app;
	};

	beforeEach(async () => {
		dataDir = await fs.mkdtemp(path.join(tmpdir(), 'ti-documents-ocr-'));
		projectId = randomUUID();
	});

	afterEach(async () => {
		jest.restoreAllMocks();
		await fs.rm(dataDir, { recursive: true, force: true });
	});

	it('Reads the words out of a scanned PDF and saves them as that page\'s text.', async () => {
		const app = createApp(configFor(dataDir));
		const created = await request(app).post('/api/projects').send({ name: 'Frosthaven' });

		projectId = created.body.id;

		const scanned = buildScannedPdf(['Free movement costs one action.', '']);

		const response = await request(app).post(uploadUrl()).attach('file', scanned, 'scanned.pdf');

		expect(response.status).toBe(201);
		expect(response.body.pageCount).toBe(2);

		const { pages } = await readText(response.body.id);

		expect(pages).toHaveLength(2);
		expect(pages[0].page).toBe(1);
		expect(String(pages[0].text).toLowerCase()).toContain('free movement costs one action');
		expect(pages[1]).toEqual({ page: 2, text: '' });
		expect((await fs.readdir(storedDirectory(response.body.id))).sort()).toEqual(STORED_FILES);
	});

	it('Does not run OCR when every page already has text.', async () => {
		const recognize = jest.fn<RecognizePages>(async () => new Map());

		const response = await request(appWithOcr(recognize)).post(uploadUrl()).attach('file', PDF, 'rules.pdf');

		expect(response.status).toBe(201);
		expect(recognize).not.toHaveBeenCalled();
		expect((await readText(response.body.id)).pages).toEqual([{ page: 1, text: 'Free movement costs one action.' }]);
	});

	it('Runs OCR only on the pages with no text and keeps the other pages as they were extracted.', async () => {
		const recognize = jest.fn<RecognizePages>(async () => new Map([[2, 'Read from the scan.']]));
		const mixed = buildPdf(['The cover text of the rulebook.', '', 'The index text at the back.']);

		const response = await request(appWithOcr(recognize)).post(uploadUrl()).attach('file', mixed, 'mixed.pdf');

		expect(response.status).toBe(201);
		expect(recognize).toHaveBeenCalledTimes(1);
		expect(recognize.mock.calls[0]?.[1]).toEqual([2]);
		expect((await readText(response.body.id)).pages).toEqual([
			{ page: 1, text: 'The cover text of the rulebook.' },
			{ page: 2, text: 'Read from the scan.' },
			{ page: 3, text: 'The index text at the back.' },
		]);
	});

	// Starts an upload on a real socket, waits until `started` says the work is under way, then hangs up.
	// Returns once the server has had time to clean up, so the caller can check nothing was stored or logged.
	const uploadThenHangUp = async (app: express.Express, pdf: Buffer, started: () => boolean, stopped: () => boolean) => {
		const server = app.listen(0, '127.0.0.1');
		await once(server, 'listening');

		try {
			const boundary = 'ti-test-boundary';
			const body = Buffer.concat([
				Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="scan.pdf"\r\n\r\n`),
				pdf,
				Buffer.from(`\r\n--${boundary}--\r\n`),
			]);
			const client = http.request({
				host: '127.0.0.1',
				port: (server.address() as AddressInfo).port,
				method: 'POST',
				path: uploadUrl(),
				headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': body.length },
			});

			client.on('error', () => {});
			client.end(body);

			await waitFor(async () => started());
			client.destroy();
			await waitFor(async () => stopped());
			await waitFor(async () => (await listDocuments(dataDir, 'incoming')).length === 0);
			await new Promise((resolve) => setTimeout(resolve, 50));
		} finally {
			server.closeAllConnections();
			server.close();
		}
	};

	it('Stops OCR and keeps nothing, quietly, when the client disconnects while it runs.', async () => {
		const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
		let signalSeen: AbortSignal | undefined;
		const recognize = jest.fn<RecognizePages>(
			(_pdf, _pages, signal) =>
				new Promise((_resolve, reject) => {
					signalSeen = signal;
					signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
				}),
		);

		await uploadThenHangUp(
			appWithOcr(recognize),
			buildPdf(['']),
			() => recognize.mock.calls.length === 1,
			() => signalSeen?.aborted === true,
		);

		expect(consoleError).not.toHaveBeenCalled();
		expect(await listDocuments(dataDir, documentsFolder())).toEqual([]);
	});

	it('Stops embedding and keeps nothing, quietly, when the client disconnects while it runs.', async () => {
		const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
		let signalSeen: AbortSignal | undefined;
		// The first call is the probe made before OCR; the second embeds the chunks and never finishes on its own.
		const embed = jest
			.fn<EmbedTexts>()
			.mockResolvedValueOnce([[1, 2]])
			.mockImplementationOnce(
				(_texts, _kind, signal) =>
					new Promise((_resolve, reject) => {
						signalSeen = signal;
						signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
					}),
			);

		await uploadThenHangUp(
			appWithOcr(async () => new Map(), embed),
			PDF,
			() => embed.mock.calls.length === 2,
			() => signalSeen?.aborted === true,
		);

		expect(consoleError).not.toHaveBeenCalled();
		expect(await listDocuments(dataDir, documentsFolder())).toEqual([]);
	});

	it('Checks the embedding model before starting OCR, so a missing model does not cost minutes of OCR.', async () => {
		const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
		const recognize = jest.fn<RecognizePages>(async () => new Map([[1, 'Read from the scan.']]));
		const embed = jest.fn<EmbedTexts>().mockRejectedValue(new EmbeddingUnavailableError('model not found'));

		const response = await request(appWithOcr(recognize, embed)).post(uploadUrl()).attach('file', buildPdf(['']), 'scan.pdf');

		expect(response.status).toBe(503);
		expect(response.body).toEqual({ error: 'Service Unavailable' });
		expect(embed).toHaveBeenCalledTimes(1);
		expect(recognize).not.toHaveBeenCalled();
		expect(consoleError).toHaveBeenCalledTimes(1);
		expect(await listDocuments(dataDir, documentsFolder())).toEqual([]);
	});

	it('Responds with a generic JSON 500 when OCR fails, and does not keep the upload.', async () => {
		const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
		const failure = new Error('worker crashed');
		const recognize = jest.fn<RecognizePages>().mockRejectedValue(failure);

		const response = await request(appWithOcr(recognize)).post(uploadUrl()).attach('file', buildPdf(['']), 'scanned.pdf');

		expect(response.status).toBe(500);
		expect(response.body).toEqual({ error: 'Internal Server Error' });
		expect(consoleError).toHaveBeenCalledWith(failure);
		expect(await listDocuments(dataDir, documentsFolder())).toEqual([]);
		expect(await listDocuments(dataDir, 'incoming')).toEqual([]);
	});

	it('Responds with a JSON 422 when a page turns out to be unreadable during OCR, and does not keep the upload.', async () => {
		const recognize = jest.fn<RecognizePages>().mockRejectedValue(new UnreadablePdfError('The PDF could not be read.'));

		const response = await request(appWithOcr(recognize)).post(uploadUrl()).attach('file', buildPdf(['']), 'scanned.pdf');

		expect(response.status).toBe(422);
		expect(response.body).toEqual({ error: 'Unprocessable Entity' });
		expect(await listDocuments(dataDir, documentsFolder())).toEqual([]);
		expect(await listDocuments(dataDir, 'incoming')).toEqual([]);
	});
});
