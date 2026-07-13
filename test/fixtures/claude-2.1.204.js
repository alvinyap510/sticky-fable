// Synthetic fixtures modeled on real claude 2.1.204 behavior captured under a
// PTY. NO real session content — TUI chrome and schema-shaped events only.
// Every field name/shape here was observed empirically; values are invented.

// Footer status line: the one TUI-parsed signal. `esc to interrupt` ⇒ a turn
// is running; `? for shortcuts` ⇒ idle. Rendered with 24-bit color + cursor
// moves in reality; the detector matches on the stable text tokens.
export const IDLE_STATUS = '⏸ manual mode on · ? for shortcuts · ← for agents ◉ xhigh · /effort';
export const BUSY_STATUS = '⏸ manual mode on · esc to interrupt · ← for agents ◉ xhigh · /effort';

// The empty input box: the ❯ prompt glyph followed by no content.
export const IDLE_PROMPT_GLYPH = '❯';

// Phase-1 echo of a no-CR `/model <target>` write (ANSI stripped).
export const modelEcho = (target) => `❯ /model ${target}`;

// Post-CR success line (ANSI stripped).
export const modelStdout = 'Set model to Fable 5 and saved as your default for new sessions';

// The confirmation dialog for a REAL model switch on a cached conversation
// (ANSI stripped, condensed). Option 1 "Yes, switch" is default-highlighted.
export const switchDialog = (target) =>
  `Switch model? Your next response will be slower and use more tokens ` +
  `This conversation is cached for the current model. Switching to ${target} ` +
  `means the full history gets re-read on your next message. ` +
  `❯ 1. Yes, switch to ${target}   2. No, go back`;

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

// The /model command footprint: three consecutive `user` events.
export const modelCommandEvents = (target, { ok = true } = {}) => [
  {
    type: 'user',
    isSidechain: false,
    message: { role: 'user', content: '<local-command-caveat>Caveat: local command output.</local-command-caveat>' },
    uuid: '22222222-2222-4222-8222-222222222222',
    timestamp: '2026-01-01T00:00:01.000Z',
  },
  {
    type: 'user',
    isSidechain: false,
    message: {
      role: 'user',
      content: `<command-name>/model</command-name> <command-message>model</command-message> <command-args>${target}</command-args>`,
    },
    uuid: '33333333-3333-4333-8333-333333333333',
    timestamp: '2026-01-01T00:00:01.100Z',
  },
  {
    type: 'user',
    isSidechain: false,
    message: {
      role: 'user',
      content: ok
        ? '<local-command-stdout>Set model to Fable 5 and saved as your default for new sessions</local-command-stdout>'
        : '<local-command-stderr>Unknown model</local-command-stderr>',
    },
    uuid: '44444444-4444-4444-8444-444444444444',
    timestamp: '2026-01-01T00:00:01.200Z',
  },
];

export const assistantEvent = (model) => ({
  type: 'assistant',
  isSidechain: false,
  message: { role: 'assistant', model, stop_reason: 'end_turn', content: [] },
  uuid: '55555555-5555-4555-8555-555555555555',
  timestamp: '2026-01-01T00:00:02.000Z',
});

export const queueOp = (operation, content) => ({
  type: 'queue-operation',
  operation,
  sessionId: '00000000-0000-4000-8000-000000000000',
  ...(content ? { content } : {}),
  timestamp: '2026-01-01T00:00:03.000Z',
});
