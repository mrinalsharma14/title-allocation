const express = require('express');
const { auth, authorize } = require('../middleware/auth');
const { resolveCohort, requireActiveCohort } = require('../middleware/scope');
const SystemSettings = require('../models/SystemSettings');

const router = express.Router();

const admin = [auth, authorize('admin', 'moduleAdmin'), resolveCohort()];

// Get system settings of the selected cohort (students: their own cohort)
router.get('/', auth, resolveCohort(), async (req, res) => {
    try {
        const settings = await SystemSettings.getSettings(req.cohortId);
        res.json(settings);
    } catch (error) {
        console.error('Error fetching system settings:', error);
        res.status(500).json({ message: 'Error fetching system settings' });
    }
});

// Update preference deadline
router.post('/preference-deadline', ...admin, requireActiveCohort, async (req, res) => {
    try {
        const { deadline } = req.body;
        const current = await SystemSettings.getSettings(req.cohortId);
        if (current.preferenceOpenAt && new Date(deadline) <= new Date(current.preferenceOpenAt)) {
            return res.status(400).json({ message: 'The preference deadline must be after the date preferences open' });
        }
        await SystemSettings.updatePreferenceDeadline(req.cohortId, deadline);
        res.json({ message: 'Preference deadline updated successfully' });
    } catch (error) {
        console.error('Error updating preference deadline:', error);
        res.status(500).json({ message: 'Error updating preference deadline' });
    }
});

// Date from which students may choose preferences (before it they can only browse titles)
router.post('/preference-open-at', ...admin, requireActiveCohort, async (req, res) => {
    try {
        const { opensAt } = req.body;
        if (opensAt === null || opensAt === '' || opensAt === undefined) {
            await SystemSettings.updatePreferenceOpenAt(req.cohortId, null);
            return res.json({ message: 'Open date cleared - students cannot choose preferences until a date is set' });
        }
        if (isNaN(new Date(opensAt))) return res.status(400).json({ message: 'Invalid date' });
        const current = await SystemSettings.getSettings(req.cohortId);
        if (current.preferenceDeadline && new Date(opensAt) >= new Date(current.preferenceDeadline)) {
            return res.status(400).json({ message: 'The open date must be before the preference deadline' });
        }
        await SystemSettings.updatePreferenceOpenAt(req.cohortId, opensAt);
        res.json({ message: 'Preference open date updated successfully' });
    } catch (error) {
        console.error('Error updating preference open date:', error);
        res.status(500).json({ message: 'Error updating preference open date' });
    }
});

// Set allocation completed status
router.post('/allocation-completed', ...admin, requireActiveCohort, async (req, res) => {
    try {
        const { completed } = req.body;
        await SystemSettings.setAllocationCompleted(req.cohortId, completed);
        res.json({ message: `Allocation status set to ${completed ? 'completed' : 'not completed'}` });
    } catch (error) {
        console.error('Error updating allocation status:', error);
        res.status(500).json({ message: 'Error updating allocation status' });
    }
});

// Check if student can edit preferences
router.get('/can-edit-preferences', auth, resolveCohort(), async (req, res) => {
    try {
        const beforeDeadline = await SystemSettings.isBeforeDeadline(req.cohortId);
        const opened = await SystemSettings.hasPreferencesOpened(req.cohortId);
        const settings = await SystemSettings.getSettings(req.cohortId);
        const allocationCompleted = await SystemSettings.isAllocationCompleted(req.cohortId);
        const canEdit = beforeDeadline && opened;

        res.json({
            canEdit,
            notYetOpen: !opened,
            deadlinePassed: !beforeDeadline,
            opensAt: settings.preferenceOpenAt || null,
            allocationCompleted,
            message: !opened ?
                'Preferences are not open yet. You can browse the titles for now.' :
                canEdit ? 'You can edit your preferences' : 'The deadline for editing preferences has passed'
        });
    } catch (error) {
        console.error('Error checking edit permissions:', error);
        res.status(500).json({ message: 'Error checking permissions' });
    }
});

// Update title submission deadline
router.post('/title-submission-deadline', ...admin, requireActiveCohort, async (req, res) => {
    try {
        const { deadline } = req.body;
        await SystemSettings.updateTitleSubmissionDeadline(req.cohortId, deadline);
        res.json({ message: 'Title submission deadline updated successfully' });
    } catch (error) {
        console.error('Error updating title submission deadline:', error);
        res.status(500).json({ message: 'Error updating title submission deadline' });
    }
});

// Check if supervisor can edit titles (for the selected cohort; a supervisor in only one cohort needs no selection)
router.get('/can-edit-titles', auth, authorize('supervisor'), resolveCohort(), async (req, res) => {
    try {
        const canEdit = await SystemSettings.isBeforeTitleSubmissionDeadline(req.cohortId);

        res.json({
            canEdit,
            message: canEdit ?
                'You can edit your titles' :
                'The deadline for editing titles has passed'
        });
    } catch (error) {
        console.error('Error checking edit permissions:', error);
        res.status(500).json({ message: 'Error checking permissions' });
    }
});

router.get('/allocation-status', auth, resolveCohort(), async (req, res) => {
    try {
        const settings = await SystemSettings.getSettings(req.cohortId);
        res.json({
            allocationCompleted: settings.allocationCompleted || false,
            allocationPublished: settings.allocationPublished || false,
            publishedAt: settings.publishedAt || null
        });
    } catch (error) {
        console.error('Error fetching allocation status:', error);
        res.status(500).json({ message: 'Error fetching allocation status' });
    }
});

module.exports = router;
