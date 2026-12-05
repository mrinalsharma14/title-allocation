const express = require('express');
const { auth, authorize, requireAdmin } = require('../middleware/auth');
const { accessibleCohorts, resolveCohort } = require('../middleware/scope');
const Module = require('../models/Module');
const Cohort = require('../models/Cohort');
const User = require('../models/User');
const Title = require('../models/Title');
const Preference = require('../models/Preference');
const Allocation = require('../models/Allocation');
const SecondMarker = require('../models/SecondMarker');
const SystemSettings = require('../models/SystemSettings');

const router = express.Router();

/**
 * Cohorts. Only the SYSTEM ADMINISTRATOR creates, renames, archives and deletes cohorts.
 * Every user can list the cohorts they themselves may work in (used by the cohort selector).
 */

router.get('/', auth, async (req, res) => {
  try {
    const cohorts = await accessibleCohorts(req.user);
    const modules = await Module.getByIds([...new Set(cohorts.map((c) => c.moduleId.toString()))]);
    const byId = new Map(modules.map((m) => [m._id.toString(), m]));
    res.json(cohorts.map((c) => {
      const m = byId.get(c.moduleId.toString());
      return { ...c, module: m ? { _id: m._id, code: m.code, name: m.name } : null };
    }));
  } catch (error) {
    res.status(500).json({ message: 'Error fetching cohorts' });
  }
});

router.post('/', auth, requireAdmin(), async (req, res) => {
  try {
    const mod = await Module.findById(req.body.moduleId);
    if (!mod) return res.status(400).json({ message: 'Module not found' });
    const created = await Cohort.create({ moduleId: mod._id, name: req.body.name, academicYear: req.body.academicYear });
    res.status(201).json(created);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

router.put('/:id', auth, requireAdmin(), async (req, res) => {
  try {
    const cohort = await Cohort.findById(req.params.id);
    if (!cohort) return res.status(404).json({ message: 'Cohort not found' });
    await Cohort.update(req.params.id, { name: req.body.name, academicYear: req.body.academicYear, status: req.body.status });
    // Archiving a cohort also switches its students' logins off (their records stay as history);
    // re-activating it switches them back on.
    if (req.body.status && req.body.status !== cohort.status) {
      await User.setStudentsDisabled(cohort._id, req.body.status === 'archived');
    }
    res.json({ message: 'Cohort updated', cohort: await Cohort.findById(req.params.id) });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// Counts for one cohort (system administrator or the module administrator of its module)
router.get('/:id/summary', auth, authorize('admin'), (req, res, next) => { req.cohortIdOverride = req.params.id; next(); }, resolveCohort(), async (req, res) => {
  try {
    const cohortId = req.cohortId;
    const [students, supervisors, titles, prefs, allocations, secondMarkers, settings] = await Promise.all([
      User.getStudentsInCohort(cohortId),
      User.getSupervisorsInCohort(cohortId),
      Title.getAll(cohortId),
      Preference.getAll(cohortId),
      Allocation.getAll(cohortId),
      SecondMarker.getByCohort(cohortId),
      SystemSettings.getSettings(cohortId)
    ]);
    res.json({
      cohort: req.cohort,
      students: students.length,
      supervisors: supervisors.length,
      totalCapacity: supervisors.reduce((n, s) => n + (s.capacity || 0), 0),
      titles: { total: titles.length, approved: titles.filter((t) => t.status === 'approved').length, pending: titles.filter((t) => t.status === 'pending').length },
      preferencesSubmitted: prefs.length,
      allocations: allocations.length,
      secondMarkers: secondMarkers.length,
      allocationCompleted: settings.allocationCompleted || false,
      allocationPublished: settings.allocationPublished || false
    });
  } catch (error) {
    res.status(500).json({ message: 'Error fetching cohort summary' });
  }
});

// Only empty cohorts can be deleted - otherwise archive it
router.delete('/:id', auth, requireAdmin(), async (req, res) => {
  try {
    const cohort = await Cohort.findById(req.params.id);
    if (!cohort) return res.status(404).json({ message: 'Cohort not found' });
    const [students, supervisors, titles, allocations] = await Promise.all([
      User.getStudentsInCohort(cohort._id),
      User.getSupervisorsInCohort(cohort._id),
      Title.getAll(cohort._id),
      Allocation.getAll(cohort._id)
    ]);
    if (students.length + supervisors.length + titles.length + allocations.length > 0) {
      return res.status(400).json({ message: 'This cohort still has users, titles or allocations. Archive it instead of deleting it.' });
    }
    await Cohort.delete(cohort._id);
    res.json({ message: 'Cohort deleted' });
  } catch (error) {
    res.status(500).json({ message: 'Error deleting cohort' });
  }
});

module.exports = router;
