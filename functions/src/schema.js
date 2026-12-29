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
/*#
# Schema Validation

Validates data against a JSON schema.
Returns { valid: boolean, errors?: string[] }
*/



export function validateSchema(schema, data) {
  if (!__tjs.toBool(schema) || !__tjs.toBool(data)) return { valid: true }

  const errors = []


  if (__tjs.toBool(schema.type)) {
    const actualType = __tjs.toBool(Array.isArray(data)) ? 'array' : __tjs_rt.TypeOf(typeof data === 'undefined' ? undefined : data)
    if (schema.type !== actualType) {
      errors.push(`Expected type ${schema.type}, got ${actualType}`)
    }
  }


  if (schema.type === 'object' && __tjs_rt.TypeOf(typeof data === 'undefined' ? undefined : data) === 'object' && data !== null) {

    if (__tjs.toBool(schema.required)) {
      for (const field of schema.required) {
        if (!(field in data)) {
          errors.push(`Missing required field: ${field}`)
        }
      }
    }


    if (__tjs.toBool(schema.properties)) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (key in data) {
          const propResult = validateSchema(propSchema, data[key])
          if (!__tjs.toBool(propResult.valid)) {
            errors.push(...propResult.errors.map(e => `${key}: ${e}`))
          }
        }
      }
    }
  }


  if (schema.type === 'string' && __tjs_rt.TypeOf(typeof data === 'undefined' ? undefined : data) === 'string') {
    if (__tjs.toBool(schema.minLength) && data.length < schema.minLength) {
      errors.push(`String too short (min ${schema.minLength})`)
    }
    if (__tjs.toBool(schema.maxLength) && data.length > schema.maxLength) {
      errors.push(`String too long (max ${schema.maxLength})`)
    }
    if (__tjs.toBool(schema.pattern) && !__tjs.toBool(new RegExp(schema.pattern).test(data))) {
      errors.push(`String does not match pattern`)
    }
  }


  if (schema.type === 'number' && __tjs_rt.TypeOf(typeof data === 'undefined' ? undefined : data) === 'number') {
    if (schema.minimum !== undefined && data < schema.minimum) {
      errors.push(`Number below minimum (${schema.minimum})`)
    }
    if (schema.maximum !== undefined && data > schema.maximum) {
      errors.push(`Number above maximum (${schema.maximum})`)
    }
  }


  if (schema.type === 'array' && __tjs.toBool(Array.isArray(data))) {
    if (__tjs.toBool(schema.minItems) && data.length < schema.minItems) {
      errors.push(`Array too short (min ${schema.minItems} items)`)
    }
    if (__tjs.toBool(schema.maxItems) && data.length > schema.maxItems) {
      errors.push(`Array too long (max ${schema.maxItems} items)`)
    }
    if (__tjs.toBool(schema.items)) {
      data.forEach((item, i) => {
        const itemResult = validateSchema(schema.items, item)
        if (!__tjs.toBool(itemResult.valid)) {
          errors.push(...itemResult.errors.map(e => `[${i}]: ${e}`))
        }
      })
    }
  }


  if (__tjs.toBool(schema.enum) && !__tjs.toBool(schema.enum.includes(data))) {
    errors.push(`Value must be one of: ${schema.enum.join(', ')}`)
  }

  return { valid: errors.length === 0, errors }
}
validateSchema.__tjs = {
  "params": {
    "schema": {
      "type": {
        "kind": "any"
      },
      "required": false
    },
    "data": {
      "type": {
        "kind": "any"
      },
      "required": false
    }
  },
  "unsafe": true,
  "source": "schema.tjs:10"
}
