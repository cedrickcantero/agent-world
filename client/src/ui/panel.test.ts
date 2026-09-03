import { describe, it, expect } from 'vitest';
import type { StoreEvent } from '../state/store.js';
import { panelAction, type Target } from './panel.js';

const agentTarget: Target = { kind: 'agent', id: 'a1' };
const noteTarget: Target = { kind: 'note', id: 'n1' };

describe('panelAction', () => {
  it('renders on note:body when the open panel is that note', () => {
    const e: StoreEvent = { type: 'note:body', id: 'n1', html: '<p>x</p>' };
    expect(panelAction(noteTarget, e)).toBe('render');
  });

  it('ignores note:body for a different note', () => {
    const e: StoreEvent = { type: 'note:body', id: 'other', html: '<p>x</p>' };
    expect(panelAction(noteTarget, e)).toBe('none');
  });

  it('ignores note:body when nothing is open', () => {
    const e: StoreEvent = { type: 'note:body', id: 'n1', html: '<p>x</p>' };
    expect(panelAction(null, e)).toBe('none');
  });

  it('never acts on error events', () => {
    const e: StoreEvent = { type: 'error', message: 'boom' };
    expect(panelAction(agentTarget, e)).toBe('none');
    expect(panelAction(null, e)).toBe('none');
  });

  it('does nothing when no panel is open, even for otherwise-matching events', () => {
    const e: StoreEvent = { type: 'snapshot' };
    expect(panelAction(null, e)).toBe('none');
  });

  it('renders on agent:upsert for the open agent', () => {
    const e: StoreEvent = { type: 'agent:upsert', agent: { id: 'a1' } as any };
    expect(panelAction(agentTarget, e)).toBe('render');
  });

  it('ignores agent:upsert for a different agent', () => {
    const e: StoreEvent = { type: 'agent:upsert', agent: { id: 'other' } as any };
    expect(panelAction(agentTarget, e)).toBe('none');
  });

  it('renders on agent:tail for the open agent', () => {
    const e: StoreEvent = { type: 'agent:tail', id: 'a1', lines: [] };
    expect(panelAction(agentTarget, e)).toBe('render');
  });

  it('closes on agent:remove for the open agent', () => {
    const e: StoreEvent = { type: 'agent:remove', id: 'a1' };
    expect(panelAction(agentTarget, e)).toBe('close');
  });

  it('ignores agent:remove for a different agent', () => {
    const e: StoreEvent = { type: 'agent:remove', id: 'other' };
    expect(panelAction(agentTarget, e)).toBe('none');
  });

  it('closes on note:remove for the open note', () => {
    const e: StoreEvent = { type: 'note:remove', id: 'n1' };
    expect(panelAction(noteTarget, e)).toBe('close');
  });

  it('ignores note:remove when a different note is open', () => {
    const e: StoreEvent = { type: 'note:remove', id: 'other' };
    expect(panelAction(noteTarget, e)).toBe('none');
  });

  it('ignores an agent-only event while a note panel is open', () => {
    const e: StoreEvent = { type: 'agent:remove', id: 'n1' };
    expect(panelAction(noteTarget, e)).toBe('none');
  });

  it('renders on snapshot and map while a panel is open', () => {
    expect(panelAction(agentTarget, { type: 'snapshot' })).toBe('render');
    expect(panelAction(noteTarget, { type: 'map' })).toBe('render');
  });

  it('refetches on note:upsert for the open note (a stale cached body must not linger)', () => {
    const e: StoreEvent = { type: 'note:upsert', note: { id: 'n1' } as any };
    expect(panelAction(noteTarget, e)).toBe('refetch');
  });

  it('ignores note:upsert for a different note', () => {
    const e: StoreEvent = { type: 'note:upsert', note: { id: 'other' } as any };
    expect(panelAction(noteTarget, e)).toBe('none');
  });

  it('ignores note:upsert while an agent panel is open', () => {
    const e: StoreEvent = { type: 'note:upsert', note: { id: 'a1' } as any };
    expect(panelAction(agentTarget, e)).toBe('none');
  });

  it('ignores note:upsert when nothing is open', () => {
    const e: StoreEvent = { type: 'note:upsert', note: { id: 'n1' } as any };
    expect(panelAction(null, e)).toBe('none');
  });

  it('renders on agent:permission for the open agent', () => {
    const e: StoreEvent = { type: 'agent:permission', agentId: 'a1', requestId: 'r1', tool: 'Bash', input: {} };
    expect(panelAction(agentTarget, e)).toBe('render');
  });

  it('ignores agent:permission for a different agent', () => {
    const e: StoreEvent = { type: 'agent:permission', agentId: 'other', requestId: 'r1', tool: 'Bash', input: {} };
    expect(panelAction(agentTarget, e)).toBe('none');
  });

  it('ignores agent:permission while a note panel is open', () => {
    const e: StoreEvent = { type: 'agent:permission', agentId: 'a1', requestId: 'r1', tool: 'Bash', input: {} };
    expect(panelAction(noteTarget, e)).toBe('none');
  });

  it('renders on agent:permission:resolved for the open agent', () => {
    const e: StoreEvent = { type: 'agent:permission:resolved', agentId: 'a1', requestId: 'r1' };
    expect(panelAction(agentTarget, e)).toBe('render');
  });

  it('ignores agent:permission:resolved for a different agent', () => {
    const e: StoreEvent = { type: 'agent:permission:resolved', agentId: 'other', requestId: 'r1' };
    expect(panelAction(agentTarget, e)).toBe('none');
  });

  it('ignores agent:launched (no open target reacts to it directly)', () => {
    const e: StoreEvent = { type: 'agent:launched', agentId: 'a1' };
    expect(panelAction(agentTarget, e)).toBe('none');
    expect(panelAction(null, e)).toBe('none');
  });

  it('renders on a dropped connection while an agent panel is open (stale prompts must be hidden)', () => {
    const e: StoreEvent = { type: 'connection', connected: false };
    expect(panelAction(agentTarget, e)).toBe('render');
  });

  it('ignores a connection event that reports still-connected', () => {
    const e: StoreEvent = { type: 'connection', connected: true };
    expect(panelAction(agentTarget, e)).toBe('none');
  });

  it('ignores a dropped connection when no panel is open', () => {
    const e: StoreEvent = { type: 'connection', connected: false };
    expect(panelAction(null, e)).toBe('none');
  });
});
