const express = require('express');
const pool = require('../config/db');
const { authenticate, authorize } = require('../middleware/auth');

const router = express.Router();

// Semua route di file ini khusus untuk role 'teacher' (guru) dan 'admin'
router.use(authenticate, authorize('teacher', 'admin'));

/**
 * Mencari mata pelajaran (subject) berdasarkan nama.
 * Jika belum ada, otomatis dibuat baru. Ini supaya guru tidak perlu
 * membuat mata pelajaran secara terpisah sebelum membuat ujian.
 */
async function findOrCreateSubject(conn, subjectName, teacherId) {
  const name = String(subjectName || '').trim();

  if (!name) {
    const error = new Error('Nama mata pelajaran wajib diisi.');
    error.status = 400;
    throw error;
  }

  const [existing] = await conn.query(
    'SELECT id FROM subjects WHERE name = ? LIMIT 1',
    [name]
  );

  if (existing.length > 0) {
    return existing[0].id;
  }

  const [result] = await conn.query(
    'INSERT INTO subjects (name, teacher_id) VALUES (?, ?)',
    [name, teacherId]
  );

  return result.insertId;
}

/**
 * Mencari ujian milik guru ini berdasarkan judul + mata pelajaran.
 * Jika sudah ada, soal baru akan ditambahkan ke ujian yang sama
 * (bukan membuat ujian duplikat setiap kali guru menyimpan soal).
 * Ujian yang sebelumnya nonaktif (karena semua soalnya sempat dihapus)
 * otomatis diaktifkan lagi begitu ada soal baru ditambahkan.
 */
async function findOrCreateExam(conn, { title, subjectId, teacherId, durationMinutes, description }) {
  const [existing] = await conn.query(
    'SELECT id FROM exams WHERE title = ? AND subject_id = ? AND teacher_id = ? LIMIT 1',
    [title, subjectId, teacherId]
  );

  if (existing.length > 0) {
    const examId = existing[0].id;

    // Aktifkan kembali ujian + perbarui deskripsi kalau diisi
    if (description) {
      await conn.query('UPDATE exams SET is_active = 1, description = ? WHERE id = ?', [description, examId]);
    } else {
      await conn.query('UPDATE exams SET is_active = 1 WHERE id = ?', [examId]);
    }

    return examId;
  }

  const [result] = await conn.query(
    `INSERT INTO exams (subject_id, teacher_id, title, description, duration_minutes, is_active)
     VALUES (?, ?, ?, ?, ?, 1)`,
    [subjectId, teacherId, title, description || null, durationMinutes || 60]
  );

  return result.insertId;
}

// Membuat ujian baru sekaligus beberapa soal dalam satu kali simpan
router.post('/exams-with-questions', async (req, res, next) => {
  const conn = await pool.getConnection();

  try {
    const { exam_title, exam_description, subject_name, duration_minutes, questions } = req.body;

    const title = String(exam_title || '').trim();

    if (!title) {
      conn.release();
      return res.status(400).json({ message: 'Nama ujian wajib diisi.' });
    }

    if (!Array.isArray(questions) || questions.length === 0) {
      conn.release();
      return res.status(400).json({ message: 'Minimal harus ada 1 soal.' });
    }

    // Validasi setiap soal sebelum menyimpan apa pun
    for (const [index, q] of questions.entries()) {
      if (!q.question_text || !String(q.question_text).trim()) {
        conn.release();
        return res.status(400).json({ message: `Pertanyaan pada Soal #${index + 1} belum diisi.` });
      }
      if (!q.option_a || !q.option_b) {
        conn.release();
        return res.status(400).json({ message: `Pilihan A dan B pada Soal #${index + 1} wajib diisi.` });
      }
      if (!['A', 'B', 'C', 'D'].includes(q.correct_answer)) {
        conn.release();
        return res.status(400).json({ message: `Kunci jawaban pada Soal #${index + 1} tidak valid.` });
      }
    }

    const teacherId = req.user.id;

    await conn.beginTransaction();

    const subjectId = await findOrCreateSubject(conn, subject_name || title, teacherId);
    const examId = await findOrCreateExam(conn, {
      title,
      subjectId,
      teacherId,
      durationMinutes: Number(duration_minutes) || 60,
      description: String(exam_description || '').trim()
    });

    // Cari urutan soal terakhir di ujian ini supaya soal baru diteruskan, bukan menimpa
    const [[lastOrderRow]] = await conn.query(
      'SELECT COALESCE(MAX(question_order), 0) AS lastOrder FROM questions WHERE exam_id = ?',
      [examId]
    );
    let nextOrder = lastOrderRow.lastOrder + 1;

    for (const q of questions) {
      const [questionResult] = await conn.query(
        `INSERT INTO questions (exam_id, question_text, point, question_order) VALUES (?, ?, ?, ?)`,
        [examId, q.question_text.trim(), Number(q.point) || 1, nextOrder]
      );

      const questionId = questionResult.insertId;

      const options = [
        { label: 'A', text: q.option_a },
        { label: 'B', text: q.option_b },
        { label: 'C', text: q.option_c || '' },
        { label: 'D', text: q.option_d || '' }
      ];

      for (const opt of options) {
        if (!opt.text) continue; // opsi C/D boleh dikosongkan
        await conn.query(
          `INSERT INTO options (question_id, option_label, option_text, is_correct) VALUES (?, ?, ?, ?)`,
          [questionId, opt.label, opt.text, opt.label === q.correct_answer ? 1 : 0]
        );
      }

      nextOrder += 1;
    }

    await conn.commit();
    res.status(201).json({
      message: 'Ujian beserta soal berhasil disimpan.',
      exam_id: examId,
      total_soal_ditambahkan: questions.length
    });
  } catch (error) {
    await conn.rollback();
    next(error);
  } finally {
    conn.release();
  }
});

module.exports = router;
