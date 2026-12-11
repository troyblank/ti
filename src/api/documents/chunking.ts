import type { DocumentPage } from './extraction.ts';

// About 200 words: small enough that one chunk is about one idea, large enough to answer from.
// Local embedding models take a few hundred tokens, and this stays well inside that.
export const DEFAULT_CHUNK_SIZE = 1000;
// The tail of each chunk is repeated at the head of the next, so a sentence cut at the boundary is whole in one of them.
export const DEFAULT_CHUNK_OVERLAP = 150;
// A break is only taken in the back half of a chunk, so a stray early newline cannot leave a tiny chunk.
const MIN_BREAK_FRACTION = 0.5;

export type ChunkingOptions = {
	// Most characters in one chunk.
	size?: number;
	// Characters repeated from the end of one chunk at the start of the next one on the same page.
	overlap?: number;
};

export type DocumentToChunk = {
	projectId: string;
	documentId: string;
	filename: string;
	pages: DocumentPage[];
};

export type DocumentChunk = {
	// <documentId>:<position>, stable for the same text, so a later step can replace a document's chunks.
	id: string;
	projectId: string;
	documentId: string;
	filename: string;
	// 1-based, as printed in a PDF viewer, so it can be cited as-is. A chunk never spans two pages.
	page: number;
	// 0-based order of the chunk in the whole document.
	position: number;
	text: string;
};

const isWhitespace = (character: string | undefined): boolean => character !== undefined && /\s/.test(character);

// Tidies whitespace: runs of spaces collapse and three or more line breaks become one blank line.
// A single line break is where the PDF wrapped a line, not where the sentence ended, so it becomes a
// space. Only blank lines (paragraph breaks) are kept, so chunks can end at sentences instead of line wraps.
const normalize = (text: string): string =>
	text
		.replace(/\r\n?/g, '\n')
		.replace(/[^\S\n]+/g, ' ')
		.replace(/ ?\n ?/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.replace(/(?<!\n)\n(?!\n)/g, ' ')
		.trim();

const lastSentenceEnd = (window: string): number => {
	const matches = [...window.matchAll(/[.!?]["')\]]?\s/g)];
	const last = matches.at(-1);

	// Break after the punctuation, not before it.
	return last === undefined ? -1 : last.index + last[0].length - 1;
};

// A hard cut must not fall between the two halves of a character outside the basic plane (an emoji, say).
// With room for only one unit, the cut is made anyway so the chunk still moves forward.
const avoidSplittingPair = (text: string, start: number, limit: number): number => {
	const code = text.charCodeAt(limit - 1);
	const endsOnHighSurrogate = code >= 0xd800 && code <= 0xdbff;

	return endsOnHighSurrogate && limit - start > 1 ? limit - 1 : limit;
};

// Where to end a chunk that has to stop before `limit`: the last paragraph break, else sentence end,
// else space. Falls back to a hard cut at `limit` when the text has none in range.
const findBreak = (text: string, start: number, limit: number): number => {
	const earliest = start + Math.floor((limit - start) * MIN_BREAK_FRACTION);
	const window = text.slice(earliest, limit);
	const candidates = [window.lastIndexOf('\n\n'), lastSentenceEnd(window), window.lastIndexOf(' ')];
	const found = candidates.find((index) => index > 0);

	return found === undefined ? avoidSplittingPair(text, start, limit) : earliest + found;
};

// Splits one page into pieces of at most `size` characters, overlapping by about `overlap`.
const splitPage = (rawText: string, size: number, overlap: number): string[] => {
	const text = normalize(rawText);
	const pieces: string[] = [];
	let start = 0;

	while (start < text.length) {
		const limit = Math.min(start + size, text.length);
		const end = limit === text.length ? limit : findBreak(text, start, limit);
		const piece = text.slice(start, end).trim();

		if (piece !== '') {
			pieces.push(piece);
		}

		if (end >= text.length) {
			break;
		}

		// Step back by the overlap, but always move forward, and never start a chunk in the middle of a word.
		let next = Math.max(end - overlap, start + 1);

		while (next < end && !isWhitespace(text[next - 1])) {
			next += 1;
		}

		start = next;
	}

	return pieces;
};

// Splits the text of each page into chunks ready to be embedded, each carrying where it came from.
// Pages are chunked on their own so every chunk has exactly one page number to cite.
// A page with no text produces no chunks.
export const chunkDocument = (
	{ projectId, documentId, filename, pages }: DocumentToChunk,
	{ size = DEFAULT_CHUNK_SIZE, overlap = DEFAULT_CHUNK_OVERLAP }: ChunkingOptions = {},
): DocumentChunk[] => {
	if (!Number.isInteger(size) || size < 1) {
		throw new RangeError('Chunk size must be a positive whole number.');
	}

	if (!Number.isInteger(overlap) || overlap < 0 || overlap >= size) {
		throw new RangeError('Chunk overlap must be a whole number from 0 up to, but not including, the chunk size.');
	}

	const chunks: DocumentChunk[] = [];

	for (const { page, text } of pages) {
		for (const piece of splitPage(text, size, overlap)) {
			const position = chunks.length;

			chunks.push({ id: `${documentId}:${position}`, projectId, documentId, filename, page, position, text: piece });
		}
	}

	return chunks;
};
