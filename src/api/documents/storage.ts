import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { isEnoent } from '../../utils/isEnoent.ts';
import { isGeneratedId } from '../../utils/isGeneratedId.ts';
import { isRecord } from '../../utils/isRecord.ts';
import { removeDirectoryQuietly } from '../../utils/stagedFiles.ts';
import { INCOMING_DIR, projectDocumentsDirectory } from '../projects/storage.ts';

export const METADATA_NAME = 'metadata.json';
export const CHUNKS_NAME = 'chunks.json';
export const EMBEDDINGS_NAME = 'embeddings.json';

export type DocumentMetadata = {
	id: string;
	filename: string;
	size: number;
	// Documents stored before text extraction existed have no page count.
	pageCount?: number;
	uploadedAt: string;
};

const parseMetadata = (value: unknown, directoryName: string): DocumentMetadata => {
	if (
		!isRecord(value) ||
		value.id !== directoryName ||
		typeof value.filename !== 'string' ||
		typeof value.size !== 'number' ||
		(value.pageCount !== undefined && typeof value.pageCount !== 'number') ||
		typeof value.uploadedAt !== 'string'
	) {
		throw new Error(`Invalid document metadata in "${directoryName}".`);
	}

	return {
		id: directoryName,
		filename: value.filename,
		size: value.size,
		...(value.pageCount === undefined ? {} : { pageCount: value.pageCount }),
		uploadedAt: value.uploadedAt,
	};
};

// Oldest upload first, then by id, so the order stays put when two uploads share a timestamp.
// Entries that are not document ids are skipped: the NAS adds folders such as @eaDir,
// and a stray file there should not hide every document.
export const listDocuments = async (dataDir: string, projectId: string): Promise<DocumentMetadata[]> => {
	const documentsDir = projectDocumentsDirectory(dataDir, projectId);
	let names: string[];

	try {
		names = await fs.readdir(documentsDir);
	} catch (error) {
		if (isEnoent(error)) {
			return [];
		}

		throw error;
	}

	const documents = await Promise.all(
		names.filter(isGeneratedId).map(async (name) => {
			const raw = await fs.readFile(path.join(documentsDir, name, METADATA_NAME), 'utf8');

			return parseMetadata(JSON.parse(raw), name);
		}),
	);

	return documents.sort(
		(left, right) => left.uploadedAt.localeCompare(right.uploadedAt) || left.id.localeCompare(right.id),
	);
};

// Removes a document and everything stored with it. Returns false when the project has no such document.
// The folder is first moved into incoming/ in one step, so a crash part-way through never leaves a
// document in the list with some of its files gone; startup clears whatever is left in incoming/.
export const deleteDocument = async (dataDir: string, projectId: string, documentId: string): Promise<boolean> => {
	// UUIDs are case-insensitive, so an uppercased id still names the stored, lowercase document.
	const id = documentId.toLowerCase();

	if (!isGeneratedId(id)) {
		return false;
	}

	const trash = path.join(dataDir, INCOMING_DIR, randomUUID());

	await fs.mkdir(path.dirname(trash), { recursive: true });

	try {
		await fs.rename(path.join(projectDocumentsDirectory(dataDir, projectId), id), trash);
	} catch (error) {
		if (isEnoent(error)) {
			return false;
		}

		throw error;
	}

	await removeDirectoryQuietly(trash);

	return true;
};
