import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config();

const { Pool } = pg;

// Return DATE columns as plain 'YYYY-MM-DD' strings instead of a Date object,
// so calendar dates aren't shifted by the server's local timezone offset.
pg.types.setTypeParser(1082, (val) => val);

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Hosted databases usually require an encrypted connection: set DATABASE_SSL=true on the host.
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
  connectionTimeoutMillis: 10000, // give up and report an error instead of waiting forever
  keepAlive: true,
});

// A lost connection (e.g. the database restarts) is reported as an 'error' event, and Node stops the whole server when
// nobody listens. The pool opens a new connection for the next query, so logging it is enough.
const logLost = (err) => console.error('Database connection lost:', err.message);
pool.on('error', logLost); // while idle
pool.on('connect', (client) => client.on('error', logLost)); // while in use

export function query(text, params) {
  return pool.query(text, params);
}
