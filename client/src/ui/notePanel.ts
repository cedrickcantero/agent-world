import type { Note } from '@agent-world/shared';
import type { Store } from '../state/store.js';
import { esc, capLinks } from './core/format.js';
import { capBody } from './noteBody.js';

export function renderNotePanel(n: Note, store: Store, html?: string): string {
  const vault = store.state.vaults.find((v) => v.id === n.vaultId);
  const out = store.state.links.filter((l) => l.from === n.id);
  const inc = store.state.links.filter((l) => l.to === n.id && l.resolved);
  const title = (id: string) => store.note(id)?.title ?? id;
  const props = Object.entries(n.frontmatter).map(([k, v]) => `<span>${esc(k)}</span><span>${esc(Array.isArray(v) ? v.join(', ') : String(v))}</span>`).join('');
  const obsidianUrl = `obsidian://open?vault=${encodeURIComponent(vault?.name ?? n.vaultId)}&file=${encodeURIComponent(n.relPath.replace(/\.md$/, ''))}`;

  // A note body can be enormous (a real personal wiki log ran 171747 characters); cap it so the
  // panel stays responsive, and keep the Obsidian footer link as the way to read it in full.
  const bodyHtml = (() => {
    if (html === undefined) return '<div class="muted">loading</div>';
    const { html: capped, truncated } = capBody(html);
    return truncated ? `${capped}<div class="muted small">note truncated, open in Obsidian to read in full</div>` : capped;
  })();

  // Same idea for the link list: a heavily-linked note can produce hundreds of buttons.
  const linkHtml = [
    ...out.map((l) => l.resolved
      ? `<a href="#" data-note-id="${esc(l.to)}">→ ${esc(title(l.to))}</a>`
      : `<span class="unresolved">→ ${esc(l.to)}</span>`),
    ...inc.map((l) => `<a href="#" data-note-id="${esc(l.from)}">← ${esc(title(l.from))}</a>`),
  ];
  const { shown: shownLinks, more } = capLinks(linkHtml);

  return `
    <header>
      <h4>${esc(n.title)} <span class="muted">· ${esc(n.vaultId)}${n.folder ? '/' + esc(n.folder) : ''}</span></h4>
      <button data-close title="close (Esc)">x</button>
    </header>
    ${props ? `<section><div class="label">Properties</div><div class="props">${props}</div></section>` : ''}
    <section class="note-body">${bodyHtml}</section>
    <section>
      <div class="label">Links</div>
      <div class="links">
        ${shownLinks.join('')}
        ${!linkHtml.length ? '<span class="muted">no links</span>' : ''}
        ${more ? `<span class="muted more">and ${more} more</span>` : ''}
      </div>
      <div class="muted small">click a link and you walk to that shelf</div>
    </section>
    <footer><a href="${obsidianUrl}">open in Obsidian</a></footer>`;
}
