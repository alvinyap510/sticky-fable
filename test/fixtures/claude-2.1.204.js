// Synthetic fixtures modeled on real claude behavior captured under a PTY —
// originally at 2.1.204, re-validated live at 2.1.207 (references/gate-findings.md:
// the "Switch model?" dialog geometry and the /model footprint shapes here match
// what real 2.1.207 emits). NO real session content — TUI chrome and
// schema-shaped events only. Every field name/shape was observed empirically;
// values are invented.
//
// The TUI helpers render into a terminal-screen model (CR/LF placed), so the
// screen-based prompt detector reconstructs the same input line / footer /
// dialog it would from real claude output.

const IDLE_FOOTER = '⏸ manual mode on · ? for shortcuts · ← for agents ◉ xhigh · /effort';
const BUSY_FOOTER = '⏸ manual mode on · esc to interrupt · ← for agents ◉ xhigh · /effort';

// A full idle frame: an empty input prompt line, then the idle footer.
export function renderIdle(draft = '') {
  return `\x1b[2J\x1b[H❯ ${draft}\r\n${IDLE_FOOTER}`;
}
// A busy frame: prompt line + the "esc to interrupt" footer.
export function renderBusy() {
  return `\x1b[2J\x1b[H❯ \r\n${BUSY_FOOTER}`;
}
// The input line showing exactly a typed `/model <target>` (phase-1 echo).
export function renderEcho(target) {
  return `\x1b[2J\x1b[H❯ /model ${target}\r\n${IDLE_FOOTER}`;
}
// The "Switch model?" confirmation dialog. Captured from REAL claude 2.1.207
// (see references/gate-findings.md): a title, a "slower/more tokens" note, a
// blank spacer, a cache warning that wraps across two lines, another spacer,
// THEN the two option lines — so "Yes, switch to" sits 6 grid rows below the
// title. The ❯ selection marker sits on "Yes" for a cached switch.
export function renderSwitchDialog(displayName = 'Fable 5', { yes = true } = {}) {
  const y = yes ? '  ❯ 1. Yes, switch to ' : '    1. Yes, switch to ';
  const n = yes ? '    2. No, go back' : '  ❯ 2. No, go back';
  return `\x1b[2J\x1b[H────────────────────────────\r\n` +
    `  Switch model?\r\n` +
    `  Your next response will be slower and use more tokens\r\n` +
    `\r\n` +
    `  This conversation is cached for the current model. Switching to ${displayName} means the full history ` +
    `gets re-read on your\r\n  next message.\r\n` +
    `\r\n` +
    `${y}${displayName}\r\n${n}`;
}

// Legacy string constants (still used by a couple of assertions).
export const IDLE_STATUS = IDLE_FOOTER;
export const BUSY_STATUS = BUSY_FOOTER;
export const modelEcho = (target) => `❯ /model ${target}`;
export const modelStdout = 'Set model to Fable 5 and saved as your default for new sessions';

// --- transcript events (one JSON object per line in a real .jsonl) ---

export const fallbackEvent = (over = {}) => ({
  type: 'system',
  subtype: 'model_refusal_fallback',
  level: 'warning',
  sessionId: '00000000-0000-4000-8000-000000000000',
  uuid: '11111111-1111-4111-8111-111111111111',
  isSidechain: false,
  trigger: 'refusal',
  direction: 'retry',
  originalModel: 'claude-fable-5',
  fallbackModel: 'claude-opus-4-8',
  timestamp: '2026-01-01T00:00:00.000Z',
  apiRefusalExplanation: 'REDACTED-NEVER-LOGGED',
  ...over,
});

const SESSION = '00000000-0000-4000-8000-000000000000';

// The /model command footprint: three consecutive `user` events.
export const modelCommandEvents = (target, { ok = true, sessionId = SESSION } = {}) => [
  {
    type: 'user', isSidechain: false, sessionId,
    message: { role: 'user', content: '<local-command-caveat>Caveat: local command output.</local-command-caveat>' },
    uuid: '22222222-2222-4222-8222-222222222222', timestamp: '2026-01-01T00:00:01.000Z',
  },
  {
    type: 'user', isSidechain: false, sessionId,
    message: {
      role: 'user',
      content: `<command-name>/model</command-name> <command-message>model</command-message> <command-args>${target}</command-args>`,
    },
    uuid: '33333333-3333-4333-8333-333333333333', timestamp: '2026-01-01T00:00:01.100Z',
  },
  {
    type: 'user', isSidechain: false, sessionId,
    message: {
      role: 'user',
      content: ok
        ? '<local-command-stdout>Set model to Fable 5 and saved as your default for new sessions</local-command-stdout>'
        : '<local-command-stderr>Unknown model</local-command-stderr>',
    },
    uuid: '44444444-4444-4444-8444-444444444444', timestamp: '2026-01-01T00:00:01.200Z',
  },
];

export const assistantEvent = (model, { sessionId = SESSION } = {}) => ({
  type: 'assistant', isSidechain: false, sessionId,
  message: { role: 'assistant', model, stop_reason: 'end_turn', content: [] },
  uuid: '55555555-5555-4555-8555-555555555555', timestamp: '2026-01-01T00:00:02.000Z',
});

export const queueOp = (operation, content) => ({
  type: 'queue-operation', operation, sessionId: SESSION,
  ...(content ? { content } : {}), timestamp: '2026-01-01T00:00:03.000Z',
});
