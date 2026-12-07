import { getStoreCapability as getStoreCapabilityDefault } from './store'
import { getLLMCapability } from './llm'
import { LocalModels } from './models'
import { systemClock, systemRandom } from '../vm/system-sources'

// Check if we're in a browser on HTTPS (can't connect to local HTTP endpoints)
const isBrowser = typeof window !== 'undefined'
const isHttps = isBrowser && window.location.protocol === 'https:'

// Lazy initialization - don't audit on import
let localModels: LocalModels | null = null
let llm: ReturnType<typeof getLLMCapability> | null = null
let initializationAttempted = false

async function ensureInitialized() {
  if (initializationAttempted) {
    return { localModels, llm }
  }
  initializationAttempted = true

  // Skip local LLM initialization on HTTPS (mixed content would block it anyway)
  if (isHttps) {
    console.log(
      '📡 HTTPS detected - local LLM endpoints disabled. Use HTTP for local LLM support.'
    )
    return { localModels: null, llm: null }
  }

  try {
    localModels = new LocalModels()
    await localModels.audit()
    llm = getLLMCapability(localModels)
  } catch (e) {
    console.warn('⚠️ Could not connect to local LLM:', e)
  }
  return { localModels, llm }
}

export async function getBatteries() {
  const { localModels, llm } = await ensureInitialized()
  return {
    // zero-config local development grants the real clock and random source (#4091)
    clock: systemClock,
    random: systemRandom,
    vector: llm ? { embed: llm.embed } : undefined,
    store: getStoreCapabilityDefault(),
    llmBattery: llm,
    models: localModels,
  }
}

export async function getStandardCapabilities() {
  return getBatteries()
}

// For non-async access (after initialization)
export { LocalModels, getLLMCapability, getStoreCapabilityDefault }

/**
 * A batteries object built now, synchronously, with its OWN store and no model server (for
 * tests and simple use cases; `await getBatteries()` adds the local model). One per tenant.
 *
 * It replaces the `batteries` constant (0.14.5): built once at import, it held ONE store for
 * every run and tenant in the process, so one agent read another's keys (0.14.5 pre-release
 * review M-B).
 */
export function createBatteries() {
  return {
    clock: systemClock,
    random: systemRandom,
    store: getStoreCapabilityDefault(),
    llmBattery: null as ReturnType<typeof getLLMCapability> | null,
    vector: undefined as
      | { embed: (text: string) => Promise<number[]> }
      | undefined,
    models: null as LocalModels | null,
  }
}
