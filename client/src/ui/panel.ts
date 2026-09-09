import type { Store, StoreEvent, Sender } from '../state/store.js';
import { renderAgentPanel } from './agentPanel.js';
import { renderNotePanel } from './notePanel.js';
import { PermissionStore } from './core/permissions.js';

export type Target = { kind: 'agent'; id: string } | { kind: 'note'; id: string } | null;

// Cap how many note bodies stay cached at once. A long session can open many notes over time;
// without a cap the cache grows without bound. Small enough to matter, large enough that normal
// browsing (a handful of notes open in a row) never causes a needless refetch.
const MAX_CACHED_BODIES = 20;

// Pure decision behind onEvent(), extracted so the store-event-to-panel-action mapping is
// testable without the DOM: given the currently open target and an incoming store event, decide
// whether the panel should re-render, close, refetch its note body, or do nothing. Side effects
// (stashing or evicting a note body, showing a toast) stay in the caller; this only answers "what
// happens to the open panel".
export function panelAction(current: Target, e: StoreEvent): 'render' | 'close' | 'refetch' | 'none' {
  if (e.type === 'note:body') return current?.kind === 'note' && current.id === e.id ? 'render' : 'none';
  // A note edited in Obsidian (or re-ingested) must not keep showing its stale cached body for
  // the rest of the session: if it is the open target, drop the cache and ask for it again.
  if (e.type === 'note:upsert') return current?.kind === 'note' && current.id === e.note.id ? 'refetch' : 'none';
  if (e.type === 'error') return 'none';
  if (!current) return 'none';
  if (current.kind === 'agent' && (e.type === 'agent:upsert' || e.type === 'agent:tail') && ('agent' in e ? e.agent.id : e.id) === current.id) return 'render';
  if (current.kind === 'agent' && e.type === 'agent:remove' && e.id === current.id) return 'close';
  if (current.kind === 'note' && e.type === 'note:remove' && e.id === current.id) return 'close';
  if (current.kind === 'agent' && e.type === 'agent:permission' && e.agentId === current.id) return 'render';
  if (current.kind === 'agent' && e.type === 'agent:permission:resolved' && e.agentId === current.id) return 'render';
  // A dropped connection clears every pending prompt (see PermissionStore.clearAll); an open agent
  // panel showing Allow/Deny buttons for a request the server may already have timed out needs to
  // redraw immediately, not wait for the next unrelated event.
  if (current.kind === 'agent' && e.type === 'connection' && !e.connected) return 'render';
  if (e.type === 'snapshot' || e.type === 'map') return 'render';
  return 'none';
}

