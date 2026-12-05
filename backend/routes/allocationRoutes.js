const express = require('express');
const { auth, authorize } = require('../middleware/auth');
const { resolveCohort, requireActiveCohort } = require('../middleware/scope');
const { runAllocation, getAllocations, getAllocationStats, adminBatchUpdateSupervisors, publishAllocations, unpublishAllocations } = require('../controllers/allocationController');

const router = express.Router();

// NOTE: the old '/debug-test' route was removed. It referenced undefined variables (so it always
// crashed) and contained a hard-coded student id/username.

const admin = [auth, authorize('admin', 'moduleAdmin'), resolveCohort()];

router.post('/run', ...admin, requireActiveCohort, runAllocation);
router.get('/', auth, resolveCohort({ required: false }), getAllocations);
router.get('/stats', ...admin, getAllocationStats);
router.post('/admin/batch-update-supervisors', ...admin, requireActiveCohort, adminBatchUpdateSupervisors);
router.post('/publish', ...admin, requireActiveCohort, publishAllocations);
router.post('/unpublish', ...admin, requireActiveCohort, unpublishAllocations);

module.exports = router;
