const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('../config/db');
const { authenticate } = require('../middleware/auth');

const router = express.Router();

router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ message: 'Email dan password wajib diisi.' });
    }

   const [rows] = await pool.execute(
  `SELECT
      users.id,
      users.name,
      users.email,
      users.password,
      users.class_name,
      users.is_active,
      users.email_verified,
      roles.name AS role
   FROM users
   JOIN roles ON roles.id = users.role_id
   WHERE users.email = ?
   LIMIT 1`,
  [email]
);

    if (rows.length === 0) {
      return res.status(401).json({ message: 'Email atau password salah.' });
    }

    const user = rows[0];

    if (!user.is_active) {
      return res.status(403).json({ message: 'Akun tidak aktif.' });
    }

    const isPasswordValid = await bcrypt.compare(password, user.password);

    if (!isPasswordValid) {
      return res.status(401).json({ message: 'Email atau password salah.' });
    }

     if (!user.email_verified) {
  return res.status(403).json({
    message: 'Akun Anda masih menunggu verifikasi.'
  });
}

    const token = jwt.sign(
      { id: user.id, role: user.role, name: user.name, email: user.email },
      process.env.JWT_SECRET || 'local_secret',
      { expiresIn: process.env.JWT_EXPIRES_IN || '1d' }
    );

    res.json({
      message: 'Login berhasil.',
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        class_name: user.class_name
      }
    });
  } catch (error) {
    next(error);
  }
});

router.get('/me', authenticate, async (req, res) => {
  res.json({ user: req.user });
});

router.post('/verify-email', async (req, res, next) => {
  try {

    const { email, code } = req.body;

    if (!email || !code) {
      return res.status(400).json({
        message: 'Email dan kode verifikasi wajib diisi.'
      });
    }

    // Cari user berdasarkan email
    const [rows] = await pool.query(
      'SELECT id, verification_token, email_verified FROM users WHERE email = ?',
      [email]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        message: 'Email tidak ditemukan.'
      });
    }

    const user = rows[0];

    // Sudah terverifikasi
    if (user.email_verified) {
      return res.json({
        message: 'Email sudah terverifikasi.'
      });
    }

    // Kode salah
    if (user.verification_token !== code) {
      return res.status(400).json({
        message: 'Kode verifikasi tidak valid.'
      });
    }

    // Update status verifikasi
    await pool.query(
      `UPDATE users
       SET email_verified = 1,
           verification_token = NULL
       WHERE id = ?`,
      [user.id]
    );

    res.json({
      message: 'Email berhasil diverifikasi. Silakan login.'
    });

  } catch (error) {
    next(error);
  }
});

module.exports = router;
