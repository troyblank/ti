import * as fs from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const getDocumentProxy = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const renderPageAsImage = jest.fn<(...args: unknown[]) => Promise<Uint8Array>>();
const destroy = jest.fn<() => Promise<void>>();
const getViewport = jest.fn<(options: { scale: number }) => { width: number; height: number }>();
const getPage = jest.fn<(pageNumber: number) => Promise<unknown>>();
const recognize = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const terminate = jest.fn<() => Promise<void>>();
const createWorker = jest.fn<(...args: unknown[]) => Promise<unknown>>();

// extraction.ts, which ocr.ts shares its error handling with, imports extractText from the same module.
jest.unstable_mockModule('unpdf', () => ({ getDocumentProxy, renderPageAsImage, extractText: jest.fn() }));
jest.unstable_mockModule('tesseract.js', () => ({ createWorker, OEM: { LSTM_ONLY: 1 } }));

const { createRecognizePages, OcrTimeoutError, recognizePages } = await import('./ocr.ts');
const { UnreadablePdfError } = await import('./extraction.ts');

const namedError = (name: string): Error => Object.assign(new Error('pdf.js failure'), { name });
const read = (text: string, confidence = 90) => ({ data: { text, confidence } });
const never = () => new Promise<never>(() => {});
const pdf = Buffer.from('%PDF-');

