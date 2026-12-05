const express = require('express');
const { auth, authorize } = require('../middleware/auth');
const { resolveCohort, assertCohortAccess, requireActiveCohort, isCohortWritable, ARCHIVED_MESSAGE } = require('../middleware/scope');
const Title = require('../models/Title');
const User = require('../models/User');

const router = express.Router();

// Get titles based on user role (always limited to the cohort(s) the user belongs to)
router.get('/', auth, resolveCohort({ required: false }), async (req, res) => {
  try {
    let titles;
    if (req.user.role === 'supervisor') {
      // the selected cohort, or all of the supervisor's cohorts when none is selected
      titles = await Title.findBySupervisor(req.user._id, req.cohortId || null);
    } else if (req.user.role === 'student') {
      titles = await Title.getAllApproved(req.cohortId);
    } else {
      titles = await Title.getAll(req.cohortId || req.scopeCohortIds || null);
    }
    res.json(titles);
  } catch (error) {
    res.status(500).json({ message: 'Error fetching titles' });
  }
});

// Create title (Supervisor and Admin) - a title belongs to exactly one cohort
router.post('/', auth, authorize('supervisor', 'admin', 'moduleAdmin'), resolveCohort(), requireActiveCohort, async (req, res) => {
  try {
    const { title, description } = req.body;

    if (req.user.role === 'supervisor' && !User.isInCohort(req.user, req.cohortId)) {
      return res.status(403).json({ message: 'You are not a supervisor in this cohort' });
    }

    const titleData = {
      title,
      description,
      supervisorId: req.user._id,
      supervisorName: req.user.name,
      cohortId: req.cohortId
    };

    const newTitle = await Title.create(titleData);
    res.status(201).json(newTitle);
  } catch (error) {
    res.status(400).json({ message: 'Error creating title' });
  }
});

// Update title status (Admin only) - only for titles of a cohort the admin may manage
router.patch('/:id/status', auth, authorize('admin', 'moduleAdmin'), async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ message: 'Invalid status' });
    }

    const existing = await Title.findById(id);
    if (!existing) return res.status(404).json({ message: 'Title not found' });
    if (!(await assertCohortAccess(req.user, existing.cohortId))) {
      return res.status(403).json({ message: 'You do not have access to this title\'s cohort' });
    }

    if (!(await isCohortWritable(existing.cohortId))) return res.status(400).json({ message: ARCHIVED_MESSAGE });

    await Title.updateStatus(id, status);
    res.json({ message: `Title ${status} successfully` });
  } catch (error) {
    res.status(500).json({ message: 'Error updating title status' });
  }
});

// Update title
router.put('/:id', auth, authorize('supervisor', 'admin', 'moduleAdmin'), async (req, res) => {
  try {
    const { id } = req.params;
    const { title, description } = req.body;

    // Check if title exists
    const existingTitle = await Title.findById(id);
    if (!existingTitle) {
      return res.status(404).json({ message: 'Title not found' });
    }

    // If user is supervisor, check if they own the title
    if (req.user.role === 'supervisor' && existingTitle.supervisorId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'You can only edit your own titles' });
    }
    if (req.user.role !== 'supervisor' && !(await assertCohortAccess(req.user, existingTitle.cohortId))) {
      return res.status(403).json({ message: 'You do not have access to this title\'s cohort' });
    }

    if (!(await isCohortWritable(existingTitle.cohortId))) return res.status(400).json({ message: ARCHIVED_MESSAGE });

    await Title.update(id, { title, description });

    // Return the updated title
    const updatedTitle = await Title.findById(id);
    res.json({
      message: 'Title updated successfully',
      title: updatedTitle
    });
  } catch (error) {
    console.error('Error updating title:', error);
    res.status(500).json({ message: 'Error updating title' });
  }
});

// Delete title (Admin & Supervisor only)
router.delete('/:id', auth, authorize('supervisor', 'admin', 'moduleAdmin'), async (req, res) => {
  try {
    const { id } = req.params;

    // Check if title exists and belongs to supervisor (if user is supervisor)
    const title = await Title.findById(id);
    if (!title) {
      return res.status(404).json({ message: 'Title not found' });
    }

    // If user is supervisor (not admin), check if they own this title
    if (req.user.role === 'supervisor' && title.supervisorId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'You can only delete your own titles' });
    }
    if (req.user.role !== 'supervisor' && !(await assertCohortAccess(req.user, title.cohortId))) {
      return res.status(403).json({ message: 'You do not have access to this title\'s cohort' });
    }

    if (!(await isCohortWritable(title.cohortId))) return res.status(400).json({ message: ARCHIVED_MESSAGE });

    await Title.delete(id);
    res.json({ message: 'Title deleted successfully' });
  } catch (error) {
    console.error('Error deleting title:', error);
    res.status(500).json({ message: 'Error deleting title' });
  }
});

module.exports = router;
