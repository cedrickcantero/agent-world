import type { Sender } from '../state/store.js';
import { esc } from './core/format.js';

export interface LaunchDefaults {
  cwd: string;
  prompt: string;
  model: string;
  permissionMode: 'default' | 'acceptEdits' | 'plan';
}

const MODELS = ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5-20251001'];

// Only these three modes. A fourth mode that skips tool approval entirely disables the server's
// canUseTool callback, which would make the approval surface a lie. Never add it here.
const PERMISSION_MODES: { value: LaunchDefaults['permissionMode']; label: string }[] = [
  { value: 'default', label: 'ask me each time' },
  { value: 'acceptEdits', label: 'auto-accept edits' },
  { value: 'plan', label: 'plan only' },
];

const LS_CWD = 'agent-world:launch:cwd';
const LS_MODEL = 'agent-world:launch:model';

// localStorage can throw (private browsing, storage disabled, quota) so every access is wrapped.
function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore: storage unavailable is not a reason to fail a launch
  }
}

export function validateLaunch(v: { cwd: string; prompt: string }): string | null {
  if (!v.cwd.trim()) return 'a directory is required';
  if (!v.prompt.trim()) return 'a prompt is required';
  return null;
}

export class LaunchPanel {
  private el: HTMLElement;
  private open_ = false;
  private error: string | null = null;
  private onKeydown = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && this.open_) this.close();
  };
  private onSubmit = (ev: SubmitEvent) => {
    ev.preventDefault();
    const form = ev.target as HTMLFormElement;
    const cwd = (form.elements.namedItem('cwd') as HTMLInputElement).value;
    const prompt = (form.elements.namedItem('prompt') as HTMLTextAreaElement).value;
    const model = (form.elements.namedItem('model') as HTMLSelectElement).value;
    const permissionMode = (form.elements.namedItem('permissionMode') as HTMLSelectElement)
      .value as LaunchDefaults['permissionMode'];
    const reason = validateLaunch({ cwd, prompt });
    if (reason) {
      // Re-render with what the user actually typed, not with the defaults: a missing directory
      // used to wipe the prompt, the model and the permission mode they had just chosen, and on a
      // first run (nothing remembered, so the directory starts empty) that is the likely first
      // experience of the feature.
      this.error = reason;
      this.render({ cwd, prompt, model, permissionMode });
      return;
    }
    writeStored(LS_CWD, cwd);
    writeStored(LS_MODEL, model);
    this.sender.send({ type: 'agent:launch', cwd, prompt, model, permissionMode });
    this.close();
  };
  private onClick = (ev: MouseEvent) => {
    const t = ev.target as HTMLElement;
    if (t.closest('[data-close]')) this.close();
    else if (t === this.el) this.close(); // click on the backdrop itself
  };

  // No launched-agent callback here on purpose: agent:launched is a broadcast, and the panel of a
  // newly launched agent is opened from the store event instead (state/followLaunch.ts), which also
  // covers a launch made from another client and the gap before the agent appears in the world.
  constructor(private root: HTMLElement, private sender: Sender) {
    this.el = document.createElement('div');
    this.el.id = 'launch-panel';
    this.el.hidden = true;
    root.appendChild(this.el);
    this.el.addEventListener('submit', this.onSubmit);
    this.el.addEventListener('click', this.onClick);
    document.addEventListener('keydown', this.onKeydown);
  }

  get isOpen(): boolean {
    return this.open_;
  }

  open(defaults?: Partial<LaunchDefaults>): void {
    this.open_ = true;
    this.error = null;
    const cwd = defaults?.cwd ?? readStored(LS_CWD) ?? '';
    const prompt = defaults?.prompt ?? '';
    const model = defaults?.model ?? readStored(LS_MODEL) ?? MODELS[1];
    const permissionMode = defaults?.permissionMode ?? 'default';
    this.render({ cwd, prompt, model, permissionMode });
    this.el.hidden = false;
    const cwdInput = this.el.querySelector('[name=cwd]') as HTMLInputElement | null;
    cwdInput?.focus();
  }

  close(): void {
    this.open_ = false;
    this.error = null;
    this.el.hidden = true;
    this.el.innerHTML = '';
  }

  destroy(): void {
    document.removeEventListener('keydown', this.onKeydown);
    this.el.removeEventListener('submit', this.onSubmit);
    this.el.removeEventListener('click', this.onClick);
    this.el.remove();
  }

  private render(defaults?: LaunchDefaults): void {
    const d = defaults ?? { cwd: '', prompt: '', model: MODELS[1], permissionMode: 'default' as const };
    this.el.innerHTML = `
      <div class="launch-modal">
        <header>
          <h4>launch agent</h4>
          <button type="button" data-close>close</button>
        </header>
        <form>
          <label>directory
            <input name="cwd" type="text" value="${esc(d.cwd)}" placeholder="/path/to/project" autocomplete="off" />
          </label>
          <label>prompt
            <textarea name="prompt" placeholder="what should the agent do">${esc(d.prompt)}</textarea>
          </label>
          <label>model
            <select name="model">
              ${MODELS.map((m) => `<option value="${esc(m)}" ${m === d.model ? 'selected' : ''}>${esc(m)}</option>`).join('')}
            </select>
          </label>
          <label>permission mode
            <select name="permissionMode">
              ${PERMISSION_MODES.map((p) => `<option value="${esc(p.value)}" ${p.value === d.permissionMode ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}
            </select>
          </label>
          ${this.error ? `<p class="error">${esc(this.error)}</p>` : ''}
          <footer>
            <button type="button" data-close>cancel</button>
            <button type="submit">launch</button>
          </footer>
        </form>
      </div>`;
  }
}
