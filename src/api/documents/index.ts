import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import type { Config } from '../../config.ts';
import { sendError } from '../../middleware/errors.ts';
import { removeDirectoryQuietly, writeJsonFile } from '../../utils/stagedFiles.ts';
import { requestProject } from '../projects/requestProject.ts';
import { INCOMING_DIR, projectDocumentsDirectory } from '../projects/storage.ts';
import { chunkDocument, DEFAULT_CHUNK_OVERLAP, DEFAULT_CHUNK_SIZE } from './chunking.ts';
import { createEmbedTexts, EmbeddingUnavailableError, type EmbedTexts } from './embeddings.ts';
import { extractPages, UnreadablePdfError } from './extraction.ts';
import { recognizePages, withOcr, type RecognizePages } from './ocr.ts';
import { deleteDocument, listDocuments, METADATA_NAME, type DocumentMetadata } from './storage.ts';

// The PDF spec allows the header anywhere in the first 1024 bytes.
const PDF_HEADER_BYTES = 1024;
const PDF_MARKER = Buffer.from('%PDF-');
const MAX_FILENAME_LENGTH = 255;
const STORED_PDF_NAME = 'original.pdf';
const TEXT_NAME = 'text.json';
const CHUNKS_NAME = 'chunks.json';
const EMBEDDINGS_NAME = 'embeddings.json';
// Uploads are assembled in incoming/ and renamed under the project once complete, so a crash
// mid-upload never leaves a half-written document where later steps will look.

export type DocumentsConfig = Pick<Config, 'dataDir' | 'maxPdfBytes' | 'ollamaUrl' | 'ollamaEmbeddingModel' | 'ollamaTimeoutMs'>;

type StagedDocument = {
	id: string;
	directory: string;
};

class NotPdfError extends Error {}

// The caller's name is metadata only. It is never used as a path on disk.
export const displayFilename = (original: string): string => {
	const base = path.basename(original).trim();

	if (base === '' || base === '.' || base === '..') {
		return 'document.pdf';
	}

	return base.slice(0, MAX_FILENAME_LENGTH);
};

// Holds back the first 1024 bytes until they are known to contain the PDF marker,
// so a file that is not a PDF is rejected before the rest of it is written.
const requirePdfHeader = (): Transform => {
	let head = Buffer.alloc(0);
	let checked = false;

	const release = (callback: TransformCallback) => {
		checked = true;

		if (!head.subarray(0, PDF_HEADER_BYTES).includes(PDF_MARKER)) {
			callback(new NotPdfError());

			return;
		}

		callback(null, head);
	};

	return new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			if (checked) {
				callback(null, chunk);

				return;
			}

			head = Buffer.concat([head, chunk]);

			if (head.length < PDF_HEADER_BYTES) {
				callback();

				return;
			}

			release(callback);
		},
		flush(callback) {
			if (checked) {
				callback();

				return;
			}

			release(callback);
		},
	});
};

// Writes the upload as <staged directory>/original.pdf. The staged directory is
// named by a generated id, so a filename can never choose a path.
const stagedPdfStorage = (stage: (request: Request) => Promise<StagedDocument>): multer.StorageEngine => ({
	_handleFile(request, file, callback) {
		stage(request)
			.then(async ({ directory }) => {
				const destination = path.join(directory, STORED_PDF_NAME);

				await pipeline(file.stream, requirePdfHeader(), createWriteStream(destination));

				const { size } = await fs.stat(destination);

				return { path: destination, size };
			})
			.then(
				(info) => callback(null, info),
				(error: unknown) => callback(error),
			);
	},
	_removeFile(_request, file, callback) {
		fs.rm(file.path, { force: true }).then(() => callback(null), callback);
	},
});

const statusForUploadError = (error: unknown): number | undefined => {
	if (error instanceof NotPdfError) {
		return 415;
	}

	if (!(error instanceof multer.MulterError)) {
		return undefined;
	}

	return error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
};

