import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF_BIN = fs.realpathSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'sticky-fable.js'),
);

// Find the real `claude` executable on PATH, skipping ourselves so an alias
// or PATH shadowing named `claude` can never recurse into the wrapper.
export function resolveClaude(env = process.env) {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', ''] : [''];
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `claude${ext}`);
      let real;
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        real = fs.realpathSync(candidate);
      } catch {
        continue;
      }
      if (real === SELF_BIN) continue;
      // An npm-installed `claude` shim is a script whose realpath is the shim
      // itself; only same-file identity with our bin counts as recursion.
      return candidate;
    }
  }
  throw new Error(
    'could not find the `claude` CLI on PATH. Install it first: https://claude.com/claude-code',
  );
}
