// Ids TI generates with randomUUID (lowercase). Anything else found in a data folder, or
// sent in a URL, is not one of ours and is never turned into a path.
const GENERATED_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isGeneratedId = (value: string): boolean => GENERATED_ID_PATTERN.test(value);
