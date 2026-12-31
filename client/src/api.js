const BASE_URL = '/api';

async function request(path, { method = 'GET', body, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  if (res.status === 204) return null;

  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || `Request failed with status ${res.status}`);
  }
  return data;
}

export const api = {
  login: (email, password) => request('/auth/login', { method: 'POST', body: { email, password } }),
  me: (token) => request('/auth/me', { token }),
  getAuthProviders: () => request('/auth/providers'),

  getLeaveTypes: (token) => request('/leave-types', { token }),
  createLeaveType: (token, body) => request('/leave-types', { method: 'POST', body, token }),
  updateLeaveType: (token, id, body) => request(`/leave-types/${id}`, { method: 'PUT', body, token }),
  deleteLeaveType: (token, id) => request(`/leave-types/${id}`, { method: 'DELETE', token }),

  getUsers: (token) => request('/users', { token }),
  createUser: (token, body) => request('/users', { method: 'POST', body, token }),
  updateUser: (token, id, body) => request(`/users/${id}`, { method: 'PUT', body, token }),
  getSlackSync: (token) => request('/users/slack-sync', { token }),
  syncFromSlack: (token) => request('/users/slack-sync', { method: 'POST', token }),
  getBalances: (token, userId) => request(`/users/${userId}/balances`, { token }),
  setBalance: (token, userId, body) => request(`/users/${userId}/balances`, { method: 'PUT', body, token }),

  getTeams: (token) => request('/teams', { token }),
  createTeam: (token, body) => request('/teams', { method: 'POST', body, token }),
  updateTeam: (token, id, body) => request(`/teams/${id}`, { method: 'PUT', body, token }),
  deleteTeam: (token, id) => request(`/teams/${id}`, { method: 'DELETE', token }),

  getMyRequests: (token) => request('/requests/mine', { token }),
  getBalanceWarning: (token, params) => request(`/requests/balance-warning?${new URLSearchParams(params)}`, { token }),
  createRequest: (token, body) => request('/requests', { method: 'POST', body, token }),
  updateRequest: (token, id, body) => request(`/requests/${id}`, { method: 'PUT', body, token }),
  getRequest: (token, id) => request(`/requests/${id}`, { token }),
  getAllRequests: (token) => request('/requests/all', { token }),
  cancelRequest: (token, id) => request(`/requests/${id}/cancel`, { method: 'PUT', body: {}, token }),
  decideCancellation: (token, id, accept) =>
    request(`/requests/${id}/decide-cancellation`, { method: 'PUT', body: { accept }, token }),
  getTeamRequests: (token) => request('/requests/team', { token }),
  decideRequest: (token, id, status) => request(`/requests/${id}/decide`, { method: 'PUT', body: { status }, token }),
  // department / locations: a string or an array of strings (multi-select filters)
  getCalendar: (token, start, end, department, locations) => {
    const qs = new URLSearchParams({ start, end });
    [].concat(department || []).forEach((d) => qs.append('department', d));
    [].concat(locations || []).forEach((l) => qs.append('location', l));
    return request(`/requests/calendar?${qs}`, { token });
  },
  getCalendarToken: (token) => request('/calendar/token', { token }),
  regenerateCalendarToken: (token) => request('/calendar/token/regenerate', { method: 'POST', token }),
  getLocations: (token) => request('/meta/locations', { token }),

  getDepartments: (token) => request('/meta/departments', { token }),
  getHeadcount: (token, department) =>
    request(`/meta/headcount${department ? `?department=${encodeURIComponent(department)}` : ''}`, { token }),

  getHolidays: (token, year) => request(`/holidays?year=${year}`, { token }),
  createHoliday: (token, body) => request('/holidays', { method: 'POST', body, token }),
  updateHoliday: (token, id, body) => request(`/holidays/${id}`, { method: 'PUT', body, token }),
  deleteHoliday: (token, id) => request(`/holidays/${id}`, { method: 'DELETE', token }),
};
