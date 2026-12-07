/**
 * Store Capability Battery
 * Provides Key-Value storage and lightweight in-memory Vector Search.
 */

export interface StoreCapability {
  get(key: string): Promise<any>
  set(key: string, val: any): Promise<void>
  createCollection(
    name: string,
    schema?: any,
    dimension?: number
  ): Promise<void>
  vectorAdd(collection: string, doc: any): Promise<void>
  vectorSearch(collection: string, vector: number[], k?: number): Promise<any[]>
}

export function cosineSimilarity(vecA: number[], vecB: number[]): number {
  if (vecA.length !== vecB.length) {
    throw new Error('Vectors must have the same length for cosine similarity.')
  }
  let dotProduct = 0
  let magA = 0
  let magB = 0
  for (let i = 0; i < vecA.length; i++) {
    dotProduct += vecA[i] * vecB[i]
    magA += vecA[i] * vecA[i]
    magB += vecB[i] * vecB[i]
  }
  magA = Math.sqrt(magA)
  magB = Math.sqrt(magB)
  if (magA === 0 || magB === 0) {
    return 0
  }
  return dotProduct / (magA * magB)
}

/**
 * A new in-memory KV and vector store: its own maps, for as long as the caller keeps it.
 *
 * Until 0.14.5 every call returned a view of ONE pair of module-level maps, so every run and
 * every tenant in the process shared a store: one agent read another's keys, poisoned a shared
 * `cache`, or wiped a collection, and nothing ever freed it (0.14.4 security review M4). A host
 * gives each tenant its own store, as it does with `createProcedureStore`. It is a development
 * convenience: unbounded, and gone with the process.
 */
export function getStoreCapability(): StoreCapability {
  const kvStore = new Map<string, any>()
  const collections = new Map<string, any[]>()
  return {
    async get(key: string) {
      return kvStore.get(key)
    },

    async set(key: string, val: any) {
      kvStore.set(key, val)
    },

    // Re-creating a collection empties it. (It warned on the HOST's console, once per call, so
    // an agent could flood the host's log.)
    async createCollection(name: string, _schema?: any, _dimension?: number) {
      collections.set(name, [])
    },

    async vectorAdd(collection: string, doc: any) {
      const db = collections.get(collection)
      if (!db)
        throw new Error(
          `Collection '${collection}' not found. Create it first.`
        )
      if (!doc.embedding || !Array.isArray(doc.embedding)) {
        throw new Error(
          "Document must have an 'embedding' property that is an array of numbers."
        )
      }
      db.push(doc)
    },

    async vectorSearch(collection: string, vector: number[], k = 5) {
      const db = collections.get(collection)
      if (!db)
        throw new Error(
          `Collection '${collection}' not found. Create it first.`
        )

      const scoredDocs = db.map((doc) => ({
        doc,
        score: cosineSimilarity(vector, doc.embedding),
      }))

      scoredDocs.sort((a, b) => b.score - a.score)

      return scoredDocs.slice(0, k).map((item) => item.doc)
    },
  }
}
