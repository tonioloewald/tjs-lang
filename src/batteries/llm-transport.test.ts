/**
 * Deterministic coverage for the REAL LM Studio HTTP client (`getLLMCapability`).
 *
 * This is our plumbing — request shape, response parsing, error mapping — and it
 * has nothing to do with what a model actually says. It used to be tested ONLY
 * live (src/batteries/models.integration.test.ts), which is backwards: the code
 * we own should be tested deterministically and always, and a real model kept for
 * the one thing only it can prove (that the wire still works against reality).
 *
 * Note batteries.test.ts does NOT cover this: its `createMockLLMBattery`
 * re-implements predict/embed rather than exercising `getLLMCapability`, so the
 * real client's parse paths (`data.choices[0].message`, `data.data[0].embedding`)
 * and its error mapping were untested. They are the exact things that break when
 * an endpoint's response shape drifts.
 *
 * A fixture HTTP server (real localhost socket, no external network) stands in for
 * LM Studio via the injectable `baseUrl`, so the real `fetch` + parse path runs.
 * Fast and deterministic — belongs in test:fast, not behind SKIP_LLM_TESTS.
 */
import { describe, it, expect } from 'bun:test'
import { getLLMCapability } from './llm'
import { checkVision, isEmbeddingModel, looksLikeVisionModel } from './audit'
import type { LocalModels } from './models'

// getLLMCapability only ever calls .getLLM()/.getStructuredLLM()/.getEmbedding()
// on its models arg, so a duck-typed stand-in is enough — and lets us assert
// which model id each path selects without a live audit.
const fakeModels = {
  getLLM: () => ({ id: 'chat-model' }),
  getStructuredLLM: () => ({ id: 'structured-model' }),
  getEmbedding: () => ({ id: 'embed-model' }),
} as unknown as LocalModels

interface Captured {
  path: string
  body: any
}

/**
 * Spin up a throwaway LM Studio stand-in. `respond` maps the request to a
 * { status?, json } response; every request is recorded for assertions.
 */
function fixtureLMStudio(
  respond: (path: string, body: any) => { status?: number; json: any }
) {
  const captured: Captured[] = []
  // 127.0.0.1 at both ends: `localhost` may resolve to ::1 first, where another process can hold
  // the same port number, so a probe reached the wrong server and judged it (a rare test:fast flake)
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      const body = await req.json().catch(() => ({}))
      captured.push({ path: url.pathname, body })
      const { status = 200, json } = respond(url.pathname, body)
      return new Response(JSON.stringify(json), {
        status,
        headers: { 'Content-Type': 'application/json' },
      })
    },
  })
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    captured,
    stop: () => server.stop(true),
  }
}

