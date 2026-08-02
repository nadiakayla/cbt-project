const bcrypt = require('bcryptjs');
const express = require('express');
const pool = require('../config/db');
const { authenticate, authorize } = require('../middleware/auth');

const router = express.Router();

router.get('/summary', authenticate, authorize('admin', 'teacher'), async (req, res, next) => {
  try {
    const [[userCount]] = await pool.query('SELECT COUNT(*) AS total_users FROM users');
    const [[examCount]] = await pool.query('SELECT COUNT(*) AS total_exams FROM exams');
    const [[attemptCount]] = await pool.query('SELECT COUNT(*) AS total_attempts FROM exam_attempts');

    res.json({
      total_users: userCount.total_users,
      total_exams: examCount.total_exams,
      total_attempts: attemptCount.total_attempts
    });
  } catch (error) {
    next(error);
  }
});

router.get('/users', authenticate, authorize('admin'), async (req, res, next) => {
  try {
    const [rows] = await pool.execute(
      `SELECT users.id, users.name, users.email, users.class_name, users.is_active, roles.name AS role
       FROM users
       JOIN roles ON roles.id = users.role_id
       ORDER BY users.id ASC`
    );

    res.json({ users: rows });
  } catch (error) {
    next(error);
  }
});

router.get('/exams', authenticate, authorize('admin', 'teacher'), async (req, res, next) => {
  try {
    const isTeacher = req.user.role === 'teacher';

    const [rows] = await pool.execute(
      `SELECT exams.id, exams.title, exams.description, exams.duration_minutes, exams.is_active,
              subjects.name AS subject_name, users.name AS teacher_name
       FROM exams
       JOIN subjects ON subjects.id = exams.subject_id
       JOIN users ON users.id = exams.teacher_id
       ${isTeacher ? 'WHERE exams.teacher_id = ?' : ''}
       ORDER BY exams.id DESC`,
      isTeacher ? [req.user.id] : []
    );

    res.json({ exams: rows });
  } catch (error) {
    next(error);
  }
});

// Hapus 1 ujian sekaligus seluruh soal, pilihan jawaban, dan riwayat pengerjaannya.
// PERINGATAN: berbeda dari hapus soal satuan, ini permanen dan ikut menghapus
// nilai/riwayat siswa yang sudah mengerjakan ujian ini.
router.delete('/exams/:id', authenticate, authorize('admin', 'teacher'), async (req, res, next) => {
  try {
    const examId = req.params.id;

    const [examRows] = await pool.query('SELECT teacher_id FROM exams WHERE id = ? LIMIT 1', [examId]);

    if (examRows.length === 0) {
      return res.status(404).json({ message: 'Ujian tidak ditemukan.' });
    }

    if (req.user.role === 'teacher' && examRows[0].teacher_id !== req.user.id) {
      return res.status(403).json({ message: 'Anda tidak memiliki akses ke ujian ini.' });
    }

    // Foreign key di database sudah diatur ON DELETE CASCADE, jadi menghapus baris
    // exams otomatis ikut menghapus questions, options, exam_attempts, dan student_answers terkait.
    const [result] = await pool.query('DELETE FROM exams WHERE id = ?', [examId]);

    if (result.affectedRows === 0) {
      return res.status(404).json({ message: 'Ujian tidak ditemukan.' });
    }

    res.json({ message: 'Ujian beserta seluruh soal dan riwayat pengerjaannya berhasil dihapus.' });
  } catch (error) {
    next(error);
  }
});

router.get('/questions', authenticate, authorize('admin', 'teacher'), async (req, res, next) => {
  try {
    // Guru hanya melihat soal miliknya sendiri, admin melihat semua soal
    const isTeacher = req.user.role === 'teacher';

    const [rows] = await pool.query(
      `
      SELECT
        q.id,
        q.exam_id,
        q.question_text,
        q.point,
        q.question_order,
        e.title AS exam_title,
        e.teacher_id,
        (SELECT option_label FROM options WHERE question_id = q.id AND is_correct = 1 LIMIT 1) AS correct_answer
      FROM questions q
      JOIN exams e ON e.id = q.exam_id
      ${isTeacher ? 'WHERE e.teacher_id = ?' : ''}
      ORDER BY q.question_order ASC, q.id ASC
    `,
      isTeacher ? [req.user.id] : []
    );

    res.json({ questions: rows });
  } catch (err) {
    next(err);
  }
});

