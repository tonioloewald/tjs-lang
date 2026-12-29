import { Eval } from 'tjs-lang';
const __tjs_rt = (() => {
const __own=Object.hasOwn||Function.prototype.call.bind(Object.prototype.hasOwnProperty);
const __ubxv=Symbol.for('xin-value'),__ubxp=Symbol.for('xin-path');function __ub(v){try{if(v!==null&&(typeof v==='object'||typeof v==='function')){const w=v[__ubxv];if(w!==undefined||typeof v[__ubxp]==='string')return w}if(v instanceof String)return String.prototype.valueOf.call(v);if(v instanceof Number)return Number.prototype.valueOf.call(v);if(v instanceof Boolean)return Boolean.prototype.valueOf.call(v)}catch{return v}return v};
const __ac=Object.create(null);function __proj(v){if(v===null||v===undefined||typeof v!=='object')return v;let k;try{k=v.constructor&&v.constructor.name}catch{return v}let f=k&&__own(__ac,k)?__ac[k]:null;if(typeof f!=='function'){try{f=v.asCompared}catch{return v}}if(typeof f!=='function')return v;let p;try{p=f.call(v)}catch{return v}const t=typeof p;return p===null||p===undefined||t==='number'||t==='string'||t==='boolean'?p:v};
function TypeOf(v){return v===null?'null':typeof v};
function toBool(v){return Boolean(__ub(__proj(v)))};
return {__ubxv,__ubxp,__ub,__proj,__ac,__own,TypeOf,toBool};
})();
const TypeOf = __tjs_rt.TypeOf;const toBool = __tjs_rt.toBool;
const __tjs = (globalThis.__tjs?.abi >= 2 ? globalThis.__tjs.createRuntime?.() : undefined) ?? {TypeOf:__tjs_rt.TypeOf,toBool:__tjs_rt.toBool};
const __tjsToBool = __tjs.toBool; __tjs.toBool = function(v){ return __tjsToBool(__tjs_rt.__proj(v)) };
let __tjs_lv;function __tjs_lt(v){const r=__tjs.toBool(v);__tjs_lv=v;return r}
/*#
# TJS Platform Cloud Functions

Cloud Functions for the TJS Platform.
Modular architecture with separate concerns:
- crypto.tjs - Encryption/decryption
- llm.tjs - LLM capability (multi-provider)
- schema.tjs - JSON schema validation
- rbac.tjs - Security rules & access shortcuts
- indexes.tjs - Automatic index management
- store.tjs - Store capability with RBAC
- routing.tjs - URL pattern matching & function cache

## Future Work
- Benchmark `safety none` vs `safety inputs` - likely negligible overhead for small payloads
*/



import { onRequest } from 'firebase-functions/v2/https'
import { onCall, HttpsError } from 'firebase-functions/v2/https'
import { TJS_LANG_VERSION } from './version.js'
import { initializeApp } from 'firebase-admin/app'
import { getFirestore, FieldValue } from 'firebase-admin/firestore'


import { decrypt } from './crypto.js'
import { createLlmCapability } from './llm.js'

import { matchUrlPattern, getStoredFunctions } from './routing.js'

/*#
## Re-exported entry points

Firebase deploys the EXPORTS of the bundled entry, so a callable that is not re-exported here
is not deployed at all — it builds cleanly and simply never exists. `demoPredict` lives in
`demo-llm.tjs`; this is what puts it on the wire.
*/
export { demoPredict } from './demo-llm.js'


initializeApp()

const db = getFirestore()

