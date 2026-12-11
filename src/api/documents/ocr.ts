import { createRequire } from 'node:module';
import path from 'node:path';
import { createWorker, OEM } from 'tesseract.js';
import { getDocumentProxy, renderPageAsImage } from 'unpdf';
import { rethrowIfUnreadable, type DocumentText } from './extraction.ts';

// Tesseract reads best at about 300 DPI; a PDF page is laid out at 72 points per inch.
const OCR_DPI = 300;
const PDF_POINTS_PER_INCH = 72;
// A letter page at 300 DPI is 8.4 megapixels and A3 is 17. A larger page (a poster-size map) is drawn
// smaller so it still fits: unbounded, a 36x48 inch page needs about 2GB and Tesseract fails on it.
const MAX_PIXELS = 25_000_000;
// Page confidence (0-100) below which Tesseract's output is treated as noise. Typed and scanned text
// scores 85-95; artwork with no words scores 0-35 and still produces gibberish.
const MIN_CONFIDENCE = 60;
// Upper bound for drawing and reading one page, so a stuck worker cannot hold an upload forever.
const PAGE_TIMEOUT_MS = 120_000;
// A page with fewer letters and digits than this is not trusted to be fully read by text extraction:
// a scan with only a page number or a footer laid over the picture has a text layer too.
const MIN_TEXT_CHARACTERS = 20;
const PDFJS_QUIET = 0;

export class OcrTimeoutError extends Error {}

// The English model ships in node_modules (the "best" LSTM weights, about 3MB), so OCR never
// reaches the Internet. tesseract.js would otherwise download it from a CDN on first use.
const languageDirectory = (): string =>
	path.join(path.dirname(createRequire(import.meta.url).resolve('@tesseract.js-data/eng')), '4.0.0_best_int');

// Reads the text of the given pages (1-based) by rendering each to an image and running OCR on it.
// Returns the text by page number. A page with nothing legible comes back as an empty string.
// Aborting the signal (the client went away) stops the work as soon as the current page is done or dropped.
export type RecognizePages = (pdf: Buffer, pageNumbers: number[], signal?: AbortSignal) => Promise<Map<number, string>>;

// Gives up on `work` when time runs out or the signal aborts. The work itself cannot be cancelled;
// the caller closing the OCR worker is what makes it stop.
const limited = <T>(work: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> =>
	new Promise<T>((resolve, reject) => {
		signal?.throwIfAborted();

		// Whichever way this ends, the timer and the listener go with it.
		const finish = (settle: () => void) => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			settle();
		};
		const onAbort = () => finish(() => reject(signal?.reason));
		const timer = setTimeout(() => finish(() => reject(new OcrTimeoutError('OCR took too long on a page.'))), timeoutMs);

		signal?.addEventListener('abort', onAbort, { once: true });
		work.then(
			(value) => finish(() => resolve(value)),
			(error: unknown) => finish(() => reject(error)),
		);
	});

// `pageTimeoutMs` is a parameter so tests do not wait two minutes.
export const createRecognizePages = (pageTimeoutMs: number = PAGE_TIMEOUT_MS): RecognizePages => {
	// OCR saturates the CPU and holds a rendered page in memory, so uploads wait their turn.
	let queue: Promise<unknown> = Promise.resolve();

	const recognizeNow: RecognizePages = async (pdf, pageNumbers, signal) => {
		const texts = new Map<number, string>();

		if (pageNumbers.length === 0) {
			return texts;
		}

		signal?.throwIfAborted();

		let document: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
		let worker: Awaited<ReturnType<typeof createWorker>> | undefined;

		try {
			// pdf.js takes ownership of the bytes it is given, so hand it a copy.
			const openDocument = await getDocumentProxy(new Uint8Array(pdf), { verbosity: PDFJS_QUIET });

			document = openDocument;

			const openWorker = await createWorker('eng', OEM.LSTM_ONLY, {
				langPath: languageDirectory(),
				gzip: true,
				// The default caches the model in the working directory.
				cacheMethod: 'none',
			});

			worker = openWorker;

			const readPage = async (pageNumber: number): Promise<string> => {
				const { width, height } = (await openDocument.getPage(pageNumber)).getViewport({ scale: 1 });
				const scale = Math.min(OCR_DPI / PDF_POINTS_PER_INCH, Math.sqrt(MAX_PIXELS / (width * height)));
				const image = await renderPageAsImage(openDocument, pageNumber, {
					canvasImport: () => import('@napi-rs/canvas'),
					scale,
				});
				const { data } = await openWorker.recognize(Buffer.from(image));

				return data.confidence >= MIN_CONFIDENCE ? data.text.trim() : '';
			};

			// One page at a time: a rendered page is tens of megabytes and OCR already uses the CPU.
			for (const pageNumber of pageNumbers) {
				texts.set(pageNumber, await limited(readPage(pageNumber), pageTimeoutMs, signal));
			}

			return texts;
		} catch (error) {
			return rethrowIfUnreadable(error);
		} finally {
			await worker?.terminate();
			await document?.loadingTask.destroy();
		}
	};

	return (pdf, pageNumbers, signal) => {
		const job = queue.then(() => recognizeNow(pdf, pageNumbers, signal));

		queue = job.catch(() => undefined);

		return job;
	};
};

export const recognizePages: RecognizePages = createRecognizePages();

const countLettersAndDigits = (text: string): number => text.replace(/[^\p{L}\p{N}]/gu, '').length;

// Text extraction is enough for any page that has a real amount of text, so OCR only runs on pages
// with almost none: scans, image-only pages, and pictures with just a page number on top. A PDF whose
// pages all have text never starts OCR. OCR text replaces a page's text only when it found more than
// the text layer had, so a short real caption is never swapped for noise. Page numbers never move,
// and a page OCR finds nothing on keeps whatever it had (often just empty).
export const withOcr = async (
	pdf: Buffer,
	extracted: DocumentText,
	recognize: RecognizePages,
	signal?: AbortSignal,
): Promise<DocumentText> => {
	const sparsePages = extracted.pages
		.filter(({ text }) => countLettersAndDigits(text) < MIN_TEXT_CHARACTERS)
		.map(({ page }) => page);

	if (sparsePages.length === 0) {
		return extracted;
	}

	const recognized = await recognize(pdf, sparsePages, signal);

	return {
		pages: extracted.pages.map((entry) => {
			const found = recognized.get(entry.page) ?? '';

			return countLettersAndDigits(found) > countLettersAndDigits(entry.text) ? { ...entry, text: found } : entry;
		}),
	};
};
