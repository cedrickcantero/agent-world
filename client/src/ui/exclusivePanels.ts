/** The subset of a panel's own interface this file needs: whether it is open, and how to close it.
 *  RosterPanel and HistoryPanel both already satisfy this without any change. */
export interface ClosablePanel {
  readonly open: boolean;
  close(): void;
}

/**
 * Wraps a panel's own open call so that opening it closes every other panel in the group first.
 *
 * The roster and the history panel both render fixed over the same corner of the screen (see
 * .roster-panel and .history-panel in styles.css), with the same z-index and nothing that makes
 * one reliably win, and neither panel closes the other on its own. Opening the larger one over an
 * already-open smaller one used to hide the smaller one completely while it stayed live, still
 * subscribed to the store and still listening for its own Escape handler.
 *
 * The check is against the panel's own `open`, not against the other panels: this wraps whatever
 * open call the caller passes in (RosterPanel.toggle and HistoryPanel.toggle both close themselves
 * when already open), so calling this on an already-open panel is that panel's own close, and
 * closing every other panel too would turn a click that only meant "close this one" into a click
 * that also closed something the user never touched.
 *
 * Called once per panel, at the point in main.ts where every panel already exists, rather than
 * repeated at each place that panel is opened from. The roster alone opens from three different
 * call sites; a step repeated at every call site is a step a later call site will eventually
 * forget to add.
 */
export function exclusiveOpen<A extends unknown[]>(
  panel: ClosablePanel,
  others: readonly ClosablePanel[],
  open: (...args: A) => void,
): (...args: A) => void {
  return (...args: A) => {
    if (!panel.open) for (const other of others) other.close();
    open(...args);
  };
}

/**
 * The same idea for something that is not a toggle.
 *
 * exclusiveOpen's `!panel.open` guard is there so that pressing a key to shut a panel does not also
 * shut its neighbours, which is right when `open` toggles. Replay is not a toggle: clicking a day
 * bar always opens that day, and it can legitimately be clicked again while the bar is already up.
 * Under the toggling guard the second click closed nothing, so opening the history panel, clicking
 * a second day, and watching it switch left the panel sitting over the world it had just been asked
 * to show. This one closes the others every time, because every call is an open.
 */
export function alwaysExclusive<A extends unknown[]>(
  others: readonly ClosablePanel[],
  open: (...args: A) => void,
): (...args: A) => void {
  return (...args: A) => {
    for (const other of others) other.close();
    open(...args);
  };
}
