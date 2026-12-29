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
# LLM Capability

Creates an LLM capability using the user's API keys.
Supports OpenAI, Anthropic, Gemini, and DeepSeek providers.
*/



export function createLlmCapability(apiKeys) {
  return {


    async predict(prompt, options = {}, call = {}) {
      const apiKey = __tjs_lt(__tjs_lt(__tjs_lt(apiKeys.openai)?__tjs_lv:(apiKeys.anthropic))?__tjs_lv:(apiKeys.gemini))?__tjs_lv:(apiKeys.deepseek)

      if (!__tjs.toBool(apiKey)) {
        return { error: 'No LLM API key configured' }
      }

      let endpoint, headers, body

      const maxTokens0 = __tjs.toBool(Number.isInteger(options.maxTokens)) ? options.maxTokens : undefined
      const model0 =
        __tjs_rt.TypeOf(options.model) === 'string' && options.model.length <= 200
          ? options.model
          : undefined

      if (__tjs.toBool(apiKeys.openai)) {
        endpoint = 'https://api.openai.com/v1/chat/completions'
        headers = {
          'Authorization': `Bearer ${apiKeys.openai}`,
          'Content-Type': 'application/json'
        }
        body = {
          model: __tjs_lt(model0)?__tjs_lv:('gpt-4o-mini'),
          messages: [{ role: 'user', content: prompt }],
          max_tokens: __tjs_lt(maxTokens0)?__tjs_lv:(1000)
        }
      } else if (__tjs.toBool(apiKeys.anthropic)) {
        endpoint = 'https://api.anthropic.com/v1/messages'
        headers = {
          'x-api-key': apiKeys.anthropic,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json'
        }
        body = {
          model: __tjs_lt(model0)?__tjs_lv:('claude-3-haiku-20240307'),
          max_tokens: __tjs_lt(maxTokens0)?__tjs_lv:(1000),
          messages: [{ role: 'user', content: prompt }]
        }
      } else if (__tjs.toBool(apiKeys.gemini)) {
        const model = encodeURIComponent(__tjs_lt(model0)?__tjs_lv:('gemini-2.5-flash-lite'))
        endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKeys.gemini}`
        headers = { 'Content-Type': 'application/json' }
        body = {
          contents: [{ parts: [{ text: prompt }] }]
        }
      } else if (__tjs.toBool(apiKeys.deepseek)) {
        endpoint = 'https://api.deepseek.com/v1/chat/completions'
        headers = {
          'Authorization': `Bearer ${apiKeys.deepseek}`,
          'Content-Type': 'application/json'
        }
        body = {
          model: __tjs_lt(model0)?__tjs_lv:('deepseek-chat'),
          messages: [{ role: 'user', content: prompt }],
          max_tokens: __tjs_lt(maxTokens0)?__tjs_lv:(1000)
        }
      }

      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: call?.signal
        })

        const data = await response.json()

        let text
        if (__tjs.toBool(apiKeys.gemini)) {
          text = data.candidates?.[0]?.content?.parts?.[0]?.text
        } else if (__tjs.toBool(apiKeys.anthropic)) {
          text = data.content?.[0]?.text
        } else {
          text = data.choices?.[0]?.message?.content
        }

        if (__tjs_rt.TypeOf(typeof text === 'undefined' ? undefined : text) !== 'string') {
          throw new Error('LLM returned unexpected format: ' + JSON.stringify(data))
        }
        return text
      } catch (error) {
        throw new Error('LLM error: ' + error.message)
      }
    }
  }
}
createLlmCapability.__tjs = {
  "params": {
    "apiKeys": {
      "type": {
        "kind": "any"
      },
      "required": false
    }
  },
  "unsafe": true,
  "source": "llm.tjs:10"
}