// Ambil detail 1 soal beserta semua pilihan jawabannya (dipakai untuk mengisi form saat Edit)
router.get('/questions/:id', authenticate, authorize('admin', 'teacher'), async (req, res, next) => {
  try {
    const id = req.params.id;

    const [questionRows] = await pool.query(
      `SELECT q.id, q.exam_id, q.question_text, q.point, q.question_order, e.teacher_id
       FROM questions q
       JOIN exams e ON e.id = q.exam_id
       WHERE q.id = ?
       LIMIT 1`,
      [id]
    );

    if (questionRows.length === 0) {
      return res.status(404).json({ message: 'Soal tidak ditemukan.' });
    }

    const question = questionRows[0];

    // Guru hanya boleh membuka soal miliknya sendiri
    if (req.user.role === 'teacher' && question.teacher_id !== req.user.id) {
      return res.status(403).json({ message: 'Anda tidak memiliki akses ke soal ini.' });
    }

    const [optionRows] = await pool.query(
      `SELECT option_label, option_text, is_correct FROM options WHERE question_id = ? ORDER BY option_label ASC`,
      [id]
    );

    res.json({ question: { ...question, options: optionRows } });
  } catch (err) {
    next(err);
  }
});

router.post('/questions', authenticate, authorize('admin', 'teacher'), async (req, res, next) => {
  const conn = await pool.getConnection();

  try {
    const { exam_id, question_text, point, question_order, options, correct } = req.body;

    if (!exam_id || !question_text || !options || options.length === 0) {
      conn.release();
      return res.status(400).json({ message: 'Data soal belum lengkap.' });
    }

    // Guru hanya boleh menambah soal ke ujian miliknya sendiri
    if (req.user.role === 'teacher') {
      const [examRows] = await conn.query('SELECT teacher_id FROM exams WHERE id = ? LIMIT 1', [exam_id]);
      if (examRows.length === 0) {
        conn.release();
        return res.status(404).json({ message: 'Ujian tidak ditemukan.' });
      }
      if (examRows[0].teacher_id !== req.user.id) {
        conn.release();
        return res.status(403).json({ message: 'Anda tidak memiliki akses ke ujian ini.' });
      }
    }

    await conn.beginTransaction();

    const [result] = await conn.query(
      `INSERT INTO questions (exam_id,question_text,point,question_order) VALUES(?,?,?,?)`,
      [exam_id, question_text, point, question_order]
    );

    const questionId = result.insertId;

    for (const item of options) {
      await conn.query(
        `INSERT INTO options (question_id,option_label,option_text,is_correct) VALUES(?,?,?,?)`,
        [questionId, item.label, item.text, item.label === correct ? 1 : 0]
      );
    }

    // Pastikan ujian aktif lagi (jaga-jaga kalau sebelumnya sempat nonaktif karena tidak ada soal)
    await conn.query('UPDATE exams SET is_active = 1 WHERE id = ?', [exam_id]);

    await conn.commit();
    res.json({ message: "Soal berhasil ditambahkan" });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
});

router.put('/questions/:id', authenticate, authorize('admin', 'teacher'), async (req, res, next) => {
  const conn = await pool.getConnection();

  try {
    const id = req.params.id;
    const { exam_id, question_text, point, question_order, options, correct } = req.body;

    if (!exam_id || !question_text || !options || options.length === 0) {
      conn.release();
      return res.status(400).json({ message: 'Data soal belum lengkap.' });
    }

    // Guru hanya boleh mengubah soal miliknya sendiri
    if (req.user.role === 'teacher') {
      const [ownerRows] = await conn.query(
        `SELECT e.teacher_id FROM questions q JOIN exams e ON e.id = q.exam_id WHERE q.id = ? LIMIT 1`,
        [id]
      );
      if (ownerRows.length === 0) {
        conn.release();
        return res.status(404).json({ message: 'Soal tidak ditemukan.' });
      }
      if (ownerRows[0].teacher_id !== req.user.id) {
        conn.release();
        return res.status(403).json({ message: 'Anda tidak memiliki akses ke soal ini.' });
      }
    }

    await conn.beginTransaction();

    await conn.query(
      `UPDATE questions SET exam_id=?, question_text=?, point=?, question_order=? WHERE id=?`,
      [exam_id, question_text, point, question_order, id]
    );

    await conn.query(`DELETE FROM options WHERE question_id=?`, [id]);

    for (const item of options) {
      await conn.query(
        `INSERT INTO options (question_id,option_label,option_text,is_correct) VALUES(?,?,?,?)`,
        [id, item.label, item.text, item.label === correct ? 1 : 0]
      );
    }

    await conn.commit();
    res.json({ message: "Soal berhasil diupdate" });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
});

router.delete('/questions/:id', authenticate, authorize('admin', 'teacher'), async (req, res, next) => {
  const conn = await pool.getConnection();

  try {
    const id = req.params.id;

    const [ownerRows] = await conn.query(
      `SELECT q.exam_id, e.teacher_id FROM questions q JOIN exams e ON e.id = q.exam_id WHERE q.id = ? LIMIT 1`,
      [id]
    );

    if (ownerRows.length === 0) {
      conn.release();
      return res.status(404).json({ message: 'Soal tidak ditemukan.' });
    }

    // Guru hanya boleh menghapus soal miliknya sendiri
    if (req.user.role === 'teacher' && ownerRows[0].teacher_id !== req.user.id) {
      conn.release();
      return res.status(403).json({ message: 'Anda tidak memiliki akses ke soal ini.' });
    }

    const examId = ownerRows[0].exam_id;

    await conn.beginTransaction();

    await conn.query("DELETE FROM options WHERE question_id=?", [id]);
    await conn.query("DELETE FROM questions WHERE id=?", [id]);

    // Kalau ujian ini sudah tidak punya soal sama sekali, nonaktifkan otomatis
    // supaya tidak lagi muncul di daftar ujian siswa. Nilai/riwayat pengerjaan
    // sebelumnya tetap aman tersimpan (tidak ikut terhapus).
    const [[remaining]] = await conn.query(
      'SELECT COUNT(*) AS total FROM questions WHERE exam_id = ?',
      [examId]
    );

    let examDeactivated = false;
    if (remaining.total === 0) {
      await conn.query('UPDATE exams SET is_active = 0 WHERE id = ?', [examId]);
      examDeactivated = true;
    }

    await conn.commit();
    res.json({
      message: examDeactivated
        ? 'Soal berhasil dihapus. Karena ujian ini sudah tidak memiliki soal, ujian otomatis dinonaktifkan dan tidak akan muncul lagi di daftar siswa.'
        : 'Soal berhasil dihapus',
      exam_deactivated: examDeactivated
    });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
});

router.post('/users', authenticate, authorize('admin'), async (req, res, next) => {
  try {
    const { name, email, password, role = 'student', class_name = '' } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({ message: 'Data wajib diisi' });
    }

    const [[r]] = await pool.query('SELECT id FROM roles WHERE name = ?', [role]);
    if (!r) return res.status(400).json({ message: 'Role tidak valid' });

    const [existing] = await pool.query('SELECT id FROM users WHERE email = ?', [email]);
    if (existing.length > 0) return res.status(400).json({ message: 'Email sudah digunakan' });

    const hash = await bcrypt.hash(password, 10);
    const verificationToken = Math.floor(100000 + Math.random() * 900000).toString();

    await pool.query(
      `INSERT INTO users (name, email, password, role_id, class_name, is_active, email_verified, verification_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [name, email, hash, r.id, class_name, 1, 0, verificationToken]
    );

    res.json({ message: 'User berhasil ditambahkan.', verificationCode: verificationToken });
  } catch (error) {
    next(error);
  }
});

router.delete('/users/:id', authenticate, authorize('admin'), async (req, res, next) => {
  try {
    const userId = req.params.id;

    // Cek keamanan agar admin tidak menghapus diri sendiri
    if (req.user && req.user.id == userId) {
      return res.status(400).json({ message: 'Anda tidak dapat menghapus akun sendiri.' });
    }

    const [result] = await pool.query('DELETE FROM users WHERE id = ?', [userId]);

    if (result.affectedRows === 0) {
      return res.status(404).json({ message: 'User tidak ditemukan.' });
    }

    res.json({ message: 'User berhasil dihapus.' });
  } catch (error) {
    next(error);
  }
});

module.exports = router;