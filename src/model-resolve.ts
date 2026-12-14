/**
 * Pure tiered fuzzy model resolver for multi-provider catalogs (pi, dsh).
 *
 * Tiers stop at the first level with >= 1 match and fail closed on ambiguity:
 *   0. Exact match on value, label, provider/name, provider/id, id, or name.
 *   1. Case-insensitive separator-normalized match on label, id, name, or tail segment.
 *   2. Multi-token substring match across provider, id, name, and label.
 */

export interface ModelChoice {
	value: string;
	label: string;
	id?: string;
	name?: string;
	provider?: string;
}

export type ResolveModelResult =
	| { ok: true; choice: ModelChoice; exact: boolean }
	| { ok: false; kind: "ambiguous"; query: string; matches: ModelChoice[] }
	| { ok: false; kind: "not-found"; query: string; suggestions: ModelChoice[] };

const DEFAULT_MAX_LIST = 8;
const SMALL_CATALOG_LIMIT = 10;

function normalizeSep(text: string): string {
	return text
		.trim()
		.toLowerCase()
		.replace(/[\s_-]+/g, "-")
		.replace(/\/+/g, "/");
}

function tailSegment(text: string): string {
	const idx = text.lastIndexOf("/");
	return idx === -1 ? text : text.slice(idx + 1);
}

function searchableText(choice: ModelChoice): { rawLower: string; sepNorm: string } {
	const parts = [choice.provider, choice.id, choice.name, choice.label].filter(
		(part): part is string => typeof part === "string" && part.length > 0,
	);
	const joined = parts.join(" ");
	return {
		rawLower: joined.toLowerCase(),
		sepNorm: joined
			.trim()
			.toLowerCase()
			.replace(/[\s/_.-]+/g, "-"),
	};
}

function tokenizeQuery(query: string): string[] {
	return query
		.trim()
		.toLowerCase()
		.split(/[\s/_-]+/)
		.filter((token) => token.length > 0);
}

function tokenMatches(token: string, text: { rawLower: string; sepNorm: string }): boolean {
	if (text.rawLower.includes(token)) return true;
	const dotNorm = token.replace(/\.+/g, "-");
	return dotNorm.length > 0 && text.sepNorm.includes(dotNorm);
}

function tier0Matches(query: string, choices: readonly ModelChoice[]): ModelChoice[] {
	const byValue = choices.filter((choice) => choice.value === query);
	if (byValue.length > 0) return byValue;

	return choices.filter((choice) => {
		if (choice.label === query) return true;
		if (choice.id === query || choice.name === query) return true;
		if (choice.provider && choice.name && `${choice.provider}/${choice.name}` === query) return true;
		if (choice.provider && choice.id && `${choice.provider}/${choice.id}` === query) return true;
		return false;
	});
}

function tier1Candidates(choice: ModelChoice): string[] {
	const raw = [
		choice.label,
		choice.id,
		choice.name,
		choice.provider && choice.name ? `${choice.provider}/${choice.name}` : undefined,
		choice.provider && choice.id ? `${choice.provider}/${choice.id}` : undefined,
	].filter((item): item is string => typeof item === "string" && item.length > 0);

	const out = new Set<string>();
	for (const item of raw) {
		const norm = normalizeSep(item);
		if (!norm) continue;
		out.add(norm);
		const tail = tailSegment(norm);
		if (tail) out.add(tail);
	}
	return [...out];
}

function tier1Matches(query: string, choices: readonly ModelChoice[]): ModelChoice[] {
	const normQuery = normalizeSep(query);
	if (!normQuery) return [];
	return choices.filter((choice) => tier1Candidates(choice).includes(normQuery));
}

function tier2Matches(query: string, choices: readonly ModelChoice[]): ModelChoice[] {
	const tokens = tokenizeQuery(query);
	if (tokens.length === 0) return [];
	return choices.filter((choice) => {
		const text = searchableText(choice);
		return tokens.every((token) => tokenMatches(token, text));
	});
}