/*#
## Get User API Keys

Loads and decrypts the user's API keys from Firestore.
*/
async function getUserApiKeys(uid) {
  const userDoc = await db.collection('users').doc(uid).get()

  if (!__tjs.toBool(userDoc.exists)) {
    return {}
  }

  const userData = userDoc.data()
  const { encryptionKey, apiKeys } = userData

  if (!__tjs.toBool(encryptionKey) || !__tjs.toBool(apiKeys)) {
    return {}
  }

  const decrypted = {}

  for (const [provider, encryptedKey] of Object.entries(apiKeys)) {
    if (__tjs.toBool(encryptedKey)) {
      try {
        decrypted[provider] = await decrypt(encryptedKey, encryptionKey)
      } catch (e) {
        console.error(`Failed to decrypt ${provider} key:`, e.message)
      }
    }
  }

  return decrypted
}
getUserApiKeys.__tjs = {
  "params": {
    "uid": {
      "type": {
        "kind": "any"
      },
      "required": false
    }
  },
  "unsafe": true,
  "source": "index.tjs:51"
}

/*#
## Health Check

Simple endpoint to verify functions are deployed and running.
*/
export const health = onRequest((req, res) => {





  res.json({
    status: 'ok',
    timestamp: Date.now(),
    version: '0.4.0',
    tjsLang: TJS_LANG_VERSION
  })
})

/*#
## Agent Run Endpoint

Universal AJS endpoint - accepts code, args, and fuel limit.
Executes the code in a sandboxed VM with user's API keys as capabilities.
*/


function hashPayload(payload) {


  let str
  try {
    str = JSON.stringify(payload)
  } catch {
    return 'unhashable'
  }
  if (__tjs_rt.TypeOf(typeof str === 'undefined' ? undefined : str) !== 'string') return 'unhashable'
  let hash = 0
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i)
    hash = ((hash << 5) - hash) + char
    hash = hash & hash
  }
  return hash.toString(16)
}
hashPayload.__tjs = {
  "params": {
    "payload": {
      "type": {
        "kind": "any"
      },
      "required": false
    }
  },
  "description": "## Agent Run Endpoint\n\nUniversal AJS endpoint - accepts code, args, and fuel limit.\nExecutes the code in a sandboxed VM with user's API keys as capabilities.",
  "unsafe": true,
  "source": "index.tjs:107"
}







const AGENT_ENDPOINT = { maxInstances: 10, concurrency: 1 }

export const agentRun = onCall(AGENT_ENDPOINT, async (request) => {
  if (!__tjs.toBool(request.auth)) {
    throw new HttpsError('unauthenticated', 'Must be authenticated to run agents')
  }

  const uid = request.auth.uid
  const { code, args = {}, fuel = 1000 } = request.data

  if (!__tjs.toBool(code) || __tjs_rt.TypeOf(typeof code === 'undefined' ? undefined : code) !== 'string') {
    throw new HttpsError('invalid-argument', 'code must be a non-empty string')
  }




  if (__tjs_rt.TypeOf(typeof fuel === 'undefined' ? undefined : fuel) !== 'number' || !__tjs.toBool(Number.isFinite(fuel)) || fuel <= 0 || fuel > 10000) {
    throw new HttpsError('invalid-argument', 'fuel must be a number from 1 to 10000')
  }

  const startTime = Date.now()
  let result = null
  let error = null

  try {
    const apiKeys = await getUserApiKeys(uid)
    const llm = createLlmCapability(apiKeys)






    result = await Eval({







      maxSourceBytes: 8 * 1024,
      code,
      context: args,
      fuel,
      timeoutMs: 30000,
      capabilities: { llm }
    })
  } catch (err) {
    console.error('Agent execution error:', err)
    error = { message: __tjs_lt(err.message)?__tjs_lv:('Execution failed') }
  }


  const fuelUsed = __tjs_lt(result?.fuelUsed)?__tjs_lv:(0)
  const duration = Date.now() - startTime
  const usageLog = {
    timestamp: Date.now(),
    duration,
    payloadHash: hashPayload({ code, args }),
    fuelRequested: fuel,
    fuelUsed,
    hasError: !!(__tjs.toBool(error) || __tjs.toBool(result?.error)),
    resultHash: __tjs.toBool(result?.result) ? hashPayload(result.result) : null
  }

  const usageRef = db.collection('users').doc(uid).collection('usage')
  usageRef.add(usageLog).catch(err => console.error('Failed to log usage:', err))
  usageRef.doc('total').set({
    totalCalls: FieldValue.increment(1),
    totalFuelUsed: FieldValue.increment(fuelUsed),
    totalDuration: FieldValue.increment(duration),
    totalErrors: FieldValue.increment(__tjs.toBool(error) || __tjs.toBool(result?.error) ? 1 : 0),
    lastUpdated: Date.now()
  }, { merge: true }).catch(err => console.error('Failed to update totals:', err))

  if (__tjs.toBool(error)) {
    return { result: null, fuelUsed: 0, error }
  }

  return {
    result: result.result,
    fuelUsed: __tjs_lt(result.fuelUsed)?__tjs_lv:(0),
    error: __tjs_lt(result.error)?__tjs_lv:(null)
  }
})

