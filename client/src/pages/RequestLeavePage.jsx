import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../api.js';

export function RequestLeavePage() {
  const { token } = useAuth();
  const navigate = useNavigate();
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
    Promise.all([api.getLeaveTypes(token), editId ? api.getMyRequests(token) : null])
      .then(([types, mine]) => {
        setLeaveTypes(types);
        const existing = mine?.find((r) => String(r.id) === String(editId));
        if (editId && !existing) {
          setError('That request was not found.');
          return;
        }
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
      navigate('/');
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="page">
      <div className="panel">
        <h2 className="panel-title">{editId ? 'Change Leave Request' : 'Request Leave'}</h2>
        {editing && editing.status !== 'pending' && (
          <p className="form-note">
            This request is <strong>{editing.status}</strong>. Saving your changes sends it back to your approvers to
            approve again{editing.status === 'approved' ? ', and its days are returned to your balance until then' : ''}.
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
              <strong>You don&rsquo;t have enough days left.</strong> {warning} You can still send it, and your approver
              will see this warning too.
            </p>
          )}
          <div className="row-actions">
            <button type="button" className="secondary-outline" onClick={() => navigate('/')}>
              Cancel
            </button>
            <button type="button" className="secondary" onClick={reset}>
              Reset
            </button>
            <button type="submit" disabled={submitting || (editId && !editing)}>
              {submitting ? 'Saving...' : editId ? (warning ? 'Save anyway' : 'Save changes') : warning ? 'Request anyway' : 'Request Leave'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