const storeDocument = async (
	request: Request,
	response: Response,
	next: NextFunction,
	error: unknown,
	document: StagedDocument | undefined,
	dataDir: string,
	writeMetadata: (filePath: string, metadata: DocumentMetadata) => Promise<void>,
	recognize: RecognizePages,
	embed: EmbedTexts,
	embeddingModel: string,
) => {
	if (error) {
		if (document !== undefined) {
			await removeDirectoryQuietly(document.directory);
		}

		// The client hung up mid-upload. Nothing failed on our side and no one is listening.
		// Check the socket: a request is also `destroyed` once its body has been read.
		if (request.socket.destroyed) {
			return;
		}

		const status = statusForUploadError(error);

		if (status !== undefined) {
			sendError(response, status);

			return;
		}

		next(error);

		return;
	}

	const file = request.file;

	if (file === undefined || document === undefined) {
		sendError(response, 400);

		return;
	}

	// OCR can run for minutes. If the client gives up meanwhile, stop reading pages nobody is waiting for.
	const clientGone = new AbortController();

	response.once('close', () => {
		if (!response.writableFinished) {
			clientGone.abort();
		}
	});

	try {
		const pdf = await fs.readFile(file.path);
		// Page text is stored beside the PDF so later steps (chunking, embedding) never have to re-read it.
		// Pages with little or no text layer (scans) are read by OCR; pages that already have text never are.
		const extracted = await extractPages(pdf);

		// Embedding is the last slow step, and it fails when the model was never pulled or Ollama is down.
		// A one-word request finds that out now, in a moment, instead of after minutes of OCR on a large scan.
		await embed(['probe'], 'document', clientGone.signal);

		const { pages } = await withOcr(pdf, extracted, recognize, clientGone.signal);

		await writeJsonFile(path.join(document.directory, TEXT_NAME), { pages });

		const filename = displayFilename(file.originalname);
		const projectId = requestProject(response).id;

		// Chunks are stored too, so embedding never has to re-split the text. The settings are kept with
		// them so that, if the defaults change, documents split with the old ones can be found.
		const chunks = chunkDocument({ projectId, documentId: document.id, filename, pages });

		await writeJsonFile(path.join(document.directory, CHUNKS_NAME), {
			size: DEFAULT_CHUNK_SIZE,
			overlap: DEFAULT_CHUNK_OVERLAP,
			chunks,
		});

		// Each chunk becomes a vector, made locally by Ollama, so search can later find chunks by meaning.
		// The model is kept with the vectors: vectors from different models cannot be compared.
		const vectors = await embed(
			chunks.map((chunk) => chunk.text),
			'document',
			clientGone.signal,
		);

		// Compact: 768 numbers per chunk on their own indented lines would make this file about twice the size.
		await writeJsonFile(
			path.join(document.directory, EMBEDDINGS_NAME),
			{
				model: embeddingModel,
				embeddings: chunks.map((chunk, index) => ({ chunkId: chunk.id, vector: vectors[index] })),
			},
			'',
		);

		const metadata: DocumentMetadata = {
			id: document.id,
			filename,
			size: file.size,
			pageCount: pages.length,
			uploadedAt: new Date().toISOString(),
		};

		await writeMetadata(path.join(document.directory, METADATA_NAME), metadata);

		const documentsDir = projectDocumentsDirectory(dataDir, projectId);

		await fs.mkdir(documentsDir, { recursive: true });
		await fs.rename(document.directory, path.join(documentsDir, document.id));
		response.status(201).json(metadata);
	} catch (failure) {
		await removeDirectoryQuietly(document.directory);

		// The client hung up during OCR, which is what stopped it. No one is listening and nothing failed.
		if (clientGone.signal.aborted && failure === clientGone.signal.reason) {
			return;
		}

		// Passed the %PDF- check but is not a readable PDF. Nothing is kept.
		if (failure instanceof UnreadablePdfError) {
			sendError(response, 422);

			return;
		}

		// Ollama or the embedding model is not usable. The reason is logged; the client only learns the
		// service is unavailable, so it can be retried once the model is pulled or Ollama is back.
		if (failure instanceof EmbeddingUnavailableError) {
			console.error(failure);
			sendError(response, 503);

			return;
		}

		throw failure;
	}
};

// GET / — the project's documents, oldest first.
// DELETE /:documentId — remove one document and all its stored files.
// POST / — store one PDF under the project and return its metadata.
// Mounted at /api/projects/:projectId/documents. The caller has already checked the project exists.
// Bytes are kept as projects/<projectId>/documents/<id>/original.pdf, so a filename can never choose a path.
export const createDocumentsRouter = (
	config: DocumentsConfig,
	writeMetadata: (filePath: string, metadata: DocumentMetadata) => Promise<void> = writeJsonFile,
	recognize: RecognizePages = recognizePages,
	embed: EmbedTexts = createEmbedTexts(config),
): Router => {
	const { dataDir, maxPdfBytes, ollamaEmbeddingModel } = config;
	const router = Router();
	const staged = new WeakMap<Request, StagedDocument>();

	const stage = async (request: Request): Promise<StagedDocument> => {
		const id = randomUUID();
		const document = { id, directory: path.join(dataDir, INCOMING_DIR, id) };

		staged.set(request, document);
		await fs.mkdir(document.directory, { recursive: true });

		return document;
	};

	const upload = multer({
		// curl and browsers send UTF-8 filenames without declaring a charset.
		defParamCharset: 'utf8',
		limits: { fileSize: maxPdfBytes, files: 1, fields: 0 },
		storage: stagedPdfStorage(stage),
	}).single('file');

	router.get('/', async (_request, response) => {
		response.status(200).json(await listDocuments(dataDir, requestProject(response).id));
	});

	router.delete('/:documentId', async (request, response) => {
		const deleted = await deleteDocument(dataDir, requestProject(response).id, request.params.documentId);

		if (!deleted) {
			sendError(response, 404);

			return;
		}

		response.status(204).end();
	});

	router.post('/', (request, response, next) => {
		upload(request, response, (uploadError?: unknown) => {
			void storeDocument(request, response, next, uploadError, staged.get(request), dataDir, writeMetadata, recognize, embed, ollamaEmbeddingModel).catch(next);
		});
	});

	return router;
};
