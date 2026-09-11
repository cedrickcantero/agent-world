import Phaser from 'phaser';
import type { Agent } from '@agent-world/shared';
import { charFrame, registerWalkAnims } from './config.js';

const MAX_TOOL_LEN = 18;

// mcp tool names look like `mcp__<server>__<tool>`; only the tool part is worth showing.
const stripMcpPrefix = (tool: string): string => tool.replace(/^mcp__(?:(?!__).)+__/, '');

const truncate = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

// Exported for reuse by the permission prompt (agentPanel.ts), so a tool name reads the same
// whether it is shown in the sprite's speech bubble or in an Allow/Deny prompt.
export const shortenTool = (tool: string): string => truncate(stripMcpPrefix(tool), MAX_TOOL_LEN);

export const bubbleFor = (a: Agent): string => {
  switch (a.status) {
    case 'starting': return 'starting up';
    case 'working': return a.currentTool ? shortenTool(a.currentTool) : 'working';
    case 'waiting': return 'waiting for you';
    case 'idle': return 'idle';
    case 'finished': return 'done';
    case 'offline': return 'offline';
  }
};

export class AgentSprite {
  readonly id: string;
  readonly sprite: Phaser.Physics.Arcade.Sprite;
  agent: Agent;
  private tween?: Phaser.Tweens.Tween;
  private dimmed = false;

  constructor(private scene: Phaser.Scene, group: Phaser.Physics.Arcade.StaticGroup, agent: Agent, edge: { x: number; y: number }) {
    this.id = agent.id; this.agent = agent;
    registerWalkAnims(scene, agent.spriteIndex);
    this.sprite = group.create(edge.x, edge.y, 'chars', charFrame(agent.spriteIndex, 0, 1)) as Phaser.Physics.Arcade.Sprite;
    this.sprite.setDepth(5);
    if (agent.kind === 'subagent') this.sprite.setScale(0.8);
    this.sprite.refreshBody();
    this.walkTo(agent.position.x, agent.position.y);
    this.applyAlpha();
  }

  apply(agent: Agent) {
    this.agent = agent;
    if (agent.position.x !== this.sprite.x || agent.position.y !== this.sprite.y) this.walkTo(agent.position.x, agent.position.y);
    this.applyAlpha();
  }

  // Single writer for sprite alpha: dimmed (out of project filter) wins over the
  // finished/offline fade, which wins over full opacity. Both apply() and setDimmed() route
  // through here so the two inputs never race to overwrite each other's alpha.
  private applyAlpha() {
    const faded = this.agent.status === 'finished' || this.agent.status === 'offline';
    this.sprite.setAlpha(this.dimmed ? 0.3 : faded ? 0.5 : 1);
  }

  walkTo(x: number, y: number, onDone?: () => void) {
    this.tween?.stop();
    const dx = x - this.sprite.x, dy = y - this.sprite.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) { this.sprite.setPosition(x, y).refreshBody(); onDone?.(); return; }
    const dir = Math.abs(dx) > Math.abs(dy) ? (dx < 0 ? 1 : 2) : (dy < 0 ? 3 : 0);
    this.sprite.anims.play(`c${this.agent.spriteIndex}-walk-${dir}`, true);
    this.tween = this.scene.tweens.add({
      targets: this.sprite, x, y, duration: Math.min(2500, dist * 8),
      onUpdate: () => this.sprite.refreshBody(),
      onComplete: () => { this.sprite.anims.stop(); this.sprite.setFrame(charFrame(this.agent.spriteIndex, 0, 1)); this.sprite.refreshBody(); onDone?.(); },
    });
  }

  /** Gone now, with no walk and nothing to wait for. The tween is stopped first: leaving one
   *  running against a destroyed sprite means its onUpdate calls refreshBody on nothing. Used when
   *  the world itself is swapped (entering or leaving replay), where the agent is not departing and
   *  animating it off the edge would be describing something that did not happen. */
  destroy() {
    this.tween?.stop();
    this.sprite.destroy();
  }

  leave(edge: { x: number; y: number }, onDone: () => void) {
    if (this.sprite.body) this.sprite.body.enable = false;
    this.walkTo(edge.x, edge.y, () => { this.sprite.destroy(); onDone(); });
  }

  setHighlight(on: boolean) { if (on) this.sprite.setTint(0xffd166); else this.sprite.clearTint(); }
  setDimmed(on: boolean) { this.dimmed = on; this.applyAlpha(); }
}
