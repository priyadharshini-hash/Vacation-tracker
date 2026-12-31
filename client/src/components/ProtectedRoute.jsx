import { Navigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';

// `roles`: allowed roles. `allow(user)`: an extra way in (e.g. team approvers, whatever their role).
export function ProtectedRoute({ roles, allow, children }) {
  const { user, token, loading } = useAuth();

  if (loading) return <p className="page-loading">Loading...</p>;
  if (!token || !user) return <Navigate to="/login" replace />;
  if (roles && !roles.includes(user.role) && !(allow && allow(user))) return <Navigate to="/" replace />;

  return children;
}
