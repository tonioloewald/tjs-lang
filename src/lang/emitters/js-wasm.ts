/**
 * TJS WASM Bootstrap Generation
 *
 * Compiles the file's WASM blocks into a single WebAssembly.Module with
 * one exported function per block, then emits JavaScript that compiles
 * and instantiates the module once at startup. This is the foundation
 * for cross-file wasm composition (see wasm-library-plan.md, Phase 3) —
 * once everything's in one module, intra-module calls cost nothing.
 */

import { compileBlocksToModule, TYPED_ARRAYS } from '../wasm'
import type { WasmBlock } from '../parser'

export function generateWasmBootstrap(blocks: WasmBlock[]): {
  code: string
  results: {
    id: string
    success: boolean
    error?: string
    byteLength?: number
  }[]
  /** Compile-time lints (e.g. i32/i32 integer-division) across all blocks. */
  warnings: string[]
} {
  const compiled = compileBlocksToModule(blocks)

  // Map per-block status to the public result shape (preserves input order)
  const exportById = new Map(compiled.exports.map((e) => [e.id, e]))
  const results = compiled.results.map((r) => {
    if (!r.success) {
      return { id: r.id, success: false, error: r.error }
    }
    const exp = exportById.get(r.id)!
    return {
      id: r.id,
      success: true,
      byteLength: compiled.bytes.length,
      // Per-export byte length isn't meaningful in the consolidated module;
      // we report the total module size for every successful block.
      _exportName: exp.exportName,
    }
  })

  if (compiled.exports.length === 0) {
    return { code: '', results, warnings: compiled.warnings }
  }

  // WAT comment block — one section per included function
  const watComments = compiled.exports
    .map((e) => {
      const watLines = e.wat.split('\n').map((line) => ` * ${line}`)
      return `/**\n * WASM: ${e.id} (export: ${e.exportName})\n${watLines.join(
        '\n'
      )}\n */`
    })
    .join('\n')

  // Per-export metadata embedded in the bootstrap.
  //   id   = original block id (becomes globalThis[id])
  //   n    = export name in the composed module (instance.exports[n])
  //   c    = capture annotations for type-aware wrapping
  //   m    = whether this export uses memory (must be true if any other
  //          export uses it, since memory is shared at module level)
  //
  // Blocks that FAILED to compile are excluded. They remain in the module as
  // stubs (function indices must stay stable for other blocks' `call <i>`), but
  // binding one to `globalThis[id]` would be actively wrong: the emitted call
  // site guards the wasm path on `globalThis.__tjs_wasm_…` being a function, so
  // a bound stub makes a block that never compiled look available — and the call
  // site then invokes it with the block's captured variables, which in a failed
  // block can include names that don't exist in that scope. That was masked for
  // as long as instantiation was async (nothing was bound during the window when
  // most tests call the function); making instantiation synchronous exposed it.
  const exportData = compiled.exports
    .filter((e) => !e.failed)
    .map(
      (e) =>
        // `f` names the function in a refusal: its declared name, not the id, which carries
        // the module's tag (#4109).
        `{id:${JSON.stringify(e.id)},n:${JSON.stringify(
          e.exportName
        )},f:${JSON.stringify(
          e.name ?? e.id.replace(/^__tjs_wasm_/, '')
        )},c:${JSON.stringify(e.captures)},m:${e.needsMemory}}`
    )
    .join(',')

  const moduleBase64 = btoa(String.fromCharCode(...compiled.bytes))
  // A typed-array parameter is passed through wasm memory even when the body never reads it,
  // so the binding needs the memory either way: keyed on the module alone, a function that
  // took an array and ignored it threw `__wasmMem is not defined` (#4117). The module need not
  // import the memory for this; an unused import entry is ignored.
  // EVERY kind the compiler takes: the wrapper knew four of the nine, and passed the others as the
  // pointer, so an `Int16Array` read as zeros and was never written back (#6110).
  const kinds = Object.keys(TYPED_ARRAYS)
  const TYPED_ARRAY_PARAM = new RegExp(`^\\w+\\s*:\\s*(?:${kinds.join('|')})$`)
  const anyNeedsMemory =
    compiled.needsMemory ||
    compiled.exports.some(
      (e) => !e.failed && e.captures.some((c) => TYPED_ARRAY_PARAM.test(c))
    )

  const imports = anyNeedsMemory ? '{env:{memory:__wasmMem}}' : '{}'

  // The declared names of the module's `wasm function`s, for its status record.
  const functionNames = compiled.exports
    .filter((e) => !e.failed && e.name)
    .map((e) => e.name)

  // Instantiate SYNCHRONOUSLY where the platform allows it.
  //
  // This bootstrap used to be a fire-and-forget `async` IIFE, so `globalThis[id]`
  // was only bound after the first `await`. An inline `wasm{} fallback{}` block
  // degrades gracefully in that window (it runs the JS fallback), but a
  // `wasm function` declaration HAS no fallback — it calls `globalThis.__tjs_wasm_x`
  // directly. So `import { dot } from 'tjs-lang/linalg'; dot(a,b,n)` threw
  // "__tjs_wasm_dot is not a function": the call raced instantiation and there was
  // nothing to fall back to. A shipped entry point you cannot simply import and
  // call is broken, and `await __tjs_wasm_ready()` is not an acceptable tax on
  // every caller of a library function.
  //
  // `new WebAssembly.Module()` is synchronous everywhere EXCEPT a browser main
  // thread with a module over 4KB, which throws by spec. So: try sync, and keep
  // the async path as the fallback for exactly that case. `__tjs_wasm_ready()`
  // still resolves in both, so it remains the correct thing to await in a browser.
  //
  // Each module also pushes a STATUS record (`__st`) onto `__tjs_wasm_modules`, which
  // `wasmStatus()` in `tjs-lang/runtime` reads (#11): `pending` until it binds (`ready`) or
  // fails (`failed`, with the reason). It is a slot of its own rather than something derived
  // from the flight recorder, because the recorder cannot carry state: it records only when a
  // runtime is installed (`globalThis.__tjs`), it is a ring that wraps at 64 entries, and
  // `clearErrors()`, the documented test idiom, empties it, so a failed module would read as
  // healthy. The recorder still gets the event, and its data names the module's blocks.
  // Emitted code stays standalone: the runtime reads these globals, nothing here imports it.
  const code = `${watComments}
;(globalThis.__tjs_wasm_pending??=[]);
globalThis.__tjs_wasm_ready??=(()=>Promise.all(globalThis.__tjs_wasm_pending));
;(()=>{
const __rec=e=>{try{const g=globalThis.__tjs;if(g&&g.record){g.record(e);return}const q=globalThis.__tjs_unread??=[];if(q.push(e)>64)q.shift()}catch{}};
const __wasmExports=[${exportData}];
const __st={ids:__wasmExports.map(e=>e.id),functions:${JSON.stringify(
    functionNames
  )},state:'pending'};
(globalThis.__tjs_wasm_modules??=[]).push(__st);
const __down=(k,e)=>{const m=(e&&e.message)||e;__st.state='failed';__st.reason=k+': '+m;__rec({source:'wasm',severity:'warning',message:k+' — every wasm{} block in this file is running its JS fallback: '+m,data:{error:String(e),ids:__st.ids}})};
const __wasmModuleB64=${JSON.stringify(moduleBase64)};
const __b64ToBytes=s=>{const b=atob(s),a=new Uint8Array(b.length);for(let i=0;i<b.length;i++)a[i]=b.charCodeAt(i);return a};
const __parseType=c=>{const m=c.match(/^(\\w+)\\s*:\\s*(\\w+)$/);if(!m)return{n:c,t:'f64',a:false};const[,n,ts]=m;if(${JSON.stringify(
    kinds
  )}.includes(ts))return{n,t:'i32',a:true,at:ts};return{n,t:'f64',a:false}};
${
  anyNeedsMemory
    ? `let __wasmMem=null,__woff=0;
try{__wasmMem=new WebAssembly.Memory({initial:1024})}catch(__memErr){__down('WebAssembly memory is unavailable',__memErr)}
globalThis.wasmBuffer=function(Ctor,len){if(!__wasmMem)return new Ctor(len);const bytes=len*Ctor.BYTES_PER_ELEMENT;const align=Math.max(Ctor.BYTES_PER_ELEMENT,16);__woff=(__woff+align-1)&~(align-1);const arr=new Ctor(__wasmMem.buffer,__woff,len);__woff+=bytes;return arr};`
    : ''
}
const __bind=__wasmInst=>{
for(const{id,n,f,c,m}of __wasmExports){
  const compute=__wasmInst.exports[n];
  const params=c.map(__parseType);
  const hasArrays=params.some(p=>p.a);
  if(!hasArrays){globalThis[id]=compute;continue}
  let __copied=false;
  globalThis[id]=function(...args){
    // An argument for a typed-array parameter is a wasm POINTER. A typed array of the declared
    // kind in wasm memory passes as its offset; any other array-like (a typed array elsewhere, of
    // another kind, or a plain array) is copied in as the declared kind and its results copied
    // back element by element, which is what the JS fallback does to it. Anything else is
    // refused: it used to be passed through as the pointer, address 0, and the wasm code
    // overwrote whatever lived there (#4108).
    const mv=new Uint8Array(__wasmMem.buffer);let off=__woff;const ptrs=[];const back=[];
    for(let i=0;i<params.length;i++){const p=params[i],a=args[i];
      if(!p.a){ptrs.push(a);continue}
      const Want=globalThis[p.at];
      if(a instanceof Want&&a.buffer===__wasmMem.buffer){ptrs.push(a.byteOffset);continue}
      if(!(a instanceof Want)&&!Array.isArray(a)&&!ArrayBuffer.isView(a))throw new TypeError("'"+f+"' expects a "+p.at+" (or an array of numbers) for '"+p.n+"', got "+(a===null?'null':Array.isArray(a)?'an array':typeof a));
      const t=a instanceof Want?a:new Want(a);
      if(!__copied){__copied=true;__rec({source:'wasm',severity:'notice',message:"'"+id+"' was passed "+(a instanceof Want?'a typed array outside wasm memory':'an array that is not a '+p.at)+" — copying in and out on every call. This can be SLOWER than plain JS. Allocate it with wasmBuffer() to pass it zero-copy.",data:{fn:id,param:p.n,bytes:t.byteLength}})}const ab=new Uint8Array(t.buffer,t.byteOffset,t.byteLength);off=(off+15)&~15;mv.set(ab,off);ptrs.push(off);back.push([a,t,ab,off]);off+=ab.length}
    const r=compute(...ptrs);
    for(const[a,t,ab,o]of back){ab.set(mv.slice(o,o+ab.length));if(a!==t)for(let k=0;k<t.length;k++)a[k]=t[k]}
    return r};
}
__st.state='ready'};
const __fail=e=>__down('wasm module failed to instantiate',e);
${
  anyNeedsMemory
    ? // No memory (no WebAssembly at all, e.g. iOS Lockdown Mode): every block runs its
      // fallback, which is what it is for. Creating the memory unguarded took the module down.
      `if(!__wasmMem){globalThis.__tjs_wasm_pending.push(Promise.resolve())}else `
    : ''
}try{
  __bind(new WebAssembly.Instance(new WebAssembly.Module(__b64ToBytes(__wasmModuleB64)),${imports}));
  globalThis.__tjs_wasm_pending.push(Promise.resolve());
}catch(__syncErr){
  // The async retry needs its OWN guard — it can throw SYNCHRONOUSLY.
  //
  // \`WebAssembly.instantiate\` normally returns a promise and rejects, so a \`.catch\` was
  // assumed sufficient. Under memory pressure SpiderMonkey instead throws
  // \`no WebAssembly compiler available\` synchronously, and that throw was inside the catch
  // block with nothing around it — so it escaped and took down the whole module, in a file
  // whose \`wasm{} fallback{}\` exists precisely so the program does not need WebAssembly.
  //
  // \`fallback\` covered "this module failed to validate" but not "this engine has no wasm
  // compiler right now", which is the broader of the two and the one an author cannot code
  // around: intermittent, engine-resource-dependent, ~1 run in 6 on a loaded Firefox.
  // Reported from tosijs-ui's Playwright lane (#36).
  try{
    globalThis.__tjs_wasm_pending.push(WebAssembly.instantiate(__b64ToBytes(__wasmModuleB64),${imports}).then(r=>__bind(r.instance)).catch(__fail));
  }catch(__asyncErr){
    __fail(__asyncErr);
    globalThis.__tjs_wasm_pending.push(Promise.resolve());
  }
}
})();
`.trim()

  // Strip the temporary _exportName field before returning to caller.
  const publicResults = results.map(({ _exportName: _, ...rest }) => rest)

  return { code, results: publicResults, warnings: compiled.warnings }
}
