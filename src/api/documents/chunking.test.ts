import { describe, expect, it } from '@jest/globals';
import { chunkDocument, DEFAULT_CHUNK_OVERLAP, DEFAULT_CHUNK_SIZE, type DocumentToChunk } from './chunking.ts';

const document = (pages: DocumentToChunk['pages']): DocumentToChunk => ({
	projectId: 'project-1',
	documentId: 'document-1',
	filename: 'rules.pdf',
	pages,
});

const sentence = (index: number): string => `Sentence number ${index} says something useful.`;
const sentences = (count: number): string => Array.from({ length: count }, (_, index) => sentence(index)).join(' ');

describe('chunkDocument', () => {
	it('Keeps a short page as a single chunk with where it came from.', () => {
		expect(chunkDocument(document([{ page: 1, text: 'Setup: place the board.' }]))).toEqual([
			{
				id: 'document-1:0',
				projectId: 'project-1',
				documentId: 'document-1',
				filename: 'rules.pdf',
				page: 1,
				position: 0,
				text: 'Setup: place the board.',
			},
		]);
	});

	it('Makes no chunks for a page with no text, and keeps the later page numbers.', () => {
		const chunks = chunkDocument(
			document([
				{ page: 1, text: 'First.' },
				{ page: 2, text: '   \n\n  ' },
				{ page: 3, text: 'Third.' },
			]),
		);

		expect(chunks.map(({ page, position }) => ({ page, position }))).toEqual([
			{ page: 1, position: 0 },
			{ page: 3, position: 1 },
		]);
	});

	it('Returns nothing for a document with no pages.', () => {
		expect(chunkDocument(document([]))).toEqual([]);
	});

	it('Never lets a chunk cross a page.', () => {
		const chunks = chunkDocument(
			document([
				{ page: 1, text: 'Ends without a full stop' },
				{ page: 2, text: 'starts the next page.' },
			]),
		);

		expect(chunks.map(({ page, text }) => ({ page, text }))).toEqual([
			{ page: 1, text: 'Ends without a full stop' },
			{ page: 2, text: 'starts the next page.' },
		]);
	});

	it('Numbers chunks from 0 across the whole document.', () => {
		const chunks = chunkDocument(
			document([
				{ page: 1, text: sentences(40) },
				{ page: 2, text: sentences(40) },
			]),
			{ size: 300, overlap: 50 },
		);

		expect(chunks.length).toBeGreaterThan(2);
		expect(chunks.map(({ position }) => position)).toEqual(chunks.map((_, index) => index));
		expect(chunks.map(({ id }) => id)).toEqual(chunks.map((_, index) => `document-1:${index}`));
	});

	it('Keeps every chunk within the size.', () => {
		const chunks = chunkDocument(document([{ page: 1, text: sentences(200) }]));

		expect(chunks.length).toBeGreaterThan(1);

		for (const { text } of chunks) {
			expect(text.length).toBeLessThanOrEqual(DEFAULT_CHUNK_SIZE);
			expect(text.length).toBeGreaterThan(0);
		}
	});

	it('Ends chunks at the end of a sentence when it can.', () => {
		const chunks = chunkDocument(document([{ page: 1, text: sentences(60) }]), { size: 400, overlap: 0 });

		for (const { text } of chunks) {
			expect(text.endsWith('.')).toBe(true);
		}
	});

	it('Prefers a paragraph break over a sentence end.', () => {
		const first = 'The first paragraph is short. It has two sentences.';
		const second = 'The second paragraph follows it and is long enough to push past the limit of the chunk.';
		const chunks = chunkDocument(document([{ page: 1, text: `${first}\n\n${second}` }]), { size: 90, overlap: 0 });

		expect(chunks[0]?.text).toBe(first);
	});

	it('Repeats the end of a chunk at the start of the next one.', () => {
		const text = sentences(30);
		const chunks = chunkDocument(document([{ page: 1, text }]), { size: 300, overlap: 80 });

		expect(chunks.length).toBeGreaterThan(1);

		chunks.slice(1).forEach(({ text: current }, index) => {
			const previous = chunks[index]?.text ?? '';
			const head = current.slice(0, 20);

			expect(previous).toContain(head);
		});
	});

	it('Covers all of the text, so no words are lost between chunks.', () => {
		const text = sentences(80);
		const chunks = chunkDocument(document([{ page: 1, text }]), { size: 250, overlap: 40 });
		const seen = new Set(chunks.flatMap((chunk) => chunk.text.split(/\s+/)));

		for (const word of text.split(/\s+/)) {
			expect(seen.has(word)).toBe(true);
		}
	});

	it('Never starts or ends a chunk in the middle of a word when there are spaces to break at.', () => {
		const words = new Set(sentences(80).split(/\s+/));
		const chunks = chunkDocument(document([{ page: 1, text: sentences(80) }]), { size: 250, overlap: 40 });

		for (const { text } of chunks) {
			for (const word of text.split(/\s+/)) {
				expect(words.has(word)).toBe(true);
			}
		}
	});

	it('Cuts text that has no break points at the size, with no overlap since it cannot start mid-word.', () => {
		const chunks = chunkDocument(document([{ page: 1, text: 'x'.repeat(2500) }]), { size: 1000, overlap: 100 });

		expect(chunks.map(({ text }) => text.length)).toEqual([1000, 1000, 500]);
	});

	it('Works with no overlap.', () => {
		const text = 'a'.repeat(30);
		const chunks = chunkDocument(document([{ page: 1, text }]), { size: 10, overlap: 0 });

		expect(chunks.map(({ text: piece }) => piece)).toEqual(['a'.repeat(10), 'a'.repeat(10), 'a'.repeat(10)]);
	});

	it('Ends chunks at sentences, not at the places the PDF wrapped its lines.', () => {
		const prose = Array.from({ length: 40 }, (_, index) => `Rule ${index} says that each player must roll the dice.`).join(' ');
		const wrapped = prose.replace(/(.{1,60})(\s|$)/g, '$1\n');
		const chunks = chunkDocument(document([{ page: 1, text: wrapped }]), { size: 400, overlap: 0 });

		expect(chunks.length).toBeGreaterThan(1);

		for (const { text } of chunks) {
			expect(text.endsWith('.')).toBe(true);
		}
	});

	it('Does not cut between the two halves of an emoji.', () => {
		const chunks = chunkDocument(document([{ page: 1, text: `abc${'😀'.repeat(4)}` }]), { size: 4, overlap: 0 });

		expect(chunks.map(({ text }) => text)).toEqual(['abc', '😀😀', '😀😀']);
	});

	it('Still moves forward when a chunk has room for only half an emoji.', () => {
		const chunks = chunkDocument(document([{ page: 1, text: '😀' }]), { size: 1, overlap: 0 });

		expect(chunks).toHaveLength(2);
	});

	it('Drops a piece that is only whitespace.', () => {
		const chunks = chunkDocument(document([{ page: 1, text: 'a b' }]), { size: 1, overlap: 0 });

		expect(chunks.map(({ text }) => text)).toEqual(['a', 'b']);
	});

	it('Collapses runs of spaces, Windows line breaks, and wrapped lines.', () => {
		const chunks = chunkDocument(document([{ page: 1, text: 'Roll   two\t dice.\r\nAdd  strength.\n\n\n\nDone.' }]));

		expect(chunks[0]?.text).toBe('Roll two dice. Add strength.\n\nDone.');
	});

	it('Gives the same chunks for the same text.', () => {
		const pages = [{ page: 1, text: sentences(50) }];

		expect(chunkDocument(document(pages))).toEqual(chunkDocument(document(pages)));
	});

	it('Uses the documented defaults.', () => {
		expect(DEFAULT_CHUNK_SIZE).toBe(1000);
		expect(DEFAULT_CHUNK_OVERLAP).toBe(150);
	});

	it.each([
		['a size of zero', { size: 0 }],
		['a fractional size', { size: 10.5 }],
		['a negative overlap', { overlap: -1 }],
		['an overlap equal to the size', { size: 100, overlap: 100 }],
		['an overlap larger than the size', { size: 100, overlap: 200 }],
	])('Rejects %s.', (_label, options) => {
		expect(() => chunkDocument(document([{ page: 1, text: 'Text.' }]), options)).toThrow(RangeError);
	});
});
