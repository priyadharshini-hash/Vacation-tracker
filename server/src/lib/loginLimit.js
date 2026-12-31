// Slows down password guessing: after too many wrong passwords for one email, that email has to wait. Counted per email
// rather than per address, because behind the host's proxies many people can share one address. Kept in memory, which is
// enough for a single server. Slack sign-in is not affected.
const MAX_FAILURES = 10;
const WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED = 10000;

const failures = new Map(); // email -> { count, until }

const keyFor = (email) => email.trim().toLowerCase();

export function tooManyFailures(email) {
  const entry = failures.get(keyFor(email));
  return !!entry && entry.until > Date.now() && entry.count >= MAX_FAILURES;
}

export function recordFailure(email) {
  const key = keyFor(email);
  const now = Date.now();
  const entry = failures.get(key);
  if (entry && entry.until > now) {
    entry.count += 1;
    return;
  }
  if (failures.size >= MAX_TRACKED) {
    for (const [k, v] of failures) if (v.until <= now) failures.delete(k);
    if (failures.size >= MAX_TRACKED) failures.delete(failures.keys().next().value);
  }
  failures.set(key, { count: 1, until: now + WINDOW_MS });
}

export function clearFailures(email) {
  failures.delete(keyFor(email));
}
