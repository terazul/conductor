/**
 * Actions (Amendment 224): what the screen and the navigator read. Pure, so
 * actions/verify.ts checks it; the calls are in actions/endpoints.ts.
 *
 * A group's status is the daemon's (`actionGroupStatus`, shared): Hold when you held it, Done when all
 * its items are closed, Active while its agent works on one, New otherwise. Groups come sorted by
 * name; items in their order, which is the order an agent works them in, and which you drag to change.
 */

import type { ActionGroup, ActionGroupStatus, ActionItem, ActionStatus, Agent, Project } from '@conductor/shared';
import { actionEditable } from '@conductor/shared';
import { moveBefore } from '../fleet/order.js';

export const ITEM_STATUS: Record<ActionStatus, string> = {
  new: 'New',
  assigned: 'Assigned',
  active: 'Active',
  hold: 'Hold',
  closed: 'Closed',
};

export const GROUP_STATUS: Record<ActionGroupStatus, string> = {
  new: 'New',
  active: 'Active',
  hold: 'Hold',
  done: 'Done',
};

export const PRIORITIES = [1, 2, 3, 4, 5] as const;

const byName = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** A project's groups, sorted by name, as the daemon sends them; sorted again so a stale list reads the same. */
export function groupsOf(project: Pick<Project, 'actions'> | undefined): ActionGroup[] {
  return [...(project?.actions ?? [])].sort((a, b) => byName.compare(a.name, b.name));
}

/** "3/7 closed", or "empty". */
export function progress(group: Pick<ActionGroup, 'items'>): string {
  const total = group.items.length;
  if (total === 0) return 'empty';
  return `${group.items.filter((i) => i.status === 'closed').length}/${total} closed`;
}

/** Whether the name, description and priority can still change. */
export function canEdit(item: Pick<ActionItem, 'status'>): boolean {
  return actionEditable(item.status);
}

/** What Hold does to an item now: put it on, take it off, or nothing (a closed one is reopened instead). */
export function holdMove(item: Pick<ActionItem, 'status'>): 'hold' | 'unhold' | null {
  if (item.status === 'closed') return null;
  return item.status === 'hold' ? 'unhold' : 'hold';
}

/** The agents a group or item can be given to: the project's, not stopped, and never a helper, which its orchestrator directs. */
export function assignable(agents: readonly Agent[], projectId: string): Agent[] {
  return agents.filter((a) => a.projectId === projectId && a.status !== 'stopped' && !a.parentId);
}

/** An agent's name as the rows show it: its name if it has one, else its role. */
export function agentName(agents: readonly Agent[], id: string | undefined): string | null {
  if (!id) return null;
  const a = agents.find((x) => x.id === id);
  return a ? a.name || a.role : 'a removed agent';
}

/** The group's item ids with `dragged` moved before `target` (null: to the end). Null when nothing moves. */
export function dropOrder(items: readonly Pick<ActionItem, 'id'>[], dragged: string, target: string | null): string[] | null {
  if (dragged === target || !items.some((i) => i.id === dragged)) return null;
  const order = moveBefore(items, dragged, target);
  return order.join() === items.map((i) => i.id).join() ? null : order;
}

/** What the screen says of where an assignment went. */
export function toldWords(told: 'sent' | 'when done' | 'not told', detail?: string): string {
  if (told === 'sent') return 'Given, and the agent was told.';
  if (told === 'when done') return 'Given. The agent has not started yet: it is told after its first turn.';
  return `Given, but the agent could not be told${detail ? `: ${detail}` : ''}.`;
}
