export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `value`, or `''` for anything but a string. */
export function text(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

/** The records of a list, and none for anything but a list. */
export function records(value: unknown): Array<Record<string, unknown>> {
	return Array.isArray(value) ? value.filter(item => isRecord(item)) : [];
}
