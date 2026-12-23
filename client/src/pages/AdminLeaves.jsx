import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../api.js';
import { CancelLeave } from '../components/CancelLeave.jsx';
import { RequestTable } from '../components/RequestTable.jsx';

const isOpen = (r) => r.status === 'pending' || r.status === 'approved';

/** Everyone's leave, for admins to change or cancel, even after approval. */
export function AdminLeaves() {
  const { token } = useAuth();
  const [requests, setRequests] = useState(null);
  const [status, setStatus] = useState('open');
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');

  const load = () => api.getAllRequests(token).then(setRequests);

  useEffect(() => {
    load().catch((err) => setError(err.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const shown = useMemo(() => {
    const text = search.trim().toLowerCase();
    return (requests || []).filter(
      (r) =>
        (status === 'all' || (status === 'open' ? isOpen(r) : r.status === status)) &&
        (!text || r.userName.toLowerCase().includes(text))
    );
  }, [requests, status, search]);

  return (
    <div className="page">
      <h2>All leaves</h2>
      <p className="muted-small">
        Changes and cancellations you make here apply at once, even to approved leave, and the employee is told in Slack.
      </p>
      <div className="leaves-filters">
        <input type="search" placeholder="Search by name" aria-label="Search by name" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select className="plain-select" aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="open">Approved and pending</option>
          <option value="approved">Approved</option>
          <option value="pending">Pending</option>
          <option value="rejected">Rejected</option>
          <option value="cancelled">Cancelled</option>
          <option value="all">All</option>
        </select>
      </div>
      {error && <p className="form-error">{error}</p>}
      {!requests && !error && <p className="page-loading">Loading...</p>}
      {requests && (
        <RequestTable
          requests={shown}
          showEmployee
          actions={(r) =>
            isOpen(r) ? (
              <div className="row-actions">
                <Link to={`/request/${r.id}`} state={{ from: '/admin/leaves' }} className="btn-link btn-outline">
                  Edit
                </Link>
                <CancelLeave request={r} onDone={load} />
              </div>
            ) : (
              '-'
            )
          }
        />
      )}
    </div>
  );
}
