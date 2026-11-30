/**
 * Actions (Amendment 224): a project's named groups of things to do, and the agent each is given to.
 *
 *   order 25 · hotkey 3: between Project and Agent on the top bar (Amendment 225). Registered by main.tsx's `./＊/route.tsx` glob, like every screen.
 *
 * `#actions?projectId=…&groupId=…`: the project, else the one last opened, else the first; the group,
 * else the first by name. The navigator's Actions section opens it on a group.
 *
 * Left, the groups by name, each with its status and how many are closed. Right, the group: rename,
 * give it to an agent or take it back, Hold, delete; then its items in the order an agent works them,
 * dragged to change it. An item is edited only while New or Assigned; agents make it Active and
 * Closed; you can hold it, give it alone to an agent, delete it, and reopen a closed one.
 */

import { useEffect, useRef, useState } from 'react';
import type { ActionGroup, ActionItem, Agent, Project } from '@conductor/shared';
import { ACTION_DESCRIPTION_MAX, ACTION_NAME_MAX } from '@conductor/shared';
import type { ScreenDef } from '../lib/screens.js';
import { useAgents, useProjects } from '../lib/store.js';
import { useRoute } from '../shell/Navigator.js';
import { openActions, recall } from '../shell/nav.js';
import { useCommand, type CommandHandle } from '../agent/endpoints.js';
import { GROUP_STATUS, ITEM_STATUS, PRIORITIES, agentName, assignable, canEdit, dropOrder, groupsOf, holdMove, progress, toldWords } from './actions.js';
import {
  addGroup,
  addItem,
  assign,
  deleteGroup,
  deleteItem,
  orderItems,
  patchGroup,
  patchItem,
  reopenItem,
  unassign,
} from './endpoints.js';
import './actions.css';

function Notice({ cmd }: { cmd: CommandHandle }) {
  return cmd.notice ? <div className={`ac-note t-${cmd.notice.tone}`}>{cmd.notice.text}</div> : null;
}

/** A delete that asks once: the button, then "delete? yes · no" in its place. */
function DeleteButton({ what, busy, onDelete }: { what: string; busy: boolean; onDelete: () => void }) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button type="button" className="ac-btn ac-del" disabled={busy} title={`Delete ${what}`} onClick={() => setAsking(true)}>
        delete
      </button>
    );
  }
  return (
    <span className="ac-confirm">
      delete {what}?
      <button type="button" className="ac-btn ac-del" disabled={busy} onClick={() => { setAsking(false); onDelete(); }}>
        yes
      </button>
      <button type="button" className="ac-btn" onClick={() => setAsking(false)}>
        no
      </button>
    </span>
  );
}

/** "give to…": the project's agents. Choosing one gives it; the notice says whether the agent was told. */
function AssignPick({
  agents,
  cmd,
  label,
  give,
}: {
  agents: Agent[];
  cmd: CommandHandle;
  label: string;
  give: (agentId: string) => ReturnType<typeof assign>;
}) {
  return (
    <select
      className="ac-pick"
      aria-label={label}
      title={label}
      value=""
      disabled={cmd.busy || agents.length === 0}
      onChange={(e) => {
        const id = e.target.value;
        if (id) void cmd.run('Giving it to the agent', () => give(id), (r: Awaited<ReturnType<typeof assign>>) => toldWords(r.told, r.detail));
      }}
    >
      <option value="">{agents.length === 0 ? 'no agents to give it to' : 'give to…'}</option>
      {agents.map((a) => (
        <option key={a.id} value={a.id}>
          {a.name || a.role}
        </option>
      ))}
    </select>
  );
}

