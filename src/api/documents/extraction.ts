import { extractText, getDocumentProxy } from 'unpdf';

// pdf.js prints a warning for every quirk of a damaged file. 0 keeps errors only.
const PDFJS_QUIET = 0;

export type DocumentPage = {
	// 1-based, as printed in a PDF viewer, so it can be shown as a citation as-is.
	page: number;
	text: string;
};

export type DocumentText = {
	pages: DocumentPage[];
};

// The file has the PDF marker but cannot be read as a PDF: damaged, truncated, or password protected.
export class UnreadablePdfError extends Error {}

// What pdf.js throws for a file it cannot read. Anything else (out of memory, a bug) is our fault, not the file's.
const UNREADABLE_PDF_ERRORS = new Set(['InvalidPDFException', 'PasswordException', 'FormatError', 'XRefParseException']);

// Turns what pdf.js throws for a file it cannot read into UnreadablePdfError; anything else is rethrown as it is.
export const rethrowIfUnreadable = (error: unknown): never => {
	if (error instanceof Error && UNREADABLE_PDF_ERRORS.has(error.name)) {
		throw new UnreadablePdfError('The PDF could not be read.', { cause: error });
	}

	throw error;
};

// Reads the text of every page, in order. A page with no text layer (a scan, for example) is
// kept with empty text so page numbers always match the original PDF; OCR (see ocr.ts) fills those in.
export const extractPages = async (pdf: Buffer): Promise<DocumentText> => {
	// pdf.js takes ownership of the bytes it is given, so hand it a copy.
	const bytes = new Uint8Array(pdf);
	let document: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;

	try {
		document = await getDocumentProxy(bytes, { verbosity: PDFJS_QUIET });

		const { text } = await extractText(document);

		return { pages: text.map((pageText, index) => ({ page: index + 1, text: pageText })) };
	} catch (error) {
		return rethrowIfUnreadable(error);
	} finally {
		await document?.loadingTask.destroy();
	}
};
