const express = require('express');
const { auth, authorize, requireAdmin } = require('../middleware/auth');
const { accessibleCohorts } = require('../middleware/scope');
const Module = require('../models/Module');
const Cohort = require('../models/Cohort');
const User = require('../models/User');

const router = express.Router();

/**
 * Modules.  Only the SYSTEM ADMINISTRATOR creates modules and decides which module
 * administrators look after which module. A module administrator can only see the modules
 * assigned to them.
 */

// List modules the caller may see (with how many cohorts each has)
router.get('/', auth, authorize('admin'), async (req, res) => {
  try {
    const modules = req.user.role === 'admin' ? await Module.getAll() : await Module.getByIds(req.user.moduleIds || []);
    const cohorts = await Cohort.getAll();
    res.json(modules.map((m) => ({
      ...m,
      cohortCount: cohorts.filter((c) => c.moduleId.toString() === m._id.toString()).length
    })));
  } catch (error) {
    res.status(500).json({ message: 'Error fetching modules' });
  }
});

router.post('/', auth, requireAdmin(), async (req, res) => {
  try {
    const created = await Module.create({ code: req.body.code, name: req.body.name });
    res.status(201).json(created);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

router.put('/:id', auth, requireAdmin(), async (req, res) => {
  try {
    const mod = await Module.findById(req.params.id);
    if (!mod) return res.status(404).json({ message: 'Module not found' });
    await Module.update(req.params.id, { code: req.body.code, name: req.body.name });
    res.json({ message: 'Module updated', module: await Module.findById(req.params.id) });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

router.delete('/:id', auth, requireAdmin(), async (req, res) => {
  try {
    const mod = await Module.findById(req.params.id);
    if (!mod) return res.status(404).json({ message: 'Module not found' });
    const cohorts = await Cohort.getByModuleIds([mod._id]);
    if (cohorts.length > 0) {
      return res.status(400).json({ message: `This module still has ${cohorts.length} cohort(s). Delete or archive them first.` });
    }
    // take the module away from any module administrator
    const admins = await User.getModuleAdminsForModule(mod._id);
    for (const a of admins) {
      await User.setModuleIds(a._id, (a.moduleIds || []).filter((m) => m.toString() !== mod._id.toString()));
    }
    await Module.delete(mod._id);
    res.json({ message: 'Module deleted' });
  } catch (error) {
    res.status(500).json({ message: 'Error deleting module' });
  }
});

// Module administrators of a module
router.get('/:id/admins', auth, requireAdmin(), async (req, res) => {
  try {
    const admins = await User.getModuleAdminsForModule(req.params.id);
    res.json(admins.map(User.toSafeUser));
  } catch (error) {
    res.status(500).json({ message: 'Error fetching module administrators' });
  }
});

/**
 * Give a module its module administrators. Body: { userIds: [ ... ] }
 * Listed users (who must have the role moduleAdmin) gain access to this module ONLY;
 * module administrators that are not listed lose access to it.
 */
router.put('/:id/admins', auth, requireAdmin(), async (req, res) => {
  try {
    const mod = await Module.findById(req.params.id);
    if (!mod) return res.status(404).json({ message: 'Module not found' });
    const wanted = new Set((req.body.userIds || []).map(String));

    const allAdmins = await User.getAllByRole('moduleAdmin');
    const wrong = [...wanted].filter((id) => !allAdmins.some((a) => a._id.toString() === id));
    if (wrong.length > 0) {
      return res.status(400).json({ message: 'Only users with the role moduleAdmin can be assigned to a module' });
    }

    for (const a of allAdmins) {
      const has = (a.moduleIds || []).some((m) => m.toString() === mod._id.toString());
      const should = wanted.has(a._id.toString());
      if (should && !has) await User.setModuleIds(a._id, [...(a.moduleIds || []), mod._id]);
      if (!should && has) await User.setModuleIds(a._id, (a.moduleIds || []).filter((m) => m.toString() !== mod._id.toString()));
    }
    const result = await User.getModuleAdminsForModule(mod._id);
    res.json({ message: 'Module administrators updated', admins: result.map(User.toSafeUser) });
  } catch (error) {
    console.error('Error assigning module administrators:', error);
    res.status(500).json({ message: 'Error assigning module administrators' });
  }
});

module.exports = router;