export class Panel {
  private el: HTMLElement;
  private current: Target = null;
  private bodies = new Map<string, string>();
  // Client-only: outstanding tool-approval prompts. Never part of WorldState. The panel keeps them
  // up to date and renders them; the instance can be passed in so the top bar's counter reads the
  // same set (see main.ts, which also explains why the Panel has to be constructed first).
  private permissions: PermissionStore;
  private off: () => void;
  private lastHtml = '';
  // The agent id the currently-shown DOM (before the next render() rewrite) belongs to. Compared
  // against the new target so a draft typed for one agent is never carried into another agent's
  // box - reachable via the "parent: X" link or opening a different agent while one is composing.
  private lastAgentId: string | null = null;
  /**
   * Unsent message text, per agent, surviving both a re-render and a close.
   *
   * It used to live only in the input node, which was enough while the panel was a dock nothing
   * else could dismiss. It is not enough now that all three overlays are mutually exclusive: one
   * click on the history button or the attention pill closes this panel, and the close blanks the
   * DOM, so a half-typed message was gone and reopening the same agent gave an empty box. The click
   * itself blurs the input, so nothing about focus suppression saved it either.
   *
   * Keyed by agent id rather than held as one string, which is the same reason the restore below
   * has always checked lastAgentId: a draft belongs to the agent it was typed for and must never
   * appear in another agent's box.
   */
  private drafts = new Map<string, string>();
  private onClick = (ev: MouseEvent) => {
    const a = (ev.target as HTMLElement).closest('[data-note-id]') as HTMLElement | null;
    if (a) { ev.preventDefault(); this.onWalkTo(a.dataset.noteId!); return; }
    const p = (ev.target as HTMLElement).closest('[data-parent-id]') as HTMLElement | null;
    if (p) { this.open({ kind: 'agent', id: p.dataset.parentId! }); return; }
    const decisionBtn = (ev.target as HTMLElement).closest('[data-permission-decision]') as HTMLButtonElement | null;
    if (decisionBtn && this.current?.kind === 'agent') {
      const requestId = decisionBtn.dataset.requestId!;
      const agentId = this.current.id;
      // The guard against a double click must consult PermissionStore, not the DOM node's
      // disabled property: the panel rewrites its innerHTML on the next unrelated re-render for
      // this same agent (an agent:tail line, a second agent:permission) - realistic exactly while
      // a prompt is showing, since the agent is actively working - which would rebuild a fresh,
      // live, non-disabled button regardless of what was set on the old node.
      if (this.permissions.isDecided(agentId, requestId)) return;
      const decision = decisionBtn.dataset.permissionDecision as 'allow' | 'deny';
      // Recorded in PermissionStore (not just the DOM) so the disabled state and "sent"
      // indication survive any re-render that happens before the server confirms or denies.
      this.permissions.markDecided(agentId, requestId);
      this.sender.send({ type: 'agent:permission', agentId, requestId, decision });
      this.render(); // reflect the now-decided state immediately, same as any other data change
      return;
    }
    if ((ev.target as HTMLElement).closest('[data-open-terminal]') && this.current?.kind === 'agent') {
      this.sender.send({ type: 'agent:openTerminal', agentId: this.current.id });
      return;
    }
    if ((ev.target as HTMLElement).closest('[data-close]')) this.close();
  };
  // The send the server has not answered yet, if any. The box is deliberately not cleared on
  // submit: until the server says it handed the text to the agent, what the user typed is the only
  // copy of it, and a send can still fail (an external session's socket refusing at connect time
  // is the common case). While one is in flight a second submit is ignored, so pressing Enter
  // twice cannot deliver the same message twice.
  private pendingSend: { agentId: string; text: string } | null = null;
  private onSubmit = (ev: SubmitEvent) => {
    const form = ev.target as HTMLElement;
    if (!form.matches('[data-message-form]') || this.current?.kind !== 'agent') return;
    ev.preventDefault();
    if (this.pendingSend) return;
    const input = form.querySelector('[data-message-input]') as HTMLInputElement | null;
    const text = input?.value.trim() ?? '';
    if (!text) return;
    this.pendingSend = { agentId: this.current.id, text };
    this.sender.send({ type: 'agent:send', agentId: this.current.id, text });
  };

  /** Clears the box for a send the server confirmed, but only when the box on screen is that
   *  agent's box and still holds exactly the text that was sent. Both halves matter: the user may
   *  have switched agents during the in-flight window, in which case the input node now belongs to
   *  someone else's draft, and they may have started typing the next message, which is theirs too.
   *  The agent check reads lastAgentId, the id the current DOM was rendered for, the same way the
   *  draft preservation in render() does. */
  private clearSentText(agentId: string, text: string) {
    if (this.lastAgentId !== agentId) return;
    const input = this.el.querySelector('[data-message-input]') as HTMLInputElement | null;
    if (input && input.value.trim() === text) {
      input.value = '';
      // The bank as well as the box: otherwise the next render would put the sent text straight
      // back, and closing and reopening the panel would resurrect a message already delivered.
      this.drafts.delete(agentId);
    }
  }

  constructor(root: HTMLElement, private store: Store, private sender: Sender, private onWalkTo: (noteId: string) => void, permissions = new PermissionStore()) {
    this.permissions = permissions;
    this.el = document.createElement('aside');
    this.el.id = 'panel';
    this.el.hidden = true;
    root.appendChild(this.el);
    this.off = store.on((e) => this.onEvent(e));
    this.el.addEventListener('click', this.onClick);
    this.el.addEventListener('submit', this.onSubmit);
  }

  destroy() {
    this.off();
    this.el.removeEventListener('click', this.onClick);
    this.el.removeEventListener('submit', this.onSubmit);
    this.el.remove();
  }

  get target() { return this.current; }