describe('getLLMCapability — the real LM Studio HTTP client', () => {
  it('predict() sends system+user messages and parses choices[0].message', async () => {
    const fx = fixtureLMStudio(() => ({
      json: { choices: [{ message: { role: 'assistant', content: 'blue' } }] },
    }))
    try {
      const { predict } = getLLMCapability(fakeModels, fx.baseUrl)
      const res = await predict('You are terse.', 'sky color?')

      expect(res.content).toBe('blue')

      const req = fx.captured.at(-1)!
      expect(req.path).toBe('/v1/chat/completions')
      expect(req.body.model).toBe('chat-model')
      expect(req.body.messages).toEqual([
        { role: 'system', content: 'You are terse.' },
        { role: 'user', content: 'sky color?' },
      ])
    } finally {
      fx.stop()
    }
  })

  it('predict() uses the STRUCTURED model and forwards response_format', async () => {
    const fx = fixtureLMStudio(() => ({
      json: { choices: [{ message: { content: '{"a":1}' } }] },
    }))
    try {
      const { predict } = getLLMCapability(fakeModels, fx.baseUrl)
      const rf = { type: 'json_schema', json_schema: { name: 't', schema: {} } }
      await predict('sys', 'give json', [], rf)

      const req = fx.captured.at(-1)!
      // A response_format request must select the structured-capable model, not
      // the plain LLM — a distinction models.getStructuredLLM() exists to make.
      expect(req.body.model).toBe('structured-model')
      expect(req.body.response_format).toEqual(rf)
    } finally {
      fx.stop()
    }
  })

  it('predict() omits an empty tools array (the LM Studio lazy-grammar 400 guard)', async () => {
    const fx = fixtureLMStudio(() => ({
      json: { choices: [{ message: { content: 'ok' } }] },
    }))
    try {
      const { predict } = getLLMCapability(fakeModels, fx.baseUrl)

      await predict('sys', 'hi', [])
      expect('tools' in fx.captured.at(-1)!.body).toBe(false)

      await predict('sys', 'hi', [
        { type: 'function', function: { name: 'f' } },
      ])
      expect(fx.captured.at(-1)!.body.tools).toHaveLength(1)
    } finally {
      fx.stop()
    }
  })

  it('predict() sends a message-array user as the conversation itself (rc.2 cumulative review 3)', async () => {
    // It used to become ONE user message whose text was undefined, while the atom and its error
    // message advertised arrays. The atom forwards the array admitted and rebuilt.
    const fx = fixtureLMStudio(() => ({
      json: { choices: [{ message: { content: 'ok' } }] },
    }))
    try {
      const { predict } = getLLMCapability(fakeModels, fx.baseUrl)
      const turns = [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
        { role: 'user', content: [{ type: 'text', text: 'and now?' }] },
      ]
      await predict('sys', turns as any)
      expect(fx.captured.at(-1)!.body.messages).toEqual([
        { role: 'system', content: 'sys' },
        ...turns,
      ])
    } finally {
      fx.stop()
    }
  })

  it('predict() falls back to an empty content when the model returns no choices', async () => {
    const fx = fixtureLMStudio(() => ({ json: { choices: [] } }))
    try {
      const { predict } = getLLMCapability(fakeModels, fx.baseUrl)
      expect((await predict('sys', 'x')).content).toBe('')
    } finally {
      fx.stop()
    }
  })

  it('embed() posts to /embeddings and parses data[0].embedding', async () => {
    const vec = Array.from({ length: 384 }, (_, i) => i / 384)
    const fx = fixtureLMStudio(() => ({ json: { data: [{ embedding: vec }] } }))
    try {
      const { embed } = getLLMCapability(fakeModels, fx.baseUrl)
      const res = await embed('some text')

      expect(res).toEqual(vec)
      const req = fx.captured.at(-1)!
      expect(req.path).toBe('/v1/embeddings')
      expect(req.body.model).toBe('embed-model')
      expect(req.body.input).toBe('some text')
    } finally {
      fx.stop()
    }
  })

  it('predict() maps a non-OK response to an LLM Error', async () => {
    const fx = fixtureLMStudio(() => ({ status: 500, json: { error: 'boom' } }))
    try {
      const { predict } = getLLMCapability(fakeModels, fx.baseUrl)
      await expect(predict('sys', 'x')).rejects.toThrow(/LLM Error: 500/)
    } finally {
      fx.stop()
    }
  })

  it('embed() maps a non-OK response to an Embedding Error', async () => {
    const fx = fixtureLMStudio(() => ({ status: 503, json: {} }))
    try {
      const { embed } = getLLMCapability(fakeModels, fx.baseUrl)
      await expect(embed('x')).rejects.toThrow(/Embedding Error: 503/)
    } finally {
      fx.stop()
    }
  })

  it('a refused connection becomes friendly, backend-neutral guidance', async () => {
    // Port 1 is never listening — the connect is refused (ECONNREFUSED), which
    // the client is supposed to translate into actionable guidance rather than a
    // raw socket error. The guidance names the URL it tried and the env var that
    // repoints it (the backend is any OpenAI-compatible server — MLX, LM Studio…).
    const { predict } = getLLMCapability(fakeModels, 'http://localhost:1/v1')
    await expect(predict('sys', 'x')).rejects.toThrow(
      /No local LLM server reachable at http:\/\/localhost:1\/v1.*TJS_LLM_BASE_URL/
    )
  })
})

/**
 * `checkVision` — the multimodal probe, on the fixture server.
 *
 * This existed with 0% function coverage in the fast lane, exercised only when a real
 * model happened to be loaded. That gap is exactly how 0.13.0-beta.1 shipped a divergent
 * SECOND probe in the demo which asserted on the model's ANSWER instead of the response
 * SHAPE: a thinking model returning empty content was judged blind, and the demo's vision
 * tests went red on a machine where vision worked fine.
 *
 * The contract these pin: ask about SHAPE, never content. A model that accepts the
 * multimodal request supports vision, however uselessly it then answers.
 */
