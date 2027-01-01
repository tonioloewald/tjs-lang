/**
 * `node --import tjs-lang/load app.tjs`, or `preload = ["tjs-lang/load"]` in Bun's `bunfig.toml`: from then on a `.tjs`
 * file is imported as it is. For a bundle, `Bun.build({ plugins: [tjs] })`, where `tjs` is what this file exports.
 */
import { loadTJS, plugin } from './loader'

await loadTJS()

export default plugin()
