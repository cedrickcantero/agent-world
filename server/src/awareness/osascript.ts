import { execFile } from 'node:child_process';

export type RunOsascript = (args: string[]) => Promise<void>;

const exec: RunOsascript = (args) => new Promise((resolve, reject) => {
  execFile('osascript', args, (err) => (err ? reject(err) : resolve()));
});

/** AppleScript string literal escaping. The text carries an agent name this server did not choose,
 *  so it is data, never script: a quote in a name must not be able to close the string. */
function quote(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// Warned about at most once per server run. A missing or refusing osascript is a permanent
// condition for that run, and one line about it is information while one line per event is noise.
let warned = false;

/**
 * Raises a macOS notification. Resolves even when it fails: a notifier that cannot notify is a
 * degraded convenience, never a reason to take the server down, which is the same posture the
 * messageable checks already take toward a refusing socket.
 */
export async function notifyMacOS(
  text: string,
  opts: { run?: RunOsascript; warn?: (line: string) => void } = {},
): Promise<void> {
  const run = opts.run ?? exec;
  const warn = opts.warn ?? ((line: string) => console.warn(line));
  const script = `display notification "${quote(text)}" with title "Agent World"`;
  try {
    await run(['-e', script]);
  } catch (e) {
    if (warned) return;
    warned = true;
    warn(`agent-world: macOS notifications are off for this run: ${e instanceof Error ? e.message : String(e)}`);
  }
}