/*#
## REST Agent Endpoint

Same as agentRun but as a simple POST endpoint.
Auth via Bearer token (Firebase ID token).
*/
export const run = onRequest(AGENT_ENDPOINT, async (req, res) => {

  res.set('Access-Control-Allow-Origin', '*')
  if (req.method === 'OPTIONS') {
    res.set('Access-Control-Allow-Methods', 'POST')
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type')
    res.set('Access-Control-Max-Age', '3600')
    return res.status(204).send('')
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' })
  }


  const authHeader = req.headers.authorization
  if (!__tjs.toBool(authHeader?.startsWith('Bearer '))) {
    return res.status(401).json({ error: 'Missing or invalid Authorization header' })
  }

  const idToken = authHeader.slice(7)
  let uid
  try {
    const { getAuth } = await import('firebase-admin/auth')
    const decoded = await getAuth().verifyIdToken(idToken)
    uid = decoded.uid
  } catch (err) {
    return res.status(401).json({ error: 'Invalid token' })
  }

  const { code, args = {}, fuel = 1000 } = req.body

  if (!__tjs.toBool(code) || __tjs_rt.TypeOf(typeof code === 'undefined' ? undefined : code) !== 'string') {
    return res.status(400).json({ error: 'code must be a non-empty string' })
  }


  if (__tjs_rt.TypeOf(typeof fuel === 'undefined' ? undefined : fuel) !== 'number' || !__tjs.toBool(Number.isFinite(fuel)) || fuel <= 0 || fuel > 10000) {
    return res.status(400).json({ error: 'fuel must be a number from 1 to 10000' })
  }

  const startTime = Date.now()
  let result = null
  let error = null

  try {
    const apiKeys = await getUserApiKeys(uid)
    const llm = createLlmCapability(apiKeys)






    result = await Eval({







      maxSourceBytes: 8 * 1024,
      code,
      context: args,
      fuel,
      timeoutMs: 30000,
      capabilities: { llm }
    })
  } catch (err) {
    console.error('Agent execution error:', err)
    error = { message: __tjs_lt(err.message)?__tjs_lv:('Execution failed') }
  }


  const fuelUsed = __tjs_lt(result?.fuelUsed)?__tjs_lv:(0)
  const duration = Date.now() - startTime
  const usageLog = {
    timestamp: Date.now(),
    duration,
    payloadHash: hashPayload({ code, args }),
    fuelRequested: fuel,
    fuelUsed,
    hasError: !!(__tjs.toBool(error) || __tjs.toBool(result?.error)),
    resultHash: __tjs.toBool(result?.result) ? hashPayload(result.result) : null
  }

  const usageRef = db.collection('users').doc(uid).collection('usage')
  usageRef.add(usageLog).catch(err => console.error('Failed to log usage:', err))
  usageRef.doc('total').set({
    totalCalls: FieldValue.increment(1),
    totalFuelUsed: FieldValue.increment(fuelUsed),
    totalDuration: FieldValue.increment(duration),
    totalErrors: FieldValue.increment(__tjs.toBool(error) || __tjs.toBool(result?.error) ? 1 : 0),
    lastUpdated: Date.now()
  }, { merge: true }).catch(err => console.error('Failed to update totals:', err))

  if (__tjs.toBool(error)) {
    return res.status(200).json({ result: null, fuelUsed: 0, error })
  }

  res.json({
    result: result.result,
    fuelUsed: __tjs_lt(result.fuelUsed)?__tjs_lv:(0),
    error: __tjs_lt(result.error)?__tjs_lv:(null)
  })
})

