const express = require('express');
const { auth, authorize } = require('../middleware/auth');
const { resolveCohort, requireActiveCohort } = require('../middleware/scope');
const {
  assignSecondMarkers,
  regenerateSecondMarkers,
  getSecondMarkerAssignments,
  getSecondMarkerStatus
} = require('../controllers/secondMarkerController');

const router = express.Router();

const admin = [auth, authorize('admin', 'moduleAdmin'), resolveCohort()];

router.post('/assign', ...admin, requireActiveCohort, assignSecondMarkers);
router.post('/regenerate', ...admin, requireActiveCohort, regenerateSecondMarkers);
router.get('/assignments', ...admin, getSecondMarkerAssignments);
router.get('/status', ...admin, getSecondMarkerStatus);

module.exports = router;
