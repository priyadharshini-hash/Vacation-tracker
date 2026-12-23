import { Fragment } from 'react';

function StatusBadge({ status }) {
  return <span className={`status-badge status-${status}`}>{status}</span>;
}

export function RequestTable({ requests, showEmployee, actions }) {
  if (requests.length === 0) {
    return <p className="empty-state">No requests to show.</p>;
  }

  return (
    <table className="request-table">
      <thead>
        <tr>
          {showEmployee && <th>Employee</th>}
          <th>Leave type</th>
          <th>Start</th>
          <th>End</th>
          <th>Days</th>
          <th>Status</th>
          <th>Reason</th>
          {actions && <th>Actions</th>}
        </tr>
      </thead>
      <tbody>
        {requests.map((r) => (
          <Fragment key={r.id}>
            <tr className={r.balanceWarning ? 'has-warning' : undefined}>
              {showEmployee && <td>{r.userName}</td>}
              <td>{r.leaveTypeName}</td>
              <td>{r.startDate?.slice(0, 10)}</td>
              <td>{r.endDate?.slice(0, 10)}</td>
              <td>{r.daysRequested}</td>
              <td>
                <StatusBadge status={r.status} />
                {r.cancelRequested && <span className="status-note">Asked to cancel</span>}
                {r.approvedStart && (
                  <span className="status-note">
                    Change to approved leave: {r.approvedStart} to {r.approvedEnd}
                  </span>
                )}
              </td>
              <td>{r.reason || '-'}</td>
              {actions && <td>{actions(r)}</td>}
            </tr>
            {r.balanceWarning && (
              <tr className="warning-row">
                <td colSpan={6 + (showEmployee ? 1 : 0) + (actions ? 1 : 0)}>
                  <p className="form-warning">{r.balanceWarning}</p>
                </td>
              </tr>
            )}
          </Fragment>
        ))}
      </tbody>
    </table>
  );
}