function bigramScore(a: string, b: string): number {
	if (a.length < 2 || b.length < 2) return a && b && b.includes(a) ? 1 : 0;
	const counts = new Map<string, number>();
	for (let i = 0; i < a.length - 1; i++) {
		const bg = a.slice(i, i + 2);
		counts.set(bg, (counts.get(bg) ?? 0) + 1);
	}
	let overlap = 0;
	for (let i = 0; i < b.length - 1; i++) {
		const bg = b.slice(i, i + 2);
		const n = counts.get(bg) ?? 0;
		if (n > 0) {
			overlap += 1;
			counts.set(bg, n - 1);
		}
	}
	return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

function rankSuggestions(query: string, choices: readonly ModelChoice[], limit = DEFAULT_MAX_LIST): ModelChoice[] {
	if (choices.length <= SMALL_CATALOG_LIMIT) return [...choices];
	const tokens = tokenizeQuery(query);
	const normQuery = normalizeSep(query);

	const scored = choices.map((choice, index) => {
		const text = searchableText(choice);
		let tokenHits = 0;
		for (const token of tokens) {
			if (tokenMatches(token, text)) tokenHits += 1;
		}
		const normLabel = normalizeSep(choice.label);
		const normTail = tailSegment(normLabel);
		const sim = Math.max(bigramScore(normQuery, normLabel), bigramScore(normQuery, normTail));
		return { choice, index, score: tokenHits * 2 + sim };
	});

	scored.sort((left, right) => right.score - left.score || left.index - right.index);
	return scored.slice(0, limit).map((entry) => entry.choice);
}

/**
 * Resolve a caller-supplied model query against a list of model choices.
 */
export function resolveModel(query: string, choices: readonly ModelChoice[]): ResolveModelResult {
	const trimmed = query.trim();
	if (!trimmed || choices.length === 0) {
		return {
			ok: false,
			kind: "not-found",
			query,
			suggestions: rankSuggestions(query, choices),
		};
	}

	const t0 = tier0Matches(trimmed, choices);
	if (t0.length === 1) return { ok: true, choice: t0[0], exact: true };
	if (t0.length > 1) return { ok: false, kind: "ambiguous", query, matches: t0 };

	const t1 = tier1Matches(trimmed, choices);
	if (t1.length === 1) return { ok: true, choice: t1[0], exact: false };
	if (t1.length > 1) return { ok: false, kind: "ambiguous", query, matches: t1 };

	const t2 = tier2Matches(trimmed, choices);
	if (t2.length === 1) return { ok: true, choice: t2[0], exact: false };
	if (t2.length > 1) return { ok: false, kind: "ambiguous", query, matches: t2 };

	return {
		ok: false,
		kind: "not-found",
		query,
		suggestions: rankSuggestions(trimmed, choices),
	};
}

/**
 * Format a candidate list up to `maxList` items with a `+N more` suffix when truncated.
 */
export function formatCandidateList(candidates: readonly ModelChoice[], maxList = DEFAULT_MAX_LIST): string {
	const shown = candidates.slice(0, maxList).map((choice) => choice.label);
	const remaining = candidates.length - shown.length;
	return remaining > 0 ? `${shown.join(", ")}, +${remaining} more` : shown.join(", ");
}

/**
 * Format a refusal/error message for a failed model resolution.
 */
export function formatModelResolveError(
	result: Extract<ResolveModelResult, { ok: false }>,
	opts: { agent: string; totalChoices: number; maxList?: number },
): string {
	const maxList = opts.maxList ?? DEFAULT_MAX_LIST;
	if (result.kind === "ambiguous") {
		return (
			`model "${result.query}" for ${opts.agent} is ambiguous (${result.matches.length} matches: ` +
			`${formatCandidateList(result.matches, maxList)}); specify provider/id`
		);
	}
	if (opts.totalChoices === 0 || result.suggestions.length === 0) {
		return `model "${result.query}" not found for ${opts.agent} (no models available)`;
	}
	const label = opts.totalChoices <= SMALL_CATALOG_LIMIT ? "available" : "closest";
	return `model "${result.query}" not found for ${opts.agent}; ${label}: ${formatCandidateList(result.suggestions, maxList)}`;
}
