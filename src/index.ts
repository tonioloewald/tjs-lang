// Primary exports from new structure
export * from './lang'
// The VM's public surface is a written list (0.15; it was `export *` of the runtime, 161 names).
// No batteries (0.15): the LM Studio capabilities and their atoms are `tjs-lang/batteries`.
export * from './vm/public'
export * from './builder'
export * from './types'

// Legacy re-exports for backwards compatibility
// These will be removed in a future version
export * from './transpiler' // Re-exports from ./lang
