const express = require('express');
const { ObjectId } = require('mongodb');
const { auth, authorize } = require('../middleware/auth');
const { resolveCohort, requireActiveCohort } = require('../middleware/scope');
const Preference = require('../models/Preference');
const User = require('../models/User');
const Title = require('../models/Title');
const SystemSettings = require('../models/SystemSettings');

const router = express.Router();

const admin = [auth, authorize('admin', 'moduleAdmin'), resolveCohort()];

// Get student's own preferences
router.get('/', auth, authorize('student'), async (req, res) => {
    try {
        const preference = await Preference.findByStudent(req.user._id, req.user.cohortId);
        res.json(preference);
    } catch (error) {
        res.status(500).json({ message: 'Error fetching preferences' });
    }
});

// Create or update preferences (Student)
router.post('/', auth, authorize('student'), resolveCohort(), requireActiveCohort, async (req, res) => {
    try {
        const { preferences, customTitle } = req.body;
        const cohortId = req.cohortId;

        // Not open yet (students may browse titles but not choose)
        if (!(await SystemSettings.hasPreferencesOpened(cohortId))) {
            return res.status(400).json({
                code: 'PREFERENCES_NOT_OPEN',
                message: 'Preferences are not open yet. You can browse the titles for now.'
            });
        }

        // Check if deadline has passed (deadline of the student's own cohort)
        const canEdit = await SystemSettings.isBeforeDeadline(cohortId);
        if (!canEdit) {
            return res.status(400).json({
                message: 'The deadline for submitting preferences has passed. You can no longer edit your preferences.'
            });
        }

        // Validate exactly 5 preferences
        if (!Array.isArray(preferences) || preferences.length !== 5) {
            return res.status(400).json({ message: 'Exactly 5 preferences are required' });
        }

        // Ranks must be 1..5, each used once
        const ranks = preferences.map(p => Number(p.rank)).sort((a, b) => a - b);
        if (ranks.join(',') !== '1,2,3,4,5') {
            return res.status(400).json({ message: 'Preferences must be ranked 1 to 5, each rank used once' });
        }

        // The same title cannot be chosen twice
        const titleIds = preferences.map(p => String(p.titleId));
        if (titleIds.some(id => !ObjectId.isValid(id))) {
            return res.status(400).json({ message: 'One of the selected titles is invalid' });
        }
        if (new Set(titleIds).size !== titleIds.length) {
            return res.status(400).json({ message: 'You cannot choose the same title more than once' });
        }

        // Every title must be an approved title of THIS cohort
        const approved = await Title.getAllApproved(cohortId);
        const approvedIds = new Set(approved.map(t => t._id.toString()));
        const notAvailable = titleIds.find(id => !approvedIds.has(id));
        if (notAvailable) {
            return res.status(400).json({ message: 'One of the selected titles is not available to your cohort' });
        }

        const existingPreference = await Preference.findByStudent(req.user._id, cohortId);

        if (existingPreference) {
            // Saving again moves the student to the back of the first-come-first-served queue
            await Preference.resubmit(req.user._id, { cohortId, preferences, customTitle });
            res.json({ message: 'Preferences updated successfully' });
        } else {
            await Preference.create({ studentId: req.user._id, cohortId, preferences, customTitle });
            res.status(201).json({ message: 'Preferences submitted successfully' });
        }
    } catch (error) {
        console.error('Error submitting preferences:', error);
        res.status(400).json({ message: 'Error submitting preferences' });
    }
});

// Get all preferences of the selected cohort
router.get('/all', ...admin, async (req, res) => {
    try {
        const preferences = await Preference.getAll(req.cohortId);
        res.json(preferences);
    } catch (error) {
        res.status(500).json({ message: 'Error fetching all preferences' });
    }
});

// Get custom titles of the selected cohort
router.get('/custom-titles', ...admin, async (req, res) => {
    try {
        const preferences = await Preference.getAll(req.cohortId);
        const students = await User.getStudentsInCohort(req.cohortId);

        const customTitles = preferences
            .filter(pref => pref.customTitle && pref.customTitle.title)
            .map(pref => {
                const student = students.find(s => s._id.toString() === pref.studentId.toString());
                return {
                    studentId: pref.studentId,
                    studentName: student ? student.name : 'Unknown',
                    studentUsername: student ? student.username : 'Unknown',
                    customTitle: pref.customTitle.title,
                    preferredSupervisor: pref.customTitle.supervisorName,
                    submittedAt: pref.submittedAt
                };
            });

        res.json(customTitles);
    } catch (error) {
        console.error('Error fetching custom titles:', error);
        res.status(500).json({ message: 'Error fetching custom titles' });
    }
});

// Get all student choices with preferences and custom titles (selected cohort)
router.get('/student-choices', ...admin, async (req, res) => {
    try {
        const preferences = await Preference.getAll(req.cohortId);
        const students = await User.getStudentsInCohort(req.cohortId);
        const titles = await Title.getAll(req.cohortId);

        const studentChoices = preferences.map(pref => {
            const student = students.find(s => s._id.toString() === pref.studentId.toString());

            // Get detailed information for each preference
            const detailedPreferences = pref.preferences.map(p => {
                const title = titles.find(t => t._id.toString() === p.titleId.toString());
                return {
                    titleId: p.titleId,
                    title: p.title,
                    supervisorName: p.supervisorName,
                    rank: p.rank,
                    titleStatus: title ? title.status : 'unknown',
                    isAvailable: title ? title.status === 'approved' : false
                };
            });

            // Sort preferences by rank
            detailedPreferences.sort((a, b) => a.rank - b.rank);

            return {
                studentId: pref.studentId,
                studentName: student ? student.name : 'Unknown',
                studentUsername: student ? student.username : 'Unknown',
                preferences: detailedPreferences,
                customTitle: pref.customTitle ? {
                    title: pref.customTitle.title,
                    supervisorName: pref.customTitle.supervisorName,
                    status: pref.customTitle.status || 'pending',
                    approvedSupervisorId: pref.customTitle.approvedSupervisorId,
                    rejectedReason: pref.customTitle.rejectedReason,
                    submittedAt: pref.submittedAt
                } : null,
                submittedAt: pref.submittedAt,
                lastSubmittedAt: pref.lastSubmittedAt || pref.submittedAt,
                updatedAt: pref.updatedAt
            };
        });

        // Sort by student name
        studentChoices.sort((a, b) => a.studentName.localeCompare(b.studentName));

        res.json(studentChoices);
    } catch (error) {
        console.error('Error fetching student choices:', error);
        res.status(500).json({ message: 'Error fetching student choices' });
    }
});

module.exports = router;
