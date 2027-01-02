# TJS

<img alt="tjs-lang logo" width="160" height="160" src="https://raw.githubusercontent.com/tonioloewald/tjs-lang/main/tjs-lang.svg">

[the language, in one page](https://github.com/tonioloewald/tjs-lang/blob/v0.15.0-rc.2/docs/tjs.md) | [github](https://github.com/tonioloewald/tjs-lang#readme) | [npm](https://www.npmjs.com/package/tjs-lang) | [discord](https://discord.gg/ramJ9rgky5)

TJS is JavaScript with a few of its mistakes fixed, and with types that run. A type is an example:

```tjs
export function timeAgo(date: '2027-01-12', today: '2027-01-15'): '3 days ago' {
  const days = (Date.parse(today) - Date.parse(date)) / 86400000
  return given days {
    0: 'today'
    1: 'yesterday'
    else: days + ' days ago'
  }
}
```

The first line says how to call it and what comes back. The compiler makes that call, and refuses the file if the answer
is another, so it can't be out of date. And whoever calls it with something else is told at once:

```
> timeAgo('2027-01-12', 3)
TypeError: today is 3, and text such as '2027-01-15' is wanted.
  timeAgo(date: '2027-01-12', today: '2027-01-15'): '3 days ago'
  This works: timeAgo('2027-01-12', '2027-01-15')
```

[One page](https://github.com/tonioloewald/tjs-lang/blob/v0.15.0-rc.2/docs/tjs.md) has the whole language. It takes five minutes.

> **This is 0.15, a new start, and a release candidate.** 0.14 is another language with the same name, and a VM and more
> in one package. It is `latest` on npm and gets fixes. See [what became of its parts](#from-014).

## Using it

```sh
npm install tjs-lang@rc
```

```sh
npx tjs check src        # is every file TJS, and does every function give what its first line shows?
npx tjs build src dist   # the same, and then a .js and a .d.ts of each
npx tjs types src        # a .d.tjs.ts beside each, for TypeScript that imports the .tjs files
```

That last one takes `"allowArbitraryExtensions": true` in `tsconfig.json`. A rule such as `whole?` is
`import { 'whole?' as whole }` in TypeScript and in JavaScript.

Or import `.tjs` files as they are:

```sh
node --import tjs-lang/load app.tjs
```

```toml
# Bun's bunfig.toml
preload = ["tjs-lang/load"]
```

```js
// A bundle
import tjs from 'tjs-lang/load'
await Bun.build({ entrypoints: ['app.tjs'], outdir: 'dist', plugins: [tjs] })
```

It needs Node 22.15 or Bun, and hasn't been tried on Windows. What `tjs build` writes is an ordinary module that runs
anywhere. Node wants `"type": "module"` in `package.json` for it, where `npm init` writes `"commonjs"`. If
your other files are CommonJS, put a `package.json` with just that in the folder you build to. What is built imports a few
small functions from `tjs-lang`, so this is a dependency and not only a development one, and in a browser it takes a
bundler or an import map.

npm won't install this beside tosijs-ui, which is made with 0.14.

`tjs check` runs your files, each in a process of its own and with a time limit, since that is what makes an example more
than a comment. In Node it can't write a file or start a program. What it can't try, because it needs a page or the
network, it counts and lists. That isn't a failure: it ends with 0 where nothing is wrong, 1 where something is, and 2
where it couldn't do what you asked.

There is no editor support yet.

## From a program

```js
import { write, declare } from 'tjs-lang/compile'

write(source) // the JavaScript
declare(source) // its .d.ts
```

Both throw a `Refused`, which has a `line`, a `column` and what to write instead. Neither needs Node.

And JavaScript can have TJS's ideas without its syntax:

```js
import { Equals, Check, Fits } from 'tjs-lang'

Equals('5', 5) // false
Fits([3], ['x']) // false
const user = Check({ name: 'Ada', age: 36 }, JSON.parse(text)) // or it throws, and says what is wrong
```

## Beside it

TJS is a language and nothing else. These are packages of their own, and a `.tjs` file imports them as any other:

| For | There is |
| --- | --- |
| running a program that you didn't write | [tosijs-vm](https://www.npmjs.com/package/tosijs-vm) |
| arithmetic in WebAssembly, with SIMD | [tosijs-wasm](https://www.npmjs.com/package/tosijs-wasm) |
| patterns that can be read, in place of regular expressions | [tosijs-pattern](https://www.npmjs.com/package/tosijs-pattern) |
| JSON Schema, from a type you can write | [tosijs-schema](https://www.npmjs.com/package/tosijs-schema) |

## From 0.14

A file of 0.14 isn't a file of 0.15, and nothing converts it. If you use 0.14, stay on it until you want to move:
`^0.14` never installs this. A CDN address without a version, such as `npm/tjs-lang/dist/tjs-browser.js`, will find
nothing once 0.15 is `latest`: write `npm/tjs-lang@0.14/dist/tjs-browser.js`.

| In 0.14 | Now |
| --- | --- |
| `tjs-lang/vm`, `tjs-lang/vm-ast`, `tjs-lang/eval` | tosijs-vm and `tosijs-vm/ast` |
| `tjs-lang/lang`, `tjs-lang/browser` | `tjs-lang/compile`, which needs neither Node nor a page |
| `tjs-lang/bun-plugin`, `tjs-lang/bun-build-plugin` | `tjs-lang/load` |
| `tjs-lang/runtime` | `tjs-lang` itself |
| `tjs emit`, `tjs run`, `tjs test` | `tjs build`, `node --import tjs-lang/load`, and your own test runner |
| `wasm function`, `wasm { }`, `tjs-lang/linalg` | tosijs-wasm |
| `tjs-lang/schema` | tosijs-schema, which by itself doesn't check a `$predicate` |
| TypeScript to TJS (`fromTS`, `tjs convert`) | isn't here: TypeScript imports a `.tjs` file through its `.d.ts` |
| `tjs-lang/css`, `/rbac`, `/batteries`, `/import-resolver`, `/editors` | only in 0.14 |
| an error that is returned | is thrown |
| `test '…' { }`, `Type`, `Generic`, `extend`, `const!`, `x!.y` | aren't in the language |

Why each of these was decided, and what was tried on readers first: [decisions](https://github.com/tonioloewald/tjs-lang/blob/v0.15.0-rc.2/docs/decisions.md).