function ItemForm({
  start,
  busy,
  saveLabel,
  onSave,
  onCancel,
}: {
  start: { name: string; description: string; priority: number };
  busy: boolean;
  saveLabel: string;
  onSave: (item: { name: string; description: string; priority: number }) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState(start);
  const save = async () => {
    if (await onSave({ ...draft, name: draft.name.trim(), description: draft.description.trim() })) {
      if (!onCancel) setDraft(start);
    }
  };
  return (
    <div className="ac-form">
      <div className="ac-form-row">
        <input
          className="ac-input"
          aria-label="name"
          placeholder="what to do"
          maxLength={ACTION_NAME_MAX}
          value={draft.name}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && draft.name.trim()) void save();
          }}
        />
        <select
          className="ac-pick"
          aria-label="priority"
          title="Priority: 1 is the highest, 5 the lowest"
          value={draft.priority}
          onChange={(e) => setDraft({ ...draft, priority: Number(e.target.value) })}
        >
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              P{p}
            </option>
          ))}
        </select>
        <button type="button" className="ac-btn" disabled={busy || !draft.name.trim()} onClick={() => void save()}>
          {saveLabel}
        </button>
        {onCancel && (
          <button type="button" className="ac-btn" onClick={onCancel}>
            cancel
          </button>
        )}
      </div>
      <textarea
        className="ac-input ac-desc"
        aria-label="description"
        placeholder="the detail: what done looks like, files, constraints"
        maxLength={ACTION_DESCRIPTION_MAX}
        rows={3}
        value={draft.description}
        onChange={(e) => setDraft({ ...draft, description: e.target.value })}
      />
    </div>
  );
}

function ItemRow({
  project,
  group,
  item,
  agents,
  dragging,
  setDragging,
  focused,
}: {
  project: Project;
  group: ActionGroup;
  item: ActionItem;
  agents: Agent[];
  dragging: string | null;
  setDragging: (id: string | null) => void;
  /** The item a link named (the navigator's): open, and scrolled to. */
  focused?: boolean;
}) {
  const cmd = useCommand();
  const [open, setOpen] = useState(focused === true);
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (focused) row.current?.scrollIntoView({ block: 'nearest' });
  }, [focused]);
  const [editing, setEditing] = useState(false);
  const allAgents = useAgents();
  const who = agentName(allAgents, item.agentId);
  const move = holdMove(item);
  return (
    <li
      ref={row}
      className={`ac-item is-${item.status}${dragging === item.id ? ' is-dragged' : ''}${focused ? ' is-focused' : ''}`}
      draggable={!editing}
      onDragStart={(e) => {
        e.dataTransfer.setData('text/plain', `#${item.number} ${item.name}`);
        e.dataTransfer.effectAllowed = 'move';
        setDragging(item.id);
      }}
      onDragEnd={() => setDragging(null)}
      onDragOver={(e) => {
        if (dragging && dragging !== item.id) e.preventDefault();
      }}
      onDrop={(e) => {
        e.preventDefault();
        const order = dragging ? dropOrder(group.items, dragging, item.id) : null;
        setDragging(null);
        if (order) void cmd.run('Moving it', () => orderItems(project.id, group.id, order));
      }}
    >
      <div className="ac-item-row">
        <span className="ac-grip" aria-hidden="true" title="Drag to change the order">
          ⋮⋮
        </span>
        <button type="button" className="ac-item-name" aria-expanded={open} onClick={() => setOpen(!open)} title="Show the description">
          <span className="ac-num">#{item.number}</span> {item.name}
        </button>
        <span className={`ac-prio p${item.priority}`} title="Priority: 1 is the highest, 5 the lowest">
          P{item.priority}
        </span>
        <span className={`ac-status is-${item.status}`}>{ITEM_STATUS[item.status]}</span>
        {who && <span className="ac-who" title="The agent it is given to">{who}</span>}
      </div>
      {open && !editing && (
        <div className="ac-item-body">
          <p className="ac-text">{item.description || 'No description.'}</p>
          {item.closeSummary && (
            <p className="ac-text ac-summary">
              <b>closed:</b> {item.closeSummary}
            </p>
          )}
          <div className="ac-actions">
            {canEdit(item) && (
              <button type="button" className="ac-btn" disabled={cmd.busy} onClick={() => setEditing(true)}>
                edit
              </button>
            )}
            {canEdit(item) && (
              <AssignPick
                agents={agents.filter((a) => a.id !== item.agentId)}
                cmd={cmd}
                label={`Give #${item.number} alone to an agent`}
                give={(agentId) => assign(project.id, agentId, { itemId: item.id })}
              />
            )}
            {item.agentId && item.status !== 'closed' && (
              <button type="button" className="ac-btn" disabled={cmd.busy} title="Take it back from its agent" onClick={() => void cmd.run('Taking it back', () => unassign(project.id, { itemId: item.id }))}>
                unassign
              </button>
            )}
            {move && (
              <button
                type="button"
                className="ac-btn"
                disabled={cmd.busy}
                onClick={() => void cmd.run(move === 'hold' ? 'Holding it' : 'Taking it off hold', () => patchItem(project.id, item.id, { held: move === 'hold' }))}
              >
                {move === 'hold' ? 'hold' : 'off hold'}
              </button>
            )}
            {item.status === 'closed' && (
              <button type="button" className="ac-btn" disabled={cmd.busy} onClick={() => void cmd.run('Reopening it', () => reopenItem(project.id, item.id))}>
                reopen
              </button>
            )}
            <DeleteButton what={`#${item.number}`} busy={cmd.busy} onDelete={() => void cmd.run('Deleting it', () => deleteItem(project.id, item.id))} />
          </div>
        </div>
      )}
      {editing && (
        <ItemForm
          start={{ name: item.name, description: item.description, priority: item.priority }}
          busy={cmd.busy}
          saveLabel="save"
          onCancel={() => setEditing(false)}
          onSave={async (patch) => {
            const ok = await cmd.run('Saving it', () => patchItem(project.id, item.id, patch));
            if (ok) setEditing(false);
            return ok;
          }}
        />
      )}
      <Notice cmd={cmd} />
    </li>
  );
}