  /** Whether anything is showing, as a plain boolean. `open` is already taken here by the method
   *  that opens a target, which is why exclusivePanels' ClosablePanel (a readonly `open` boolean,
   *  which RosterPanel and HistoryPanel both satisfy directly) cannot be implemented by this class
   *  as it stands. main.ts adapts the two names onto each other. */
  get isOpen() { return this.current !== null; }

  /**
   * The overlay panels drawn over this one, closed when a target opens here. Injected from main.ts
   * once every panel exists, and empty by default so a Panel built by a test or by any other
   * caller needs no wiring.
   *
   * This has to live inside open() rather than being wrapped around the call sites the way the
   * roster and the history panel are wrapped in main.ts, because most of the call sites are not in
   * main.ts at all: WorldScene opens this panel on `E` over a highlighted sprite and again on
   * arrival at the end of travelTo, which is where a desktop notification click and the `N` key
   * both end up. Wrapping the two calls main.ts makes would have left those three uncovered.
   *
   * What it fixes: .history-panel is 340px wide at right: 10px with z-index 5, and #panel is 320px
   * at right: 0 with no z-index at all, so an open history panel covered all but 10px of this one
   * from y=40 down, including the whole permissions block with its Allow and Deny buttons. An
   * agent asking to run a command, hidden behind a list of last month's sessions.
   */
  overlays: readonly { close(): void }[] = [];

  open(t: Target) {
    // Only when the target actually changes. panelAction's 'refetch' reopens the current target to
    // re-request a note body that was edited underneath us, and that is a redraw, not a user
    // opening something: it must not reach out and close a panel the user just opened.
    const changed = !!t && (this.current?.kind !== t.kind || this.current?.id !== t.id);
    if (changed) for (const overlay of this.overlays) overlay.close();
    this.current = t;
    this.el.hidden = !t;
    if (t?.kind === 'note' && !this.bodies.has(t.id)) this.sender.send({ type: 'note:get', id: t.id });
    this.render();
  }

  close() { this.open(null); }

  private toast(message: string) {
    const t = document.createElement('div');
    t.className = 'toast';
    t.textContent = message;
    document.getElementById('ui')?.appendChild(t);
    setTimeout(() => t.remove(), 4000);
  }

  private cacheBody(id: string, html: string) {
    this.bodies.delete(id); // reinsert at the end so the Map's iteration order tracks recency
    this.bodies.set(id, html);
    if (this.bodies.size <= MAX_CACHED_BODIES) return;
    for (const key of this.bodies.keys()) {
      if (this.bodies.size <= MAX_CACHED_BODIES) break;
      if (key === this.current?.id) continue; // never evict the body currently on screen
      this.bodies.delete(key);
    }
  }

  private onEvent(e: StoreEvent) {
    if (e.type === 'note:body') this.cacheBody(e.id, e.html);
    if (e.type === 'note:upsert') this.bodies.delete(e.note.id);
    if (e.type === 'agent:send:result') {
      const pending = this.pendingSend;
      this.pendingSend = null;
      if (e.ok) { if (pending) this.clearSentText(pending.agentId, pending.text); return; }
      // Named, not identified: a session UUID and an errno tell the person who typed the message
      // nothing about which agent did not get it, or why.
      const name = this.store.agent(e.agentId)?.name ?? 'that agent';
      this.toast(e.reason ? `could not send to ${name}: ${e.reason}` : `could not send to ${name}`);
      return;
    }
    // A generic error can be the answer to a send too (the control-token gate answers before the
    // send handler is ever reached), and a dropped connection means no result is coming. Either
    // way the box stops waiting, and keeps what the user typed.
    if (e.type === 'error' || (e.type === 'connection' && !e.connected)) this.pendingSend = null;
    if (e.type === 'error') { this.toast(e.message); return; }
    // Permission state is mutated regardless of which panel is open (or none), so it is correct
    // by the time an agent's prompts are next rendered - not just while that agent's panel
    // happens to be the visible one.
    if (e.type === 'agent:permission') this.permissions.add({ agentId: e.agentId, requestId: e.requestId, tool: e.tool, input: e.input, context: e.context });
    if (e.type === 'agent:permission:resolved') this.permissions.resolve(e.agentId, e.requestId);
    // A removed agent clears its own outstanding prompts - a prompt for an agent that no longer
    // exists cannot be answered.
    if (e.type === 'agent:remove') this.permissions.clearAgent(e.id);
    // A prompt only makes sense for the connection that raised it. The socket auto-reconnects
    // (see wsClient.ts) while this Panel and its PermissionStore live on for the whole session, so
    // without this a client that was disconnected when the server denied a request by timeout
    // would keep showing it as live and clickable after reconnecting. Clear on the drop itself and
    // again on the fresh snapshot that follows a reconnect, so a prompt never survives either edge.
    if (e.type === 'connection' && !e.connected) this.permissions.clearAll();
    if (e.type === 'snapshot') this.permissions.clearAll();
    const action = panelAction(this.current, e);
    if (action === 'render') this.render();
    else if (action === 'close') this.close();
    else if (action === 'refetch' && this.current) this.open(this.current); // re-sends note:get since the cache entry is gone
  }

