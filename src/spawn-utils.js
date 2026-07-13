import { spawn } from 'node:child_process';

// Marker so a nested invocation (PATH games, aliases) degrades to a plain
// exec of claude instead of stacking wrappers.
export const ACTIVE_ENV = 'STICKY_FABLE_ACTIVE';

/**
 * Spawn `claude` with inherited stdio and faithfully mirror its exit.
 * Always an argument array, never a shell (PLAN_FINAL hard constraint).
 *
 * Exit semantics: numeric exit codes are copied; signal deaths are re-raised
 * on ourselves after handlers are removed, so the parent shell observes the
 * same signal-derived status it would have seen from claude directly.
 */
export function spawnMirrored(claudePath, argv, env, { onExit } = {}) {
  const child = spawn(claudePath, argv, { stdio: 'inherit', env });

  // With inherited stdio the terminal delivers SIGINT/SIGTSTP to the whole
  // foreground process group, so claude receives them directly. The wrapper
  // must simply outlive them and wait for the child.
  const onSigint = () => {};
  const onForward = (sig) => () => {
    try { child.kill(sig); } catch { /* already gone */ }
  };
  const sigterm = onForward('SIGTERM');
  const sighup = onForward('SIGHUP');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', sigterm);
  process.on('SIGHUP', sighup);

  return new Promise((resolve, reject) => {
    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
    child.on('exit', async (code, signal) => {
      cleanup();
      try {
        await onExit?.();
      } catch { /* cleanup must never mask the child's exit */ }
      if (signal) {
        process.kill(process.pid, signal);
        // If the signal is caught/ignored at our level, approximate.
        setTimeout(() => { process.exit(128 + (signalNumber(signal) || 0)); }, 100);
      } else {
        process.exitCode = code ?? 1;
      }
      resolve({ code, signal });
    });

    function cleanup() {
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', sigterm);
      process.removeListener('SIGHUP', sighup);
    }
  });
}

function signalNumber(name) {
  const table = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15, SIGTSTP: 20 };
  return table[name];
}
