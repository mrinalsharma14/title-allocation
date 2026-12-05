const express = require('express');
const { login, changePassword } = require('../controllers/authController');
const { auth } = require('../middleware/auth');
const User = require('../models/User');

const router = express.Router();

router.post('/login', login);
router.post('/change-password', auth, changePassword);

// The front end calls this on page load to check the stored token. Until now the route did not
// exist, so the check always "passed". It now really validates the token.
router.get('/verify', auth, (req, res) => {
  res.json({ valid: true, user: { id: req.user._id, username: req.user.username, role: req.user.role, name: req.user.name } });
});

// Who am I, and which modules/cohorts may I work in?
router.get('/me', auth, async (req, res) => {
  try {
    const { accessibleCohorts } = require('../middleware/scope');
    const Module = require('../models/Module');
    const cohorts = await accessibleCohorts(req.user);
    const modules = await Module.getByIds([...new Set(cohorts.map((c) => c.moduleId.toString()))]);
    res.json({ user: User.toSafeUser(req.user), modules, cohorts });
  } catch (error) {
    console.error('Error loading profile scope:', error);
    res.status(500).json({ message: 'Error loading your modules and cohorts' });
  }
});

module.exports = router;