describe('checkVision — the multimodal capability probe', () => {
  it('sends a standard OpenAI image_url block with a non-degenerate image', async () => {
    const fx = fixtureLMStudio(() => ({
      json: { choices: [{ message: { content: 'red' } }] },
    }))
    try {
      expect(await checkVision(fx.baseUrl, 'some-vlm')).toBe(true)

      expect(fx.captured).toHaveLength(1)
      const { path, body } = fx.captured[0]!
      expect(path).toBe('/v1/chat/completions')
      expect(body.model).toBe('some-vlm')

      // The content array is the part servers disagree about, so pin its shape:
      // mlx-omni-server rejects this exact block at the Pydantic layer, and LM Studio
      // requires it. Drift here is live, not hypothetical.
      const content = body.messages[0].content
      expect(Array.isArray(content)).toBe(true)
      expect(content.map((c: any) => c.type)).toEqual(['text', 'image_url'])

      // NOT 1x1 — degenerate sizes are rejected by real preprocessors ("Cannot handle
      // this data type (1,1,1)"), which reads as "no vision model" rather than as a bug.
      const url: string = content[1].image_url.url
      expect(url.startsWith('data:image/png;base64,')).toBe(true)
      expect(url.length).toBeGreaterThan(100)
    } finally {
      fx.stop()
    }
  })

  it('judges on SHAPE, not content — an empty answer is still a vision model', async () => {
    // gemma-4 is a thinking model: it accepts the image and returns content: ''. The
    // content-based probe this replaces called that a failure. It is not.
    const fx = fixtureLMStudio(() => ({
      json: { choices: [{ message: { content: '' } }] },
    }))
    try {
      expect(await checkVision(fx.baseUrl, 'gemma-4-e4b')).toBe(true)
    } finally {
      fx.stop()
    }
  })

  it('a wrong answer is still a vision model', async () => {
    const fx = fixtureLMStudio(() => ({
      json: { choices: [{ message: { content: 'a photo of a dog' } }] },
    }))
    try {
      expect(await checkVision(fx.baseUrl, 'bad-but-multimodal')).toBe(true)
    } finally {
      fx.stop()
    }
  })

  it('non-2xx means no vision (the server rejected the multimodal request)', async () => {
    const fx = fixtureLMStudio(() => ({
      status: 400,
      json: { error: 'This model does not support images' },
    }))
    try {
      expect(await checkVision(fx.baseUrl, 'text-only-model')).toBe(false)
    } finally {
      fx.stop()
    }
  })

  it('an unreachable server is false, not a throw', async () => {
    // Callers use this to CHOOSE a model; it must never reject.
    expect(await checkVision('http://localhost:1/v1', 'anything')).toBe(false)
  })
})

describe('model name heuristics — a hint for ordering, never a filter', () => {
  it('ranks known multimodal families, INCLUDING the ones added after it was written', () => {
    // The regression this pins: the list said `gemma-3` and not `gemma-4`, in three
    // separate copies, so a vision-capable model sorted last (and in one copy was
    // excluded outright).
    for (const id of [
      'gemma-4-e4b',
      'gemma-3-12b',
      'qwen2.5-vl-7b',
      'llava-1.5',
      'pixtral-12b',
      'some-vision-model',
    ]) {
      expect(looksLikeVisionModel(id)).toBe(true)
    }
  })

  it('does not claim text-only models are multimodal', () => {
    for (const id of ['qwen2.5-7b-instruct', 'llama-3.1-8b', 'mistral-7b']) {
      expect(looksLikeVisionModel(id)).toBe(false)
    }
  })

  it('recognises embedding endpoints, which cannot answer a chat probe', () => {
    expect(isEmbeddingModel('text-embedding-nomic-v1.5')).toBe(true)
    expect(isEmbeddingModel('qwen2.5-7b-instruct')).toBe(false)
  })

  it('DELIBERATELY under-matches: a missed embedding model costs one wasted probe', () => {
    // `bge-small-en-v1.5` is an embedding model with no "embed" in its id, so this
    // returns false and we will probe it and get a 400 back. That is the CHEAP error.
    //
    // The asymmetry is the whole design: this filter's only job is to avoid loading a
    // model that cannot answer. Guessing "embedding" too eagerly would exclude a chat
    // model from vision discovery entirely — which is precisely how the vision-name
    // heuristic failed three times. A wasted probe is recoverable; an excluded
    // candidate is invisible. Widen this only with evidence, not with intuition.
    expect(isEmbeddingModel('bge-small-en-v1.5')).toBe(false)
  })
})