  private render() {
    let html = '';
    if (this.current?.kind === 'agent') {
      const a = this.store.agent(this.current.id);
      html = a ? renderAgentPanel(a, this.store, this.permissions) : '';
    } else if (this.current?.kind === 'note') {
      const n = this.store.note(this.current.id);
      html = n ? renderNotePanel(n, this.store, this.bodies.get(n.id)) : '';
    }
    // Rewriting innerHTML on every store event destroys the outer #panel scroll position, focus,
    // and text selection while an agent streams. Skip the write entirely when nothing changed,
    // and when something did change, restore the outer scroll position across the rewrite the
    // same way the inner .tail scroll position is already preserved below.
    if (html === this.lastHtml) return;
    const tail = this.el.querySelector('.tail');
    const atBottom = !tail || tail.scrollTop + tail.clientHeight >= tail.scrollHeight - 8;
    const outerScroll = this.el.scrollTop;
    // An agent that is actively working keeps re-rendering the panel (tool tail lines) while the
    // user may be mid-sentence in the message box below. Capture the draft and caret/focus state
    // before the innerHTML rewrite destroys the input node, and restore it onto the new node
    // right after - the same idea as the tail-scroll and outer-scroll preservation above. The
    // draft belongs to whichever agent the DOM was last rendered for (lastAgentId), which is not
    // necessarily the agent being rendered now: open() already flips this.current to the new
    // target before calling render(), so without this check a draft typed for agent A gets copied,
    // focused, straight into agent B's box the moment the user switches (via the "parent" link or
    // opening a different nearby agent).
    const previousAgentId = this.lastAgentId;
    const msgInput = this.el.querySelector('[data-message-input]') as HTMLInputElement | null;
    const hadFocus = !!msgInput && document.activeElement === msgInput;
    const draft = msgInput?.value ?? '';
    // Banked before the rewrite, so it outlives a close as well as a re-render. An empty box
    // forgets rather than banking '', or a cleared box would keep resurrecting itself.
    if (previousAgentId) {
      if (draft) this.drafts.set(previousAgentId, draft);
      else this.drafts.delete(previousAgentId);
    }
    const selStart = msgInput?.selectionStart ?? null;
    const selEnd = msgInput?.selectionEnd ?? null;
    this.el.innerHTML = html;
    this.lastHtml = html;
    this.lastAgentId = this.current?.kind === 'agent' ? this.current.id : null;
    this.el.scrollTop = outerScroll;
    const newTail = this.el.querySelector('.tail');
    if (newTail && atBottom) newTail.scrollTop = newTail.scrollHeight;
    const sameAgent = this.current?.kind === 'agent' && previousAgentId === this.current.id;
    // From the bank, not from the node just destroyed: reopening an agent after a close has no
    // previous node to read, and this is the only path that puts that text back. Caret and focus
    // are restored only for a same-agent re-render, since those belong to a rewrite happening
    // under the user's hands, not to a panel they have just reopened.
    const restored = this.lastAgentId ? this.drafts.get(this.lastAgentId) : undefined;
    if (restored) {
      const newMsgInput = this.el.querySelector('[data-message-input]') as HTMLInputElement | null;
      if (newMsgInput) {
        newMsgInput.value = restored;
        if (hadFocus && sameAgent) {
          newMsgInput.focus();
          if (selStart !== null && selEnd !== null) newMsgInput.setSelectionRange(selStart, selEnd);
        }
      }
    }
  }
}
