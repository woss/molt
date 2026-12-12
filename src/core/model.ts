// molt — summarizer model selection: never hand a keyless model to the model API.
// Kept in core so tests can exercise it without loading the host SDK.

/**
 * Prefer the first candidate the host has an API key for. A role can resolve
 * (e.g. @smol → opencode-zen/gpt-6-luna) while that provider has no key after a
 * provider switch; without this every auto-molt dies in complete() with
 * "No API key" and the session silently saves nothing. Falls back to the first
 * resolvable candidate so the original error still surfaces when none is keyed.
 *
 * The host registry resolves keys asynchronously (auth cascade / OAuth refresh),
 * so the lookup is awaited.
 */
export async function pickKeyedModel<T>(
	candidates: Array<T | undefined>,
	getApiKey?: (model: T) => string | undefined | Promise<string | undefined>,
): Promise<T | undefined> {
	const present = candidates.filter((m): m is T => m !== undefined);
	if (!getApiKey) return present[0];
	for (const model of present) {
		if ((await getApiKey(model)) !== undefined) return model;
	}
	return present[0];
}
