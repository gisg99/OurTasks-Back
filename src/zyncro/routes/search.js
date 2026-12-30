/**
 * GET /search?q= — búsqueda global (RF-VIEW-04): tareas por título o clave
 * (`WEB-12`) y proyectos por nombre o clave, respetando permisos (CA-04).
 */

const express = require('express');
const { T, query } = require('../db');
const { asyncHandler } = require('../http/errors');
const { likeEscape } = require('../services/validation');
const { visibleProjectSql } = require('../services/access');
const Tk = require('../services/tasks');

const router = express.Router();
const LIMIT = 10;

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    if (q.length < 2) return res.json({ q, tasks: [], projects: [] });

    const visible = visibleProjectSql('p', '$1', '$2');
    const base = [req.user.id, req.user.role === 'admin'];
    const like = `%${likeEscape(q)}%`;
    const ref = /^([A-Za-z]{2,6})-(\d{1,9})$/.exec(q);

    // Una referencia exacta (WEB-12) va primero; luego coincidencias por título.
    const { rows: taskRows } = await query(
      `SELECT ${Tk.TASK_SELECT}
         FROM ${T.tareas} t JOIN ${T.proyectos} p ON p.id = t.project_id
        WHERE t.deleted_at IS NULL AND ${visible}
          AND (t.title ILIKE $3 OR (p.key = upper($4::text) AND t.number = $5::int))
        ORDER BY (p.key = upper($4::text) AND t.number = $5::int) IS TRUE DESC, (t.status = 'done'), t.updated_at DESC
        LIMIT ${LIMIT}`,
      [...base, like, ref ? ref[1] : null, ref ? Number(ref[2]) : null],
    );
    const { rows: projectRows } = await query(
      `SELECT p.id, p.key, p.name, p.client_name, p.status, p.visibility
         FROM ${T.proyectos} p
        WHERE ${visible} AND (p.name ILIKE $3 OR p.key ILIKE $3 OR p.client_name ILIKE $3)
        ORDER BY (p.status = 'archived'), (upper(p.key) = upper($4::text)) DESC, lower(p.name)
        LIMIT ${LIMIT}`,
      [...base, like, q],
    );

    const today = Tk.todayFrom(req.query.today);
    res.json({
      q,
      tasks: taskRows.map((r) => Tk.serializeTask(r, { today, withDescription: false })),
      projects: projectRows.map((p) => ({
        id: p.id,
        key: p.key,
        name: p.name,
        clientName: p.client_name,
        status: p.status,
        visibility: p.visibility,
      })),
    });
  }),
);

module.exports = router;
