import { describe, expect, it, jest } from '@jest/globals';
import { buildPdf } from '../../testing/buildPdf.ts';
import { buildArtworkPdf, buildScannedPdf } from '../../testing/buildScannedPdf.ts';
import { UnreadablePdfError } from './extraction.ts';
import { recognizePages, withOcr, type RecognizePages } from './ocr.ts';

// Real OCR on a generated scan. Matching is loose on case and spacing so a different system font
// cannot fail the test; what matters is that the words come out of the picture.
const normalized = (text: string | undefined): string => (text ?? '').toLowerCase().replace(/\s+/g, ' ');

describe('recognizePages', () => {
	it('Reads the text out of the requested scanned pages and nothing else.', async () => {
		const pdf = buildScannedPdf(['Free movement costs one action.', 'Resting restores two cards.', 'Exhausted heroes may rest.']);

		const texts = await recognizePages(pdf, [1, 3]);

		expect([...texts.keys()]).toEqual([1, 3]);
		expect(normalized(texts.get(1))).toContain('free movement costs one action');
		expect(normalized(texts.get(3))).toContain('exhausted heroes may rest');
	});

	it('Returns empty text for a page with nothing to read.', async () => {
		const pdf = buildScannedPdf(['']);

		await expect(recognizePages(pdf, [1])).resolves.toEqual(new Map([[1, '']]));
	});

	it('Returns empty text for a page that is only artwork instead of the noise Tesseract makes of it.', async () => {
		await expect(recognizePages(buildArtworkPdf(), [1])).resolves.toEqual(new Map([[1, '']]));
	});

	it('Returns no text, and does no work, when there are no pages to read.', async () => {
		await expect(recognizePages(Buffer.from('not even a pdf'), [])).resolves.toEqual(new Map());
	});

	it('Leaves the bytes it was given untouched.', async () => {
		const pdf = buildScannedPdf(['Same bytes in, same bytes out.']);
		const before = Buffer.from(pdf);

		await recognizePages(pdf, [1]);

		expect(Buffer.compare(pdf, before)).toBe(0);
	});

	it('Throws an unreadable-PDF error when the file is damaged.', async () => {
		await expect(recognizePages(Buffer.from('%PDF-1.4\nnot really a pdf'), [1])).rejects.toBeInstanceOf(UnreadablePdfError);
	});
});

describe('withOcr', () => {
	const pdf = buildPdf(['unused']);
	const recognizeAs = (texts: Record<number, string>) =>
		jest.fn<RecognizePages>(async (_pdf, pageNumbers) => new Map(pageNumbers.map((page) => [page, texts[page] ?? ''])));

	const FULL_PAGE = 'A page with a real amount of text on it.';

	it('Does not run OCR when every page already has a real amount of text.', async () => {
		const recognize = recognizeAs({});
		const extracted = { pages: [{ page: 1, text: FULL_PAGE }, { page: 2, text: `${FULL_PAGE} Again.` }] };

		await expect(withOcr(pdf, extracted, recognize)).resolves.toBe(extracted);
		expect(recognize).not.toHaveBeenCalled();
	});

	it('Runs OCR only on the pages with little or no text and keeps the text of the others.', async () => {
		const recognize = recognizeAs({ 2: 'Read from a scan.' });
		const extracted = {
			pages: [
				{ page: 1, text: FULL_PAGE },
				{ page: 2, text: '' },
				{ page: 3, text: `${FULL_PAGE} Too.` },
			],
		};

		const result = await withOcr(pdf, extracted, recognize);

		expect(recognize).toHaveBeenCalledTimes(1);
		expect(recognize).toHaveBeenCalledWith(pdf, [2], undefined);
		expect(result).toEqual({
			pages: [
				{ page: 1, text: FULL_PAGE },
				{ page: 2, text: 'Read from a scan.' },
				{ page: 3, text: `${FULL_PAGE} Too.` },
			],
		});
	});

	it('Passes the abort signal on to OCR.', async () => {
		const recognize = recognizeAs({});
		const { signal } = new AbortController();

		await withOcr(pdf, { pages: [{ page: 1, text: '' }] }, recognize, signal);

		expect(recognize).toHaveBeenCalledWith(pdf, [1], signal);
	});

	it('Treats a page of only whitespace and punctuation as having no text.', async () => {
		const recognize = recognizeAs({ 1: 'Found it, the words on the page.' });

		const result = await withOcr(pdf, { pages: [{ page: 1, text: ' \n\t - . ' }] }, recognize);

		expect(recognize).toHaveBeenCalledWith(pdf, [1], undefined);
		expect(result).toEqual({ pages: [{ page: 1, text: 'Found it, the words on the page.' }] });
	});

	it('Reads a picture that only has a page number or footer laid over it.', async () => {
		const recognize = recognizeAs({ 1: 'Page 12\nThe whole page that was only a picture.' });

		const result = await withOcr(pdf, { pages: [{ page: 1, text: 'Page 12' }] }, recognize);

		expect(result).toEqual({ pages: [{ page: 1, text: 'Page 12\nThe whole page that was only a picture.' }] });
	});

	it('Keeps the text layer of a short page when OCR finds no more than it has.', async () => {
		const recognize = recognizeAs({ 1: 'Fr0sthav' });

		const result = await withOcr(pdf, { pages: [{ page: 1, text: 'Frosthaven' }] }, recognize);

		expect(result).toEqual({ pages: [{ page: 1, text: 'Frosthaven' }] });
	});

	it('Keeps a page empty when OCR finds nothing on it, so page numbers still match the PDF.', async () => {
		const recognize = recognizeAs({});

		const result = await withOcr(pdf, { pages: [{ page: 1, text: '' }, { page: 2, text: FULL_PAGE }] }, recognize);

		expect(result).toEqual({ pages: [{ page: 1, text: '' }, { page: 2, text: FULL_PAGE }] });
	});

	it('Keeps a page as it was when OCR returns nothing for it.', async () => {
		const recognize = jest.fn<RecognizePages>(async () => new Map());

		const result = await withOcr(pdf, { pages: [{ page: 1, text: '' }] }, recognize);

		expect(result).toEqual({ pages: [{ page: 1, text: '' }] });
	});

	it('Lets an OCR failure through.', async () => {
		const failure = new Error('worker crashed');
		const recognize = jest.fn<RecognizePages>().mockRejectedValue(failure);

		await expect(withOcr(pdf, { pages: [{ page: 1, text: '' }] }, recognize)).rejects.toBe(failure);
	});
});
