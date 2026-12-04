import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const getDocumentProxy = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const extractText = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const destroy = jest.fn<() => Promise<void>>();

jest.unstable_mockModule('unpdf', () => ({ getDocumentProxy, extractText }));

const { extractPages, UnreadablePdfError } = await import('./extraction.ts');

const namedError = (name: string): Error => Object.assign(new Error('pdf.js failure'), { name });

describe('extractPages failures', () => {
	beforeEach(() => {
		jest.resetAllMocks();
		destroy.mockResolvedValue();
		getDocumentProxy.mockResolvedValue({ loadingTask: { destroy } });
	});

	it.each(['InvalidPDFException', 'PasswordException', 'FormatError', 'XRefParseException'])(
		'Treats %s from pdf.js as an unreadable PDF.',
		async (name) => {
			getDocumentProxy.mockRejectedValue(namedError(name));

			await expect(extractPages(Buffer.from('%PDF-'))).rejects.toBeInstanceOf(UnreadablePdfError);
		},
	);

	it('Treats a pdf.js read failure on a page as an unreadable PDF and still closes the document.', async () => {
		extractText.mockRejectedValue(namedError('FormatError'));

		await expect(extractPages(Buffer.from('%PDF-'))).rejects.toBeInstanceOf(UnreadablePdfError);
		expect(destroy).toHaveBeenCalledTimes(1);
	});

	it('Lets an unrelated failure through as it is, not as an unreadable PDF.', async () => {
		const failure = new RangeError('out of memory');

		getDocumentProxy.mockRejectedValue(failure);

		await expect(extractPages(Buffer.from('%PDF-'))).rejects.toBe(failure);
	});

	it('Lets a thrown value that is not an Error through as it is.', async () => {
		getDocumentProxy.mockRejectedValue('boom');

		await expect(extractPages(Buffer.from('%PDF-'))).rejects.toBe('boom');
	});

	it('Reports a failure to close the document as itself, not as an unreadable PDF.', async () => {
		const failure = new Error('could not close');

		extractText.mockResolvedValue({ text: ['A page.'] });
		destroy.mockRejectedValue(failure);

		await expect(extractPages(Buffer.from('%PDF-'))).rejects.toBe(failure);
	});
});