function GroupPane({ project, group, agents, itemId }: { project: Project; group: ActionGroup; agents: Agent[]; itemId?: string }) {
  const cmd = useCommand();
  const adding = useCommand();
  const allAgents = useAgents();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const owner = agentName(allAgents, group.agentId);
  return (
    <section className="ac-pane">
      <div className="ac-pane-head">
        {renaming === null ? (
          <button type="button" className="ac-title" title="Rename the group" onClick={() => setRenaming(group.name)}>
            {group.name}
          </button>
        ) : (
          <input
            className="ac-input ac-rename"
            aria-label="group name"
            autoFocus
            maxLength={ACTION_NAME_MAX}
            value={renaming}
            onChange={(e) => setRenaming(e.target.value)}
            onBlur={() => setRenaming(null)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setRenaming(null);
              if (e.key === 'Enter' && renaming.trim()) {
                const name = renaming.trim();
                setRenaming(null);
                if (name !== group.name) void cmd.run('Renaming the group', () => patchGroup(project.id, group.id, { name }));
              }
            }}
          />
        )}
        <span className={`ac-status is-${group.status}`}>{GROUP_STATUS[group.status]}</span>
        <span className="ac-quiet">{progress(group)}</span>
        <span className="ac-grow" />
        {owner ? (
          <>
            <span className="ac-who" title="The agent the group is given to">{owner}</span>
            <button type="button" className="ac-btn" disabled={cmd.busy} title="Take the group back from its agent" onClick={() => void cmd.run('Taking the group back', () => unassign(project.id, { groupId: group.id }))}>
              unassign
            </button>
          </>
        ) : (
          <AssignPick agents={agents} cmd={cmd} label="Give the group to an agent" give={(agentId) => assign(project.id, agentId, { groupId: group.id })} />
        )}
        <button
          type="button"
          className="ac-btn"
          disabled={cmd.busy}
          onClick={() => void cmd.run(group.held ? 'Taking the group off hold' : 'Holding the group', () => patchGroup(project.id, group.id, { held: !group.held }))}
        >
          {group.held ? 'off hold' : 'hold'}
        </button>
        <DeleteButton
          what={`${group.name} and its ${group.items.length} item${group.items.length === 1 ? '' : 's'}`}
          busy={cmd.busy}
          onDelete={() => void cmd.run('Deleting the group', () => deleteGroup(project.id, group.id))}
        />
      </div>
      <Notice cmd={cmd} />

      <ItemForm
        start={{ name: '', description: '', priority: 3 }}
        busy={adding.busy}
        saveLabel="add"
        onSave={(item) => adding.run('Adding it', () => addItem(project.id, group.id, item))}
      />
      <Notice cmd={adding} />

      {group.items.length === 0 ? (
        <p className="ac-empty">Nothing in {group.name} yet. Add what to do above; an agent works them top to bottom.</p>
      ) : (
        <ol
          className="ac-items"
          onDragOver={(e) => {
            if (dragging) e.preventDefault();
          }}
          onDrop={(e) => {
            // Dropped below the last row: to the end.
            if (e.target !== e.currentTarget || !dragging) return;
            e.preventDefault();
            const order = dropOrder(group.items, dragging, null);
            setDragging(null);
            if (order) void cmd.run('Moving it', () => orderItems(project.id, group.id, order));
          }}
        >
          {group.items.map((item) => (
            <ItemRow key={item.id} project={project} group={group} item={item} agents={agents} dragging={dragging} setDragging={setDragging} focused={item.id === itemId} />
          ))}
        </ol>
      )}
    </section>
  );
}

