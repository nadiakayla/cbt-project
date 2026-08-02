const mysql = require('mysql2/promise');

const useSsl = String(process.env.DB_SSL || '').toLowerCase() === 'true';

const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USERNAME || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_DATABASE || 'cbt_db',
  waitForConnections: true,
  connectionLimit: 3,
  queueLimit: 0,
  timezone: '+07:00',
  ssl: useSsl ? { rejectUnauthorized: false, minVersion: 'TLSv1.2' } : undefined
});

module.exports = pool;