/*#
## Page Endpoint

Serves stored functions based on URL routing.
Matches incoming path against stored function URL patterns.
Executes matched function's AJS code and returns with appropriate content-type.
*/
export const page = onRequest(AGENT_ENDPOINT, async (req, res) => {

  res.set('Access-Control-Allow-Origin', '*')
  if (req.method === 'OPTIONS') {
    res.set('Access-Control-Allow-Methods', 'GET, POST')
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type')
    res.set('Access-Control-Max-Age', '3600')
    return res.status(204).send('')
  }

  const path = __tjs_lt(req.path)?__tjs_lv:('/')

  try {
    const storedFunctions = await getStoredFunctions()


    let matchedFunction = null
    let params = null

    for (const fn of storedFunctions) {
      if (!__tjs.toBool(fn.urlPattern) || !__tjs.toBool(fn.code)) continue

      const match = matchUrlPattern(fn.urlPattern, path)
      if (match !== null) {
        matchedFunction = fn
        params = match
        break
      }
    }

    if (!__tjs.toBool(matchedFunction)) {
      return res.status(404).json({ error: 'Not found', path })
    }


    let uid = null
    if (!__tjs.toBool(matchedFunction.public)) {
      const authHeader = req.headers.authorization
      if (!__tjs.toBool(authHeader?.startsWith('Bearer '))) {
        return res.status(401).json({ error: 'Authentication required' })
      }

      const idToken = authHeader.slice(7)
      try {
        const { getAuth } = await import('firebase-admin/auth')
        const decoded = await getAuth().verifyIdToken(idToken)
        uid = decoded.uid
      } catch (err) {
        return res.status(401).json({ error: 'Invalid token' })
      }
    }


    const args = {
      ...params,
      ...req.query,
      ...(__tjs_lt(req.body)?__tjs_lv:({})),
      _path: path,
      _method: req.method,
      _uid: uid
    }


    let result = null
    let error = null

    try {
      let llm = null
      if (__tjs.toBool(uid)) {
        const apiKeys = await getUserApiKeys(uid)
        llm = createLlmCapability(apiKeys)
      }

      result = await Eval({
        code: matchedFunction.code,
        context: args,
        fuel: __tjs_lt(matchedFunction.fuel)?__tjs_lv:(1000),
        timeoutMs: __tjs_lt(matchedFunction.timeoutMs)?__tjs_lv:(10000),
        capabilities: __tjs.toBool(llm) ? { llm } : {}
      })
    } catch (err) {
      console.error('Stored function execution error:', err)
      error = { message: __tjs_lt(err.message)?__tjs_lv:('Execution failed') }
    }

    if (__tjs.toBool(error) || __tjs.toBool(result?.error)) {
      const errorMessage = __tjs_lt(__tjs_lt(error?.message)?__tjs_lv:(result?.error?.message))?__tjs_lv:('Unknown error')
      return res.status(500).json({ error: errorMessage })
    }


    const contentType = __tjs_lt(matchedFunction.contentType)?__tjs_lv:('application/json')
    res.set('Content-Type', contentType)

    if (__tjs.toBool(contentType.includes('text/')) || __tjs.toBool(contentType.includes('html'))) {
      return res.send(result.result)
    } else {
      return res.json(result.result)
    }

  } catch (err) {
    console.error('Page endpoint error:', err)
    return res.status(500).json({ error: 'Internal server error' })
  }
})
