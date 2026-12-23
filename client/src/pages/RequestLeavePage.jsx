import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../api.js';
import { CancelLeave } from '../components/CancelLeave.jsx';

export function RequestLeavePage() {
  const { token, user } = useAuth();
  const navigate = useNavigate();
  const back = useLocation().state?.from || '/'; // the page that opened this one
  const { id: editId } = useParams();
  const [editing, setEditing] = useState(null); // the request being changed, when the address is /request/:id
  const [leaveTypes, setLeaveTypes] = useState([]);
  const [leaveTypeId, setLeaveTypeId] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [reason, setReason] = useState('');
  const [warning, setWarning] = useState(''); // the chosen dates go over the balance; the request can still be sent
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    Promise.all([api.getLeaveTypes(token), editId ? api.getRequest(token, editId) : null])
      .then(([types, existing]) => {
        setLeaveTypes(types);
        if (existing) {
          setEditing(existing);
          setLeaveTypeId(existing.leaveTypeId);
          setStartDate(existing.startDate.slice(0, 10));
          setEndDate(existing.endDate.slice(0, 10));
          setReason(existing.reason || '');
        } else {
          setLeaveTypeId(types[0]?.id ?? '');
        }
      })
      .catch((err) => setError(err.message));
  }, [token, editId]);

  useEffect(() => {
    setWarning('');
    if (!leaveTypeId || !startDate || !endDate || (editId && !editing)) return undefined;
    let current = true; // ignore an answer about dates that have since changed
    const params = { leaveTypeId, startDate, endDate, ...(editing && { requestId: editing.id }) };
    api
      .getBalanceWarning(token, params)
      .then((r) => current && setWarning(r.warning || ''))
      .catch(() => {}); // only a hint: the approver is warned either way
    return () => {
      current = false;
    };
  }, [token, leaveTypeId, startDate, endDate, editId, editing]);

  function reset() {
    setStartDate(editing ? editing.startDate.slice(0, 10) : '');
    setEndDate(editing ? editing.endDate.slice(0, 10) : '');
    setReason(editing ? editing.reason || '' : '');
    if (editing) setLeaveTypeId(editing.leaveTypeId);
    setError('');
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    if (!leaveTypeId || !startDate || !endDate) {
      setError('Leave type and both dates are required.');
      return;
    }
    setSubmitting(true);
    try {
      const body = { leaveTypeId: Number(leaveTypeId), startDate, endDate, reason };
      if (editing) await api.updateRequest(token, editing.id, body);
      else await api.createRequest(token, body);
      navigate(back);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  const others = editing && editing.userId !== user.id; // an admin changing someone else's leave
  const appliesAtOnce = user.role === 'admin' && editing?.status === 'approved';
  const cancelled = editing?.status === 'cancelled';

  return (
    <div className="page">
      <div className="panel">
        <h2 className="panel-title">{editId ? `Change ${others ? `${editing.userName}’s Leave` : 'Leave Request'}` : 'Request Leave'}</h2>
        {cancelled && <p className="form-note">This leave was cancelled. Please make a new request instead.</p>}
        {appliesAtOnce && (
          <p className="form-note">
            This leave is <strong>approved</strong>. As an admin, your changes apply at once and it stays approved.
            {others && ` ${editing.userName} will be told in Slack.`}
          </p>
        )}
        {editing?.approvedStart && (
          <p className="form-note">
            This is a change to leave approved for {editing.approvedStart} to {editing.approvedEnd}. If the change is
            rejected or withdrawn, that leave stands.
          </p>
        )}
        {editing && !appliesAtOnce && !cancelled && editing.status !== 'pending' && (
          <p className="form-note">
            This request is <strong>{editing.status}</strong>. Saving your changes sends it to the approvers to approve
            again{editing.status === 'approved' ? '. If they reject the change, your leave stays as it is now' : ''}.
          </p>
        )}
        {error && <p className="form-error">{error}</p>}
        <form className="request-leave-form" onSubmit={handleSubmit}>
          <label>
            <span className="required-label">Leave Type</span>
            <select value={leaveTypeId} onChange={(e) => setLeaveTypeId(e.target.value)}>
              {leaveTypes.map((lt) => (
                <option key={lt.id} value={lt.id}>
                  {lt.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="required-label">Start and End Date</span>
            <span className="date-range-row">
              <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
              <span className="date-range-arrow">&#8594;</span>
              <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
            </span>
          </label>
          <label>
            Reason
            <textarea rows="3" value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          {warning && (
            <p className="form-warning" role="status">
              <strong>{others ? 'Not enough days left.' : 'You don\u2019t have enough days left.'}</strong> {warning}{' '}
              {appliesAtOnce ? 'You can still save it.' : 'You can still send it, and the approver will see this warning too.'}
            </p>
          )}
          <div className="row-actions">
            <button type="button" className="secondary-outline" onClick={() => navigate(back)}>
              {editId ? 'Back' : 'Cancel'}
            </button>
            <button type="button" className="secondary" onClick={reset}>
              Reset
            </button>
            <button type="submit" disabled={submitting || cancelled || (editId && !editing)}>
              {submitting ? 'Saving...' : editId ? (warning ? 'Save anyway' : 'Save changes') : warning ? 'Request anyway' : 'Request Leave'}
            </button>
          </div>
        </form>
        {editing && (editing.status === 'pending' || editing.status === 'approved') && (
          <div className="cancel-leave">
            <div>
              <strong>Don&rsquo;t need this leave?</strong>
              <div className="muted-small">
                {user.role === 'admin' || (editing.status === 'pending' && !editing.approvedStart)
                  ? 'It is cancelled at once.'
                  : editing.approvedStart
                    ? 'Withdraw the change first. After that you can ask to cancel the approved leave.'
                    : 'Your approver has to agree. The leave stands until they do.'}
              </div>
            </div>
            <div className="row-actions">
              <CancelLeave request={editing} onDone={() => navigate(back)} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
