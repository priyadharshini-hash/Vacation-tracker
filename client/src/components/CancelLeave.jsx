import { useState } from 'react';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../api.js';

/**
 * Cancel a pending or approved leave, after a second click to confirm. An admin cancels at once; an employee cancels
 * what isn't approved yet, takes back a change to approved leave, or asks for approved leave to be cancelled.
 */
export function CancelLeave({ request, onDone }) {
  const { token, user } = useAuth();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const admin = user.role === 'admin';
  if (!admin && request.cancelRequested) return <span className="muted-small">Waiting for your approver to agree to cancel</span>;

  let label = 'Cancel leave';
  if (!admin && request.status === 'approved') label = 'Ask to cancel';
  if (!admin && request.approvedStart) label = 'Withdraw change';

  async function cancel() {
    setBusy(true);
    setError('');
    try {
      await api.cancelRequest(token, request.id);
      await onDone();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  return (
    <>
      {confirming ? (
        <>
          <button type="button" className="secondary" disabled={busy} onClick={cancel}>
            {busy ? 'Working...' : `Yes, ${label.toLowerCase()}`}
          </button>
          <button type="button" className="secondary-outline" disabled={busy} onClick={() => setConfirming(false)}>
            No
          </button>
        </>
      ) : (
        <button type="button" className="secondary" onClick={() => setConfirming(true)}>
          {label}
        </button>
      )}
      {error && <span className="form-error">{error}</span>}
    </>
  );
}
