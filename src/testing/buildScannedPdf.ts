import { deflateSync } from 'node:zlib';
import { createCanvas, type SKRSContext2D } from '@napi-rs/canvas';

const WIDTH = 1700;
const HEIGHT = 2200;

// A page picture, flattened to one gray byte per pixel as a scanner hands it over, and compressed.
const pictureOf = (draw: (context: SKRSContext2D) => void): Buffer => {
	const canvas = createCanvas(WIDTH, HEIGHT);
	const context = canvas.getContext('2d');

	context.fillStyle = '#ffffff';
	context.fillRect(0, 0, WIDTH, HEIGHT);
	draw(context);

	// RGBA to gray: the pictures here are black on white or a single hue, so the red channel says enough.
	return deflateSync(Buffer.from(context.getImageData(0, 0, WIDTH, HEIGHT).data.filter((_value, index) => index % 4 === 0)));
};

const textPicture = (text: string): Buffer =>
	pictureOf((context) => {
		context.fillStyle = '#000000';
		context.font = '64px sans-serif';
		context.textBaseline = 'top';
		context.fillText(text, 120, 200);
	});

// Full-page art with no words in it: a gradient under a field of circles, like a rulebook's illustration.
const artworkPicture = (): Buffer =>
	pictureOf((context) => {
		const gradient = context.createLinearGradient(0, 0, WIDTH, HEIGHT);

		gradient.addColorStop(0, '#222233');
		gradient.addColorStop(1, '#ddddbb');
		context.fillStyle = gradient;
		context.fillRect(0, 0, WIDTH, HEIGHT);

		for (let circle = 0; circle < 400; circle += 1) {
			context.fillStyle = `hsl(${circle * 7}, 60%, ${20 + (circle % 5) * 12}%)`;
			context.beginPath();
			context.arc((circle * 137) % WIDTH, (circle * 271) % HEIGHT, 10 + (circle % 40), 0, 7);
			context.fill();
		}
	});

const buildImagePdf = (pictures: Buffer[]): Buffer => {
	const objects: string[] = ['<< /Type /Catalog /Pages 2 0 R >>'];
	const kids = pictures.map((_picture, index) => `${3 + index * 3} 0 R`).join(' ');

	objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pictures.length} >>`);

	pictures.forEach((picture, index) => {
		const pageNumber = 3 + index * 3;
		const content = 'q 612 0 0 792 0 0 cm /Scan Do Q';
		const image = picture.toString('latin1');

		objects.push(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Scan ${pageNumber + 2} 0 R >> >> /Contents ${pageNumber + 1} 0 R >>`,
			`<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
			`<< /Type /XObject /Subtype /Image /Width ${WIDTH} /Height ${HEIGHT} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.length} >>\nstream\n${image}\nendstream`,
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

// A PDF whose pages are pictures of text and carry no text layer at all, like a scanned book.
// An empty string makes a page that is blank (no text layer and nothing to read in the picture).
export const buildScannedPdf = (pages: string[]): Buffer => buildImagePdf(pages.map(textPicture));

// A one-page PDF that is only an illustration: no text layer and no words in the picture.
export const buildArtworkPdf = (): Buffer => buildImagePdf([artworkPicture()]);
