import { useEffect, useMemo, useState } from 'react';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../api.js';

const PenIcon = () => (
  <svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <path d="M13.5 3.5l3 3L7 16H4v-3l9.5-9.5z" strokeLinejoin="round" />
    <path d="M12 5l3 3" />
  </svg>
);

const TrashIcon = () => (
  <svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <path d="M4 6h12M8 6V4h4v2M6 6l.7 10h6.6L14 6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/** Searchable list of people with checkboxes. `note(user)` adds a short grey remark next to a name. */
function PeoplePicker({ label, hint, users, selected, onChange, note }) {
  const [query, setQuery] = useState('');
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q ? users.filter((u) => `${u.name} ${u.email}`.toLowerCase().includes(q)) : users;
    // Chosen people first, so the current selection is easy to review.
    return [...list].sort((a, b) => Number(selected.has(b.id)) - Number(selected.has(a.id)) || a.name.localeCompare(b.name));
  }, [users, query, selected]);

  function toggle(id) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  }

  return (
    <div className="field">
      <span>
        {label} <span className="picker-count">{selected.size} selected</span>
      </span>
      {hint && <small className="field-hint">{hint}</small>}
      <input type="search" placeholder="Search people" aria-label={`Search ${label.toLowerCase()}`} value={query} onChange={(e) => setQuery(e.target.value)} />
      <div className="people-picker" role="group" aria-label={label}>
        {visible.map((u) => (
          <label key={u.id} className="people-option">
            <input type="checkbox" checked={selected.has(u.id)} onChange={() => toggle(u.id)} />
            <span className="people-name">{u.name}</span>
            {note && note(u) && <span className="people-note">{note(u)}</span>}
          </label>
        ))}
        {visible.length === 0 && <p className="muted-small">No one matches "{query}".</p>}
      </div>
    </div>
  );
}

function TeamDialog({ team, users, onClose, onDone }) {
  const { token } = useAuth();
  const isNew = !team;
  const [name, setName] = useState(team?.name ?? '');
  const [approvers, setApprovers] = useState(() => new Set((team?.approvers || []).map((a) => a.id)));
  const [members, setMembers] = useState(() => new Set((team?.members || []).map((m) => m.id)));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function submit(e) {
    e.preventDefault();
    setError('');
    if (!name.trim()) return setError('Enter a team name.');
    if (approvers.size === 0) return setError('Choose at least one approver.');
    setSaving(true);
    const body = { name: name.trim(), approverIds: [...approvers], memberIds: [...members] };
    try {
      if (isNew) await api.createTeam(token, body);
      else await api.updateTeam(token, team.id, body);
      await onDone(isNew ? `Team ${body.name} was created.` : `Saved changes to ${body.name}.`);
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  }

  const otherTeam = (u) => (u.teamId && u.teamId !== team?.id ? `now in ${u.teamName}` : '');

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="modal modal-wide" role="dialog" aria-modal="true" aria-label={isNew ? 'Create team' : 'Edit team'} onSubmit={submit}>
        <div className="modal-head">
          <h3>{isNew ? 'Create team' : `Edit ${team.name}`}</h3>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        {error && <p className="form-error">{error}</p>}

        <label className="field">
          Team name
          <input id="team-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Engineering" autoFocus />
        </label>

        <div className="dialog-grid">
          <PeoplePicker
            label="Approvers"
            hint="They approve or reject this team's leave. Anyone can be an approver."
            users={users}
            selected={approvers}
            onChange={setApprovers}
          />
          <PeoplePicker
            label="Members"
            hint="A person is in one team; adding them here moves them from their current team."
            users={users}
            selected={members}
            onChange={setMembers}
            note={otherTeam}
          />
        </div>

        <div className="modal-actions modal-actions-end">
          <button type="button" className="secondary-outline" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={saving}>
            {saving ? 'Saving...' : isNew ? 'Create team' : 'Save changes'}
          </button>
        </div>
      </form>
    </div>
  );
}

function names(list, max = 3) {
  if (list.length === 0) return '-';
  const shown = list.slice(0, max).map((p) => p.name).join(', ');
  return list.length > max ? `${shown} +${list.length - max} more` : shown;
}

export function AdminTeams() {
  const { token } = useAuth();
  const [teams, setTeams] = useState([]);
  const [users, setUsers] = useState([]);
  const [dialog, setDialog] = useState(null); // null | { team: object | null }
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  async function load() {
    const [teamList, userList] = await Promise.all([api.getTeams(token), api.getUsers(token)]);
    setTeams(teamList);
    setUsers(userList);
    setLoading(false);
  }

  useEffect(() => {
    load().catch((err) => {
      setError(err.message);
      setLoading(false);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleDone(message) {
    await load();
    setDialog(null);
    setNotice(message);
  }

  async function remove(team) {
    if (!window.confirm(`Delete the team ${team.name}? Its ${team.members.length} member(s) stay in the tracker without a team.`)) return;
    setNotice('');
    setError('');
    try {
      await api.deleteTeam(token, team.id);
      await load();
      setNotice(`Team ${team.name} was deleted.`);
    } catch (err) {
      setError(err.message);
    }
  }

  if (loading) return <p className="page-loading">Loading...</p>;

  const withoutTeam = users.filter((u) => !u.teamId).length;

  return (
    <div className="page">
      <div className="panel-header">
        <h2 className="panel-title">Teams</h2>
        <button
          onClick={() => {
            setNotice('');
            setDialog({ team: null });
          }}
        >
          + Create team
        </button>
      </div>
      <p className="muted-small">
        A team's approvers decide its members' leave requests, alongside each person's manager. {withoutTeam} of {users.length} people have no team yet.
      </p>

      {error && <p className="form-error">{error}</p>}
      {notice && <p className="form-success">{notice}</p>}

      <div className="table-scroll">
        <table className="request-table users-table">
          <thead>
            <tr>
              <th>Team</th>
              <th>Approvers</th>
              <th>Members</th>
              <th className="lt-actions-col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {teams.map((t) => (
              <tr key={t.id}>
                <td>
                  <div className="user-name">{t.name}</div>
                </td>
                <td>{names(t.approvers)}</td>
                <td>
                  <span className="team-count">{t.members.length}</span> {names(t.members, 2)}
                </td>
                <td className="lt-actions-col">
                  <button
                    className="icon-btn"
                    title="Edit"
                    aria-label={`Edit ${t.name}`}
                    onClick={() => {
                      setNotice('');
                      setDialog({ team: t });
                    }}
                  >
                    <PenIcon />
                  </button>
                  <button className="icon-btn danger" title="Delete" aria-label={`Delete ${t.name}`} onClick={() => remove(t)}>
                    <TrashIcon />
                  </button>
                </td>
              </tr>
            ))}
            {teams.length === 0 && (
              <tr>
                <td colSpan={4} className="empty-row">
                  No teams yet. Create one to choose who approves its leave.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {dialog && <TeamDialog key={dialog.team?.id ?? 'new'} team={dialog.team} users={users} onClose={() => setDialog(null)} onDone={handleDone} />}
    </div>
  );
}
