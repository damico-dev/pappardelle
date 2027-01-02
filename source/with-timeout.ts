/** What `promise` gives, or `fallback` when it fails or takes longer than `ms`. */
export async function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
	fallback: T,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise.catch(() => fallback),
			new Promise<T>(resolve => {
				timer = setTimeout(() => {
					resolve(fallback);
				}, ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}
