#!/usr/bin/env node
import { main } from '../src/main.js';

main(process.argv.slice(2)).catch((err) => {
  process.stderr.write(`sticky-fable: fatal: ${err?.message ?? err}\n`);
  process.exitCode = 1;
});