function Actions() {
  const projects = useProjects();
  const agents = useAgents();
  const route = useRoute();
  const cmd = useCommand();
  const [name, setName] = useState('');
  const wanted = route.id === 'actions' ? route.params['projectId'] : undefined;
  const project =
    projects.find((p) => p.id === wanted) ?? projects.find((p) => p.id === recall().projectId) ?? projects[0];
  const groups = groupsOf(project);
  const groupId = route.id === 'actions' ? route.params['groupId'] : undefined;
  const itemId = route.id === 'actions' ? route.params['itemId'] : undefined;
  const group = groups.find((g) => g.id === groupId) ?? groups[0];
  const givable = project ? assignable(agents, project.id) : [];

  const add = () => {
    if (!project || !name.trim()) return;
    void cmd.run('Adding the group', async () => {
      const made = await addGroup(project.id, name.trim());
      setName('');
      const g = made.project.actions?.find((x) => x.name.toLowerCase() === name.trim().toLowerCase());
      if (g) openActions(project.id, g.id);
    });
  };

  return (
    <div className="ac">
      <div className="ac-head">
        <span className="ui-crumb">
          <b>actions</b>
        </span>
        <select
          className="ac-pick"
          aria-label="project"
          title="Whose Actions"
          value={project?.id ?? ''}
          onChange={(e) => openActions(e.target.value)}
        >
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <input
          className="ac-input ac-newgroup"
          aria-label="new group name"
          placeholder="new group"
          maxLength={ACTION_NAME_MAX}
          value={name}
          disabled={!project}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') add();
          }}
        />
        <button type="button" className="ac-btn" disabled={!project || cmd.busy || !name.trim()} onClick={add}>
          add group
        </button>
        <Notice cmd={cmd} />
      </div>

      {!project ? (
        <p className="ac-empty">No projects yet. Add one on Fleet.</p>
      ) : (
        <div className="ac-body">
          <ul className="ac-groups">
            {groups.length === 0 && <li className="ac-empty">No groups yet. Name one above.</li>}
            {groups.map((g) => (
              <li key={g.id}>
                <button
                  type="button"
                  className={`ac-group${g.id === group?.id ? ' is-here' : ''}`}
                  aria-current={g.id === group?.id}
                  onClick={() => openActions(project.id, g.id)}
                >
                  <span className="ac-group-name">{g.name}</span>
                  <span className={`ac-status is-${g.status}`}>{GROUP_STATUS[g.status]}</span>
                  <span className="ac-quiet">{progress(g)}</span>
                </button>
              </li>
            ))}
          </ul>
          {/* Keyed by the item too, so a link to another item of the same group opens that one. */}
          {group && <GroupPane key={`${group.id}:${itemId ?? ''}`} project={project} group={group} agents={givable} itemId={itemId} />}
        </div>
      )}
    </div>
  );
}

export const screen: ScreenDef = {
  id: 'actions',
  label: 'Actions',
  hotkey: '3',
  order: 25,
  Component: Actions,
};