describe('recognizePages failures', () => {
	beforeEach(() => {
		jest.resetAllMocks();
		destroy.mockResolvedValue();
		terminate.mockResolvedValue();
		getViewport.mockReturnValue({ width: 612, height: 792 });
		getPage.mockResolvedValue({ getViewport });
		getDocumentProxy.mockResolvedValue({ loadingTask: { destroy }, getPage });
		createWorker.mockResolvedValue({ recognize, terminate });
		renderPageAsImage.mockResolvedValue(new Uint8Array([1, 2, 3]));
		recognize.mockResolvedValue(read(' Some words.\n'));
	});

	it('Reads the model from disk, never from the Internet, and keeps nothing in the working directory.', async () => {
		await recognizePages(pdf, [1]);

		const [language, engine, options] = createWorker.mock.calls[0] as [string, number, Record<string, unknown>];

		expect(language).toBe('eng');
		expect(engine).toBe(1);
		expect(options).toMatchObject({ gzip: true, cacheMethod: 'none' });
		expect(path.isAbsolute(String(options.langPath))).toBe(true);
		await expect(fs.access(path.join(String(options.langPath), 'eng.traineddata.gz'))).resolves.toBeUndefined();
	});

	it('Trims the text it reads and closes the worker and the document.', async () => {
		await expect(recognizePages(pdf, [4])).resolves.toEqual(new Map([[4, 'Some words.']]));
		expect(getPage).toHaveBeenCalledWith(4);
		expect(terminate).toHaveBeenCalledTimes(1);
		expect(destroy).toHaveBeenCalledTimes(1);
	});

	describe('page size', () => {
		const renderedPixels = () => {
			const { width, height } = getViewport.mock.results[0]?.value as { width: number; height: number };
			const { scale } = renderPageAsImage.mock.calls[0]?.[2] as { scale: number };

			return { scale, pixels: width * scale * (height * scale) };
		};

		it('Draws an ordinary page at 300 DPI.', async () => {
			await recognizePages(pdf, [1]);

			expect(renderedPixels().scale).toBeCloseTo(300 / 72);
		});

		it('Draws a poster-size page smaller so it stays within the pixel budget.', async () => {
			getViewport.mockReturnValue({ width: 2592, height: 3456 });

			await recognizePages(pdf, [1]);

			const { scale, pixels } = renderedPixels();

			expect(scale).toBeLessThan(300 / 72);
			expect(pixels).toBeLessThanOrEqual(25_000_000);
			expect(pixels).toBeGreaterThan(24_000_000);
		});
	});

	describe('noise', () => {
		it('Returns empty text when Tesseract is not confident in what it read.', async () => {
			recognize.mockResolvedValue(read('Fa\nrE .\noy Cm', 33));

			await expect(recognizePages(pdf, [1])).resolves.toEqual(new Map([[1, '']]));
		});

		it('Keeps text read with confidence right at the cutoff.', async () => {
			recognize.mockResolvedValue(read('Borderline but real.', 60));

			await expect(recognizePages(pdf, [1])).resolves.toEqual(new Map([[1, 'Borderline but real.']]));
		});
	});

	describe('failures', () => {
		it('Closes the worker and the document when a page cannot be drawn.', async () => {
			const failure = new RangeError('out of memory');

			renderPageAsImage.mockRejectedValue(failure);

			await expect(recognizePages(pdf, [1])).rejects.toBe(failure);
			expect(terminate).toHaveBeenCalledTimes(1);
			expect(destroy).toHaveBeenCalledTimes(1);
		});

		it('Closes the worker and the document when a page cannot be read.', async () => {
			const failure = new Error('recognition failed');

			recognize.mockRejectedValue(failure);

			await expect(recognizePages(pdf, [1])).rejects.toBe(failure);
			expect(terminate).toHaveBeenCalledTimes(1);
			expect(destroy).toHaveBeenCalledTimes(1);
		});

		it('Closes the document when OCR cannot start.', async () => {
			const failure = new Error('model missing');

			createWorker.mockRejectedValue(failure);

			await expect(recognizePages(pdf, [1])).rejects.toBe(failure);
			expect(terminate).not.toHaveBeenCalled();
			expect(destroy).toHaveBeenCalledTimes(1);
		});

		it('Treats a pdf.js read failure on a page as an unreadable PDF.', async () => {
			renderPageAsImage.mockRejectedValue(namedError('FormatError'));

			await expect(recognizePages(pdf, [1])).rejects.toBeInstanceOf(UnreadablePdfError);
			expect(terminate).toHaveBeenCalledTimes(1);
		});
	});

	describe('time limit', () => {
		it('Gives up on a page that takes too long and closes the worker so it stops.', async () => {
			recognize.mockImplementation(never);

			await expect(createRecognizePages(10)(pdf, [1])).rejects.toBeInstanceOf(OcrTimeoutError);
			expect(terminate).toHaveBeenCalledTimes(1);
			expect(destroy).toHaveBeenCalledTimes(1);
		});

		it('Does not time out a page that finishes in time.', async () => {
			await expect(createRecognizePages(1000)(pdf, [1, 2])).resolves.toEqual(
				new Map([
					[1, 'Some words.'],
					[2, 'Some words.'],
				]),
			);
		});
	});

	describe('cancelling', () => {
		it('Does no work when the client is already gone.', async () => {
			const controller = new AbortController();

			controller.abort();

			await expect(recognizePages(pdf, [1], controller.signal)).rejects.toBe(controller.signal.reason);
			expect(getDocumentProxy).not.toHaveBeenCalled();
		});

		it('Stops in the middle of a page when the client goes away, and closes the worker.', async () => {
			const controller = new AbortController();

			recognize.mockImplementation(() => {
				controller.abort();

				return never();
			});

			const error = await recognizePages(pdf, [1, 2], controller.signal).catch((failure: unknown) => failure);

			expect(error).toBe(controller.signal.reason);
			expect(recognize).toHaveBeenCalledTimes(1);
			expect(terminate).toHaveBeenCalledTimes(1);
			expect(destroy).toHaveBeenCalledTimes(1);
		});

		it('Does not start the next page once the client is gone.', async () => {
			const controller = new AbortController();

			recognize.mockImplementation(async () => {
				controller.abort();

				return read('First page, read in full.');
			});

			const error = await recognizePages(pdf, [1, 2], controller.signal).catch((failure: unknown) => failure);

			expect(error).toBe(controller.signal.reason);
			expect(recognize).toHaveBeenCalledTimes(1);
		});
	});

	describe('queue', () => {
		it('Reads one upload at a time, in the order they arrived.', async () => {
			const recognizeQueued = createRecognizePages();
			let release: () => void = () => {};

			recognize.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(read('First upload.')))));

			const first = recognizeQueued(pdf, [1]);
			const second = recognizeQueued(pdf, [1]);

			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(getDocumentProxy).toHaveBeenCalledTimes(1);

			release();

			await expect(first).resolves.toEqual(new Map([[1, 'First upload.']]));
			await expect(second).resolves.toEqual(new Map([[1, 'Some words.']]));
			expect(getDocumentProxy).toHaveBeenCalledTimes(2);
		});

		it('Still runs the next upload after one fails.', async () => {
			const recognizeQueued = createRecognizePages();

			recognize.mockRejectedValueOnce(new Error('first one failed'));

			const first = recognizeQueued(pdf, [1]);
			const second = recognizeQueued(pdf, [1]);

			await expect(first).rejects.toThrow('first one failed');
			await expect(second).resolves.toEqual(new Map([[1, 'Some words.']]));
		});
	});
});
