const __tjs_rt = (() => {
const __own=Object.hasOwn||Function.prototype.call.bind(Object.prototype.hasOwnProperty);
const __ubxv=Symbol.for('xin-value'),__ubxp=Symbol.for('xin-path');function __ub(v){try{if(v!==null&&(typeof v==='object'||typeof v==='function')){const w=v[__ubxv];if(w!==undefined||typeof v[__ubxp]==='string')return w}if(v instanceof String)return String.prototype.valueOf.call(v);if(v instanceof Number)return Number.prototype.valueOf.call(v);if(v instanceof Boolean)return Boolean.prototype.valueOf.call(v)}catch{return v}return v};
const __ac=Object.create(null);function __proj(v){if(v===null||v===undefined||typeof v!=='object')return v;let k;try{k=v.constructor&&v.constructor.name}catch{return v}let f=k&&__own(__ac,k)?__ac[k]:null;if(typeof f!=='function'){try{f=v.asCompared}catch{return v}}if(typeof f!=='function')return v;let p;try{p=f.call(v)}catch{return v}const t=typeof p;return p===null||p===undefined||t==='number'||t==='string'||t==='boolean'?p:v};
function toBool(v){return Boolean(__ub(__proj(v)))};
return {__ubxv,__ubxp,__ub,__proj,__ac,__own,toBool};
})();
const toBool = __tjs_rt.toBool;
const __tjs = (globalThis.__tjs?.abi >= 2 ? globalThis.__tjs.createRuntime?.() : undefined) ?? {toBool:__tjs_rt.toBool};
const __tjsToBool = __tjs.toBool; __tjs.toBool = function(v){ return __tjsToBool(__tjs_rt.__proj(v)) };
let __tjs_lv;function __tjs_lt(v){const r=__tjs.toBool(v);__tjs_lv=v;return r}
/*#
# URL Routing

URL pattern matching and stored functions cache for the page endpoint.
*/



import { getFirestore } from 'firebase-admin/firestore'


let _db = null
function db() {
  if (!__tjs.toBool(_db)) _db = getFirestore()
  return _db
}
db.__tjs = {
  "params": {},
  "unsafe": true,
  "source": "routing.tjs:13"
}

/*#
## Trailing slashes

Counted from the end, one pass. (A pattern anchored only at the end is tried again from every
slash in a run that does not finish the text, so its time grows with the square of the run.)
*/
function withoutTrailingSlashes(text) {
  let end = text.length
  while (end > 0 && text.charCodeAt(end - 1) === 47) end--
  return __tjs_lt(text.slice(0, end))?__tjs_lv:('/')
}
withoutTrailingSlashes.__tjs = {
  "params": {
    "text": {
      "type": {
        "kind": "any"
      },
      "required": false
    }
  },
  "unsafe": true,
  "source": "routing.tjs:24"
}

/*#
## URL Pattern Matching

Matches URL paths against patterns like `/user/:id` or `/api/v1/:resource/:action`.
Returns extracted parameters if match succeeds, null otherwise.
*/
export function matchUrlPattern(pattern, path) {

  const normalizedPattern = withoutTrailingSlashes(pattern)
  const normalizedPath = withoutTrailingSlashes(path)

  const patternParts = normalizedPattern.split('/')
  const pathParts = normalizedPath.split('/')

  if (patternParts.length !== pathParts.length) {
    return null
  }

  const params = {}

  for (let i = 0; i < patternParts.length; i++) {
    const patternPart = patternParts[i]
    const pathPart = pathParts[i]

    if (__tjs.toBool(patternPart.startsWith(':'))) {

      const paramName = patternPart.slice(1)
      params[paramName] = decodeURIComponent(pathPart)
    } else if (patternPart !== pathPart) {

      return null
    }
  }

  return params
}
matchUrlPattern.__tjs = {
  "params": {
    "pattern": {
      "type": {
        "kind": "any"
      },
      "required": false
    },
    "path": {
      "type": {
        "kind": "any"
      },
      "required": false
    }
  },
  "unsafe": true,
  "source": "routing.tjs:36"
}

/*#
## Stored Functions Cache

Simple in-memory cache to avoid repeated Firestore reads.
Cache entries expire after 60 seconds.
*/
const storedFunctionsCache = {
  data: null,
  timestamp: 0,
  ttl: 60000
}

export async function getStoredFunctions() {
  const now = Date.now()

  if (__tjs.toBool(storedFunctionsCache.data) && (now - storedFunctionsCache.timestamp) < storedFunctionsCache.ttl) {
    return storedFunctionsCache.data
  }

  const snapshot = await db().collection('storedFunctions').get()
  const functions = []

  snapshot.forEach(doc => {
    functions.push({ id: doc.id, ...doc.data() })
  })

  storedFunctionsCache.data = functions
  storedFunctionsCache.timestamp = now

  return functions
}
getStoredFunctions.__tjs = {
  "params": {},
  "unsafe": true,
  "source": "routing.tjs:79"
}
