import type { Store } from './store.js';

/**
 * Opens the panel of an agent launched from this GUI, once it exists.
 *
 * `agent:launched` is broadcast the moment the SDK reports a session id, which is before the
 * transcript watcher has polled and put the agent into the world: opening a panel for that id
 * straight away would render an empty panel. So the id is held, and the panel opens on the first
 * store event that shows the agent present. A launch that never produces an agent simply never
 * opens anything, and is superseded by the next launch.
 *
 * Returns the store unsubscribe function.
 */
export function followLaunch(store: Store, open: (agentId: string) => void): () => void {
  let awaiting: string | null = null;
  return store.on((e) => {
    if (e.type === 'agent:launched') awaiting = e.agentId;
    if (!awaiting) return;
    if (!store.agent(awaiting)) return;
    const id = awaiting;
    awaiting = null;
    open(id);
  });
}
