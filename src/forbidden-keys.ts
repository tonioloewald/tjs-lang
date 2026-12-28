/**
 * Property names that enable prototype pollution. Blocked everywhere a guest can
 * name a key or a variable (the VM's member-access and scope-write guards,
 * `src/vm/runtime.ts`), in a predicate, and in a literal example — a
 * security-critical constant with a single source. Zero imports so it's safe in
 * every bundle.
 *
 * NOT for a dictionary default's argument (#5291): there `constructor` and
 * `prototype` are ordinary data, and `__badKey` (`src/lang/emitters/js.ts`) refuses
 * only what a later merge could reach a prototype through.
 */
export const FORBIDDEN_KEYS = ['__proto__', 'constructor', 'prototype'] as const

/** The same set, for `.has()` membership checks. */
export const FORBIDDEN_KEYS_SET: ReadonlySet<string> = new Set(FORBIDDEN_KEYS)
