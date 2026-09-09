import type { Agent } from '@agent-world/shared';
import type { Store } from '../state/store.js';
import { esc, shortModel, uptime } from './core/format.js';
import { bubbleFor } from '../game/AgentSprite.js';
import type { PermissionStore } from './core/permissions.js';
import { summarizePermission, summarizePermissionFull } from './core/permissions.js';

const TASK_GLYPHS: Record<string, string> = { pending: '☐', in_progress: '▶', completed: '☑' };
// Falls back to a sensible glyph for a status the client does not recognize, instead of
// interpolating the literal string "undefined" into the panel.
const taskGlyph = (status: string): string => TASK_GLYPHS[status] ?? '•';

// Every value here (tool name, sdk-supplied context, input summary, request id used as a data
// attribute) is agent-controlled and goes through esc() before it reaches markup, same as the rest
// of the panel.
//
// The tool name is shown in full, deliberately not through shortenTool: that strips the
// mcp__server__ prefix and cuts at 18 characters, so an MCP tool named Bash would render as
// exactly "Bash" and be indistinguishable from the built in one the user thinks they are allowing.
// The speech bubble can afford that shortening; an approval surface cannot.
function renderPermissionPrompts(a: Agent, permissions: PermissionStore): string {
  const prompts = permissions.forAgent(a.id);
  if (!prompts.length) return '';
  return `
    <section class="permissions">
      <div class="label">Wants to use a tool</div>
      ${prompts.map((p) => `
        <div class="permission-prompt">
          <div class="permission-tool">${esc(p.tool)}</div>
          ${p.context?.title ? `<div class="permission-title">${esc(p.context.title)}</div>` : ''}
          <div class="permission-summary" title="${esc(summarizePermissionFull(p.tool, p.input))}">${esc(summarizePermission(p.tool, p.input))}</div>
          ${p.context?.description ? `<div class="permission-description">${esc(p.context.description)}</div>` : ''}
          ${p.context?.blockedPath ? `<div class="permission-blocked">blocked path: ${esc(p.context.blockedPath)}</div>` : ''}
          ${p.context?.decisionReason ? `<div class="permission-reason">why: ${esc(p.context.decisionReason)}</div>` : ''}
          <div class="permission-actions">
            <button data-permission-decision="allow" data-request-id="${esc(p.requestId)}"${p.decided ? ' disabled' : ''}>Allow</button>
            <button data-permission-decision="deny" data-request-id="${esc(p.requestId)}"${p.decided ? ' disabled' : ''}>Deny</button>
            ${p.decided ? '<span class="permission-sent muted">sent</span>' : ''}
          </div>
        </div>`).join('')}
    </section>`;
}

// The socket-based messaging path sits behind a server controlled flag Anthropic can disable
// without notice (see the phase 3 spike). For an external agent (one this server did not launch),
// the terminal button therefore stays visible alongside the message box rather than only
// appearing once messaging has already failed - the stable path must always be reachable.
//
// An owned agent (this server launched it through the SDK) has no meaningful terminal session to
// resume, so it keeps the original either/or behavior: message box when messageable, terminal
// button otherwise.
function renderFooter(a: Agent): string {
  if (a.messageable) {
    const messageBox = `<form data-message-form>
      <input type="text" name="text" data-message-input placeholder="message ${esc(a.name)}" autocomplete="off" />
      <button type="submit">send</button>
    </form>`;
    if (a.owned) return messageBox;
    // External and messageable: keep the terminal path reachable as a smaller, secondary link
    // beneath the message box, not only as a fallback shown once messaging has already failed.
    return `${messageBox}<button type="button" data-open-terminal class="secondary">open in terminal</button>`;
  }
  return `<button type="button" data-open-terminal>open in terminal</button>`;
}

export function renderAgentPanel(a: Agent, store: Store, permissions: PermissionStore): string {
  const subs = store.state.agents.filter((s) => s.parentId === a.id);
  const parent = a.parentId ? store.agent(a.parentId) : undefined;
  return `
    <header>
      <h4>${esc(a.name)} <span class="status ${esc(a.status)}">${esc(bubbleFor(a))}</span></h4>
      <button data-close title="close (Esc)">x</button>
    </header>
    ${renderPermissionPrompts(a, permissions)}
    <div class="meta">
      ${esc(shortModel(a.model))}${a.gitBranch ? ' · ' + esc(a.gitBranch) : ''}<br>
      ${esc(a.cwd)}<br>
      ${a.startedAt ? 'up ' + uptime(a.startedAt) : ''}
      ${parent ? `<br><a href="#" data-parent-id="${esc(parent.id)}">parent: ${esc(parent.name)}</a>` : ''}
    </div>
    <section>
      <div class="label">Transcript tail</div>
      <div class="tail">${a.tail.map((l) => `<div class="${esc(l.kind)}">${l.kind === 'tool' ? '▸ ' : ''}${esc(l.text)}</div>`).join('') || '<div class="muted">nothing yet</div>'}</div>
    </section>
    ${a.kind === 'session' ? `<section>
      <div class="label">Tasks</div>
      ${a.tasks.map((t) => `<div class="task ${esc(t.status)}">${taskGlyph(t.status)} ${esc(t.status === 'in_progress' && t.activeForm ? t.activeForm : t.subject)}</div>`).join('') || '<div class="muted">no tasks</div>'}
    </section>` : ''}
    ${a.kind === 'session' ? `<section>
      <div class="label">Subagents</div>
      ${subs.map((s) => `<div>● ${esc(s.name)}  <span class="muted">${esc(bubbleFor(s))}</span></div>`).join('') || '<div class="muted">none</div>'}
    </section>` : ''}
    <footer>${renderFooter(a)}</footer>`;
}
