import { describe, expect, it } from '@jest/globals';
import { buildPdf } from '../../testing/buildPdf.ts';
import { extractPages, UnreadablePdfError } from './extraction.ts';

describe('extractPages', () => {
	it('Returns the text of each page in order, numbered from 1.', async () => {
		const pdf = buildPdf(['First page.', 'Second page.', 'Third page.']);

		await expect(extractPages(pdf)).resolves.toEqual({
			pages: [
				{ page: 1, text: 'First page.' },
				{ page: 2, text: 'Second page.' },
				{ page: 3, text: 'Third page.' },
			],
		});
	});

	it('Returns empty text for a page that has none.', async () => {
		const pdf = buildPdf(['', 'Only the second page has words.']);

		await expect(extractPages(pdf)).resolves.toEqual({
			pages: [
				{ page: 1, text: '' },
				{ page: 2, text: 'Only the second page has words.' },
			],
		});
	});

	it('Keeps brackets and backslashes in the text.', async () => {
		const pdf = buildPdf(['Roll (2d6) \\ add one.']);

		await expect(extractPages(pdf)).resolves.toEqual({ pages: [{ page: 1, text: 'Roll (2d6) \\ add one.' }] });
	});

	it('Leaves the bytes it was given untouched.', async () => {
		const pdf = buildPdf(['Same bytes in, same bytes out.']);
		const before = Buffer.from(pdf);

		await extractPages(pdf);

		expect(Buffer.compare(pdf, before)).toBe(0);
	});

	it.each([
		['the file is empty', Buffer.alloc(0)],
		['the file only has the PDF marker', Buffer.from('%PDF-1.4\n')],
		['the file is damaged', Buffer.from('%PDF-1.4\nnot really a pdf')],
	])('Throws an unreadable-PDF error when %s.', async (_label, pdf) => {
		await expect(extractPages(pdf)).rejects.toBeInstanceOf(UnreadablePdfError);
	});

	it('Keeps the original failure as the cause.', async () => {
		const error = await extractPages(Buffer.from('%PDF-1.4\nnot really a pdf')).catch((failure: unknown) => failure);

		expect(error).toBeInstanceOf(UnreadablePdfError);
		expect((error as UnreadablePdfError).cause).toBeInstanceOf(Error);
	});
});
