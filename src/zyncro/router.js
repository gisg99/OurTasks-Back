/**
 * Módulo Zyncro — gestor de tareas interno, montado en /api/zyncro.
 *
 * Todo el middleware vive en este router y no en la app global (RNF-INT-03).
 * Requerimientos: "Requerimientos v1 — Gestor de Tareas Interno.md".
 */

const express = require('express');
const { query, T } = require('./db');
const { requestLogger } = require('./http/requestLogger');
const { securityHeaders } = require('./http/securityHeaders');
const { asyncHandler, notFoundHandler, errorHandler } = require('./http/errors');
const { csrfGuard, requireAuth } = require('./http/auth');
const { userRateLimit } = require('./http/rateLimit');

const router = express.Router();

router.use(requestLogger);
router.use(securityHeaders);
router.use(express.json({ limit: '1mb' }));
router.use(csrfGuard);

// RNF-OPS-01
router.get(
  '/health',
  asyncHandler(async (req, res) => {
    let db = 'ok';
    let migraciones = [];
    try {
      const { rows } = await query(`SELECT nombre FROM ${T.migraciones} ORDER BY nombre`);
      migraciones = rows.map((r) => r.nombre);
    } catch (err) {
      db = 'error';
      req.log.error('health_db', { message: err.message });
    }
    res.status(db === 'ok' ? 200 : 503).json({
      status: db === 'ok' ? 'ok' : 'degraded',
      db,
      migraciones,
      timestamp: new Date().toISOString(),
    });
  }),
);

// ── Públicas ─────────────────────────────────────────────────────────
router.use('/auth', require('./routes/auth'));

// ── Con sesión ───────────────────────────────────────────────────────
router.use(requireAuth, userRateLimit());
router.use('/me', require('./routes/me'));
router.use('/users', require('./routes/users'));
const { projectTasks, tasks } = require('./routes/tasks');
const { projectTaskGroups, taskGroups } = require('./routes/taskGroups');
const { projectComments, taskComments, comments } = require('./routes/comments');
const { projectActivity, taskActivity } = require('./routes/activity');
const { projectAttachments, taskAttachments, attachments } = require('./routes/attachments');
router.use('/projects/:id/tasks', projectTasks);
router.use('/projects/:id/task-groups', projectTaskGroups);
router.use('/projects/:id/comments', projectComments);
router.use('/projects/:id/activity', projectActivity);
router.use('/tasks/:id/comments', taskComments);
router.use('/tasks/:id/activity', taskActivity);
router.use('/comments', comments);
router.use('/projects/:id/attachments', projectAttachments);
router.use('/tasks/:id/attachments', taskAttachments);
router.use('/attachments', attachments);
router.use('/projects', require('./routes/projects'));

// Sprints: modelo independiente de proyectos (ver sql/007_sprints.up.sql).
const { sprintTasks, tasks: sprintTaskRoutes } = require('./routes/sprintTasks');
const SC = require('./routes/sprintCollab');
router.use('/sprints/:id/tasks', sprintTasks);
router.use('/sprints/:id/comments', SC.sprintComments);
router.use('/sprints/:id/activity', SC.sprintActivity);
router.use('/sprints/:id/attachments', SC.sprintAttachments);
router.use('/sprint-tasks/:id/comments', SC.taskComments);
router.use('/sprint-tasks/:id/activity', SC.taskActivity);
router.use('/sprint-tasks/:id/attachments', SC.taskAttachments);
router.use('/sprint-comments', SC.comments);
router.use('/sprints', require('./routes/sprints'));
router.use('/sprint-tasks', sprintTaskRoutes);

// Agenda: reuniones (ver sql/008_agenda.up.sql).
const { meetings, meetingComments } = require('./routes/meetings');
router.use('/meetings', meetings);
router.use('/meeting-comments', meetingComments);

router.use('/tasks', tasks);
router.use('/task-groups', taskGroups);
router.use('/search', require('./routes/search'));
router.use('/notes', require('./routes/notes'));
router.use('/mundo', require('./routes/mundo'));

router.use(notFoundHandler);
router.use(errorHandler);

require('./jobs').scheduleJobs();

module.exports = router;
