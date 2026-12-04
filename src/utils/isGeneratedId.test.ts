import { randomUUID } from 'node:crypto';
import { describe, expect, it } from '@jest/globals';
import { isGeneratedId } from './isGeneratedId.ts';

describe('isGeneratedId', () => {
	it('Accepts a lowercase UUID.', () => {
		expect(isGeneratedId(randomUUID())).toBe(true);
	});

	it.each([
		['an uppercase UUID', randomUUID().toUpperCase()],
		['a name that is not a UUID', 'not-a-uuid'],
		['a NAS system folder', '@eaDir'],
		['a path', '../../etc/passwd'],
		['an empty string', ''],
		['a UUID with extra characters around it', `x${randomUUID()}x`],
	])('Rejects %s.', (_label, value) => {
		expect(isGeneratedId(value)).toBe(false);
	});
});
