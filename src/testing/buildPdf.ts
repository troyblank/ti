// Builds a small, valid PDF for tests. Each entry in `pages` becomes one page showing that text;
// an empty string makes a page with no text on it (like a scanned page would have).
// Test-only: it is left out of the deploy bundle.
const escapePdfText = (text: string): string => text.replace(/[\\()]/g, (character) => `\\${character}`);

const pageContent = (text: string): string =>
	text === '' ? '' : `BT /F1 12 Tf 72 720 Td (${escapePdfText(text)}) Tj ET`;

export const buildPdf = (pages: string[]): Buffer => {
	const pageObjectNumber = (index: number): number => 4 + index * 2;
	const contentObjectNumber = (index: number): number => 5 + index * 2;

	const objects: string[] = [
		'<< /Type /Catalog /Pages 2 0 R >>',
		`<< /Type /Pages /Kids [${pages.map((_page, index) => `${pageObjectNumber(index)} 0 R`).join(' ')}] /Count ${pages.length} >>`,
		'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
	];

	pages.forEach((text, index) => {
		const content = pageContent(text);

		objects.push(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjectNumber(index)} 0 R >>`,
			`<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
		);
	});

	let body = '%PDF-1.4\n';
	const offsets: number[] = [];

	objects.forEach((object, index) => {
		offsets.push(body.length);
		body += `${index + 1} 0 obj\n${object}\nendobj\n`;
	});

	const xrefOffset = body.length;
	const entries = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');

	body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}`;
	body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

	return Buffer.from(body, 'latin1');
};
