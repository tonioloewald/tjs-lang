/**
 * The files of the battery ATOMS, for the guards that parse the VM's source.
 *
 * Until 0.15 the battery atoms were `src/vm/atoms/batteries.ts`, so every guard that reads
 * `src/vm/**` read them. They are host atoms now, in `src/batteries`, written on the VM's
 * public surface. That changes who they import from; it does not change what they are handed:
 * a guest's values, inside a run. So they stay on the lists. A guard that scans `src/vm` adds
 * these files, named relative to `src/vm`.
 *
 * Not the whole of `src/batteries`: the rest is the CAPABILITIES (the store, the model
 * client, the audit), which is host code on the other side of the membrane and receives
 * copies. `src/batteries/atoms.test.ts` holds this list to what the atoms import.
 *
 * A probe, not shipped (package.json `files` excludes every .probe.ts).
 */
export const BATTERY_ATOM_FILES = [
  '../batteries/atoms.ts',
  '../batteries/guest-admission.ts',
]
