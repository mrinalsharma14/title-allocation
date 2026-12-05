const express = require('express');
const { auth, authorize } = require('../middleware/auth');
const { resolveCohort, requireActiveCohort, assertCohortAccess } = require('../middleware/scope');
const User = require('../models/User');
const Cohort = require('../models/Cohort');

const { ObjectId } = require('mongodb');
const csv = require('csv-parser');
const multer = require('multer');
const fs = require('fs');

const router = express.Router();
const upload = multer({ dest: 'uploads/' });

const stripPassword = (user) => {
  const { password, ...safeUser } = user;
  return safeUser;
};

// Get users the caller is allowed to see.
//  - a cohort selected: that cohort's students and supervisors (supervisor.capacity = capacity in this cohort)
//  - none selected: system administrator sees everybody, a module administrator everybody in their modules
router.get('/', auth, authorize('admin'), resolveCohort({ required: false }), async (req, res) => {
  try {
    let users;
    if (req.cohortId) {
      users = await User.getAllInCohort(req.cohortId);
    } else if (req.user.role === 'admin') {
      users = await User.collection().find().toArray();
    } else {
      const ids = req.scopeCohortIds || [];
      users = ids.length === 0 ? [] : await User.collection().find({
        $or: [{ cohortId: { $in: ids } }, { 'cohorts.cohortId': { $in: ids } }]
      }).toArray();
    }
    res.json(users.map(stripPassword));
  } catch (error) {
    res.status(500).json({ message: 'Error fetching users' });
  }
});

// Create single user. Students and supervisors are created INSIDE the selected cohort.

// A student whose previous cohort is archived (or who has none) may be enrolled again, e.g. to re-sit
// the module. Returns null when the student can be moved, or a message explaining why not.
async function reEnrolBlocker(existingUser, cohortId) {
  if (existingUser.cohortId && existingUser.cohortId.toString() === cohortId.toString()) {
    return 'Student is already in this cohort';
  }
  if (!existingUser.cohortId) return null;
  const current = await Cohort.findById(existingUser.cohortId);
  if (current && current.status !== 'archived') {
    return `Student is currently in an active cohort (${current.name}) and cannot be enrolled in another`;
  }
  return null;
}

router.post('/', auth, authorize('admin', 'moduleAdmin'), resolveCohort({ required: false }), requireActiveCohort, async (req, res) => {
  try {
    const { username, password, role, name, email, capacity, moduleIds } = req.body;

    // Module Admin cannot create admin users
    if (req.user.role === 'moduleAdmin' && (role === 'admin' || role === 'moduleAdmin')) {
      return res.status(403).json({
        message: 'Module Admin cannot create admin or module admin users'
      });
    }

    const needsCohort = role === 'student' || role === 'supervisor';
    if (needsCohort && !req.cohortId) {
      return res.status(400).json({ message: 'Please select a cohort first', code: 'COHORT_REQUIRED' });
    }

    // Check if user already exists
    const existingUser = await User.findByUsername(username || '');
    if (existingUser) {
      // An existing supervisor can simply join another cohort (with that cohort's capacity)
      if (role === 'supervisor' && existingUser.role === 'supervisor') {
        const cap = await User.setSupervisorCohortCapacity(existingUser._id, req.cohortId, parseInt(capacity) || 0);
        return res.status(200).json({
          message: `${existingUser.name} already existed and was added to this cohort with capacity ${cap}`,
          ...stripPassword(await User.findById(existingUser._id)),
          addedToCohort: true
        });
      }
      // A returning student (re-sit) is moved into this cohort; last year's record stays archived
      if (role === 'student' && existingUser.role === 'student') {
        const blocker = await reEnrolBlocker(existingUser, req.cohortId);
        if (blocker) return res.status(400).json({ message: blocker });
        const enrolled = await User.enrolStudent(existingUser._id, req.cohortId, { password, name, email });
        return res.status(200).json({
          message: `${enrolled.name} already had an account and was enrolled in this cohort (previous cohort kept as a record)`,
          ...stripPassword(enrolled),
          reEnrolled: true
        });
      }
      return res.status(400).json({ message: 'Username already exists' });
    }

    const user = await User.create({
      username,
      password,
      role,
      name,
      email,
      capacity: role === 'supervisor' ? parseInt(capacity) || 0 : 0,
      cohortId: needsCohort ? req.cohortId : null,
      moduleIds: role === 'moduleAdmin' ? (moduleIds || (req.cohort ? [req.cohort.moduleId] : [])) : undefined
    });

    // Return user without password
    res.status(201).json(stripPassword(user));
  } catch (error) {
    res.status(400).json({ message: 'Error creating user: ' + error.message });
  }
});

// Update supervisor capacity IN THE SELECTED COHORT
router.put('/:id/capacity', auth, authorize('admin'), resolveCohort(), requireActiveCohort, async (req, res) => {
  try {
    const { id } = req.params;
    const { capacity } = req.body;

    // Validate capacity
    const capacityNum = parseInt(capacity);
    if (isNaN(capacityNum) || capacityNum < 0) {
      return res.status(400).json({ message: 'Invalid capacity value' });
    }

    // Check if user exists and is a supervisor
    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (user.role !== 'supervisor') {
      return res.status(400).json({ message: 'Can only set capacity for supervisors' });
    }

    if (!User.isInCohort(user, req.cohortId)) {
      return res.status(400).json({ message: 'This supervisor is not part of the selected cohort' });
    }

    await User.setSupervisorCohortCapacity(id, req.cohortId, capacityNum);

    res.json({
      message: 'Supervisor capacity updated successfully',
      capacity: capacityNum
    });
  } catch (error) {
    console.error('Error updating capacity:', error);
    res.status(500).json({ message: 'Error updating supervisor capacity' });
  }
});

// Delete user (a supervisor is removed from the selected cohort; deleted completely when it was their last one)
router.delete('/:id', auth, authorize('admin', 'moduleAdmin'), resolveCohort({ required: false }), async (req, res) => {
  try {
    const { id } = req.params;

    // Check if user exists
    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Module Admin cannot delete admin users
    if (req.user.role === 'moduleAdmin' &&
      (user.role === 'admin' || user.role === 'moduleAdmin')) {
      return res.status(403).json({
        message: 'Module Admin cannot delete admin or module admin users'
      });
    }

    // Prevent deleting yourself
    if (user._id.toString() === req.user._id.toString()) {
      return res.status(400).json({ message: 'Cannot delete your own account' });
    }

    // Prevent deleting the main System Administrator (username 'admin')
    if (user.username === 'admin') {
      return res.status(400).json({ message: 'Cannot delete the System Administrator account' });
    }

    // A module administrator may only touch users of their own modules
    if (req.user.role === 'moduleAdmin') {
      if (user.role === 'student') {
        if (!(await assertCohortAccess(req.user, user.cohortId))) {
          return res.status(403).json({ message: 'This student is not in one of your modules' });
        }
      } else if (user.role === 'supervisor') {
        const mine = [];
        for (const c of user.cohorts || []) {
          if (await assertCohortAccess(req.user, c.cohortId)) mine.push(c.cohortId);
        }
        if (mine.length === 0) {
          return res.status(403).json({ message: 'This supervisor is not in one of your modules' });
        }
      }
    }

    if (user.role === 'supervisor' && req.cohortId) {
      await User.removeSupervisorFromCohort(id, req.cohortId);
      const left = await User.findById(id);
      if ((left.cohorts || []).length > 0) {
        return res.json({ message: 'Supervisor removed from this cohort (they still belong to other cohorts)' });
      }
    }

    await User.collection().deleteOne({ _id: new ObjectId(id) });

    res.json({ message: 'User deleted successfully' });
  } catch (error) {
    console.error('Error deleting user:', error);
    res.status(500).json({ message: 'Error deleting user' });
  }
});

// Get supervisors of the selected cohort (students: their own cohort)
// Supervisors that already exist in the system but are not in the selected cohort yet
router.get('/available-supervisors', auth, authorize('admin', 'moduleAdmin'), resolveCohort(), async (req, res) => {
  try {
    const all = await User.getAllByRole('supervisor');
    const cid = req.cohortId.toString();
    const available = all
      .filter((s) => !(s.cohorts || []).some((c) => c.cohortId.toString() === cid))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .map(stripPassword);
    res.json(available);
  } catch (error) {
    res.status(500).json({ message: 'Error fetching supervisors' });
  }
});

// Add existing supervisors to the selected cohort (no new accounts). Capacity starts at 0.
router.post('/add-supervisors', auth, authorize('admin', 'moduleAdmin'), resolveCohort(), requireActiveCohort, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.supervisorIds) ? req.body.supervisorIds : [];
    if (ids.length === 0) return res.status(400).json({ message: 'Select at least one supervisor' });
    const added = [], skipped = [];
    for (const id of ids) {
      let user = null;
      try { user = await User.findById(id); } catch (e) { /* invalid id */ }
      if (!user || user.role !== 'supervisor') { skipped.push({ id, reason: 'Not a supervisor' }); continue; }
      if ((user.cohorts || []).some((c) => c.cohortId.toString() === req.cohortId.toString())) {
        skipped.push({ id, name: user.name, reason: 'Already in this cohort' });
        continue;
      }
      await User.setSupervisorCohortCapacity(user._id, req.cohortId, 0);
      added.push({ id: user._id, name: user.name });
    }
    res.json({ message: `${added.length} supervisor(s) added to the cohort with capacity 0. Set their capacity in the user list.`, added, skipped });
  } catch (error) {
    console.error('Add supervisors error:', error);
    res.status(500).json({ message: 'Error adding supervisors' });
  }
});

router.get('/supervisors', auth, resolveCohort({ required: false }), async (req, res) => {
  try {
    let supervisors;
    if (req.cohortId) {
      supervisors = await User.getSupervisorsInCohort(req.cohortId);
    } else if (req.user.role === 'admin') {
      supervisors = await User.getAllByRole('supervisor');
    } else {
      const ids = req.scopeCohortIds || [];
      supervisors = ids.length === 0 ? [] : await User.collection().find({ role: 'supervisor', 'cohorts.cohortId': { $in: ids } }).toArray();
    }
    res.json(supervisors.map(stripPassword));
  } catch (error) {
    res.status(500).json({ message: 'Error fetching supervisors' });
  }
});

// optional server-side template
router.get('/template', auth, authorize('admin'), (req, res) => {
  try {
    const csvContent = `username,password,role,name,email,capacity
student1,password123,student,Student One,student1@live.mdx.ac.uk,
student2,password123,student,Student Two,student2@live.mdx.ac.uk,
supervisor1,password123,supervisor,Dr. Supervisor One,supervisor1@mdx.ac.mu,5
supervisor2,password123,supervisor,Prof. Supervisor Two,supervisor2@mdx.ac.mu,3

# Instructions:
# - Required columns: username, password, role, name, email, capacity
# - Choose the cohort on the upload screen: everyone in the file joins that cohort
# - Role must be one of: student, supervisor (admin and moduleAdmin only for the system administrator)
# - Capacity: Only required for supervisors (number of students they can supervise IN THIS COHORT)
# - A supervisor who already exists is added to the cohort with the capacity given here
# - Email: Use university email format
# - Remove instruction lines (starting with #) before uploading
# - Save as CSV (Comma delimited) format`;

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=users_template.csv');
    res.send(csvContent);
  } catch (error) {
    console.error('Error generating template:', error);
    res.status(500).json({ message: 'Error generating template' });
  }
});

// Bulk upload users from CSV into the selected cohort
router.post('/bulk-upload', auth, authorize('admin', 'moduleAdmin'), upload.single('file'), resolveCohort({ required: false }), requireActiveCohort, async (req, res) => {
  let filePath = null;

  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded' });
    }

    filePath = req.file.path;
    const results = [];
    const currentUserRole = req.user.role;
    const errors = [];
    const createdUsers = [];
    const addedToCohort = [];
    const reEnrolled = [];

    // Read and parse CSV file
    await new Promise((resolve, reject) => {
      fs.createReadStream(filePath)
        .pipe(csv({
          mapHeaders: ({ header }) => header.trim().toLowerCase(),
          mapValues: ({ value }) => value.trim()
        }))
        .on('data', (data) => {
          // Skip empty rows and comment lines
          if (data.username && !data.username.startsWith('#')) {
            results.push(data);
          }
        })
        .on('end', resolve)
        .on('error', reject);
    });

    if (results.length === 0) {
      fs.unlinkSync(filePath);
      return res.status(400).json({ message: 'No valid user data found in CSV file' });
    }

    // Students and supervisors need a cohort
    const needsCohort = results.some(r => ['student', 'supervisor'].includes((r.role || '').toLowerCase()));
    if (needsCohort && !req.cohortId) {
      fs.unlinkSync(filePath);
      return res.status(400).json({ message: 'Please select the cohort these users belong to', code: 'COHORT_REQUIRED' });
    }

    // Validation counters
    let totalStudentCount = 0;
    let totalSupervisorCapacity = 0;
    let supervisorCount = 0;

    // First pass: Validate all data
    for (const [index, row] of results.entries()) {
      const rowNumber = index + 2; // +2 because of header row and 0-based index

      // Required field validation
      if (!row.username) {
        errors.push(`Row ${rowNumber}: Username is required`);
        continue;
      }
      if (!row.password) {
        errors.push(`Row ${rowNumber}: Password is required`);
        continue;
      }
      if (!row.role) {
        errors.push(`Row ${rowNumber}: Role is required`);
        continue;
      }
      if (!row.name) {
        errors.push(`Row ${rowNumber}: Name is required`);
        continue;
      }

      const validRoles = ['student', 'supervisor', 'admin', 'moduleAdmin'];
      const roleStr = validRoles.find(r => r.toLowerCase() === row.role.toLowerCase());

      if (!roleStr) {
        errors.push(`Row ${rowNumber}: Invalid role '${row.role}'. Must be one of: ${validRoles.join(', ')}`);
        continue;
      }
      row.role = roleStr; // normalised spelling (moduleAdmin)

      // Module Admin restrictions
      if (currentUserRole === 'moduleAdmin' &&
        (roleStr === 'admin' || roleStr === 'moduleAdmin')) {
        errors.push(`Row ${rowNumber}: Module Admin cannot create admin or module admin users`);
        continue;
      }

      // Email validation (if provided)
      if (row.email && !User.isValidEmail(row.email)) {
        errors.push(`Row ${rowNumber}: Invalid email format '${row.email}'`);
        continue;
      }

      // Capacity validation for supervisors
      if (roleStr === 'supervisor') {
        const capacity = parseInt(row.capacity);
        if (isNaN(capacity) || capacity < 0 || capacity > 50) {
          errors.push(`Row ${rowNumber}: Supervisor capacity must be a number between 0 and 50`);
          continue;
        }
        totalSupervisorCapacity += capacity;
        supervisorCount++;
      } else if (roleStr === 'student') {
        totalStudentCount++;
      }

      // Check for duplicate usernames in CSV
      const duplicateInCSV = results.slice(0, index).some((r) =>
        r.username.toLowerCase() === row.username.toLowerCase()
      );
      if (duplicateInCSV) {
        errors.push(`Row ${rowNumber}: Duplicate username '${row.username}' in CSV file`);
        continue;
      }
    }

    // Return validation errors if any
    if (errors.length > 0) {
      fs.unlinkSync(filePath);
      return res.status(400).json({
        message: 'Validation errors found in CSV file',
        errors: errors.slice(0, 10) // Return first 10 errors to avoid overwhelming response
      });
    }

    // Validate capacity constraint - capacity must be AT LEAST student count
    if (totalSupervisorCapacity < totalStudentCount) {
      fs.unlinkSync(filePath);
      return res.status(400).json({
        message: `Capacity validation failed: Total supervisor capacity (${totalSupervisorCapacity}) is less than total student count (${totalStudentCount}). Please increase supervisor capacities.`,
        totalStudentCount,
        totalSupervisorCapacity,
        supervisorCount,
        requiredAdditionalCapacity: totalStudentCount - totalSupervisorCapacity
      });
    }

    // Second pass: Create users
    for (const row of results) {
      try {
        const existingUser = await User.findByUsername(row.username);

        if (existingUser) {
          // A supervisor that already exists joins this cohort with the capacity from the file
          if (row.role === 'supervisor' && existingUser.role === 'supervisor') {
            const cap = await User.setSupervisorCohortCapacity(existingUser._id, req.cohortId, parseInt(row.capacity));
            addedToCohort.push({ username: existingUser.username, name: existingUser.name, capacity: cap });
            continue;
          }
          if (row.role === 'student' && existingUser.role === 'student') {
            const blocker = await reEnrolBlocker(existingUser, req.cohortId);
            if (blocker) {
              errors.push(`Student '${row.username}': ${blocker}`);
              continue;
            }
            await User.enrolStudent(existingUser._id, req.cohortId, { password: row.password, name: row.name, email: row.email });
            reEnrolled.push({ username: existingUser.username, name: row.name });
            continue;
          }
          errors.push(`Username '${row.username}' already exists in database`);
          continue;
        }

        const userData = {
          username: row.username,
          password: row.password,
          role: row.role,
          name: row.name,
          email: row.email || '',
          capacity: row.role === 'supervisor' ? parseInt(row.capacity) : 0,
          cohortId: ['student', 'supervisor'].includes(row.role) ? req.cohortId : null,
          moduleIds: row.role === 'moduleAdmin' && req.cohort ? [req.cohort.moduleId] : []
        };

        const user = await User.create(userData);
        createdUsers.push({
          username: user.username,
          role: user.role,
          name: user.name,
          email: user.email,
          capacity: user.role === 'supervisor' ? parseInt(row.capacity) : 0
        });

      } catch (error) {
        errors.push(`Error creating user '${row.username}': ${error.message}`);
      }
    }

    // Clean up uploaded file
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    const response = {
      success: true,
      message: `Bulk upload completed: ${createdUsers.length} users created successfully` +
        (addedToCohort.length ? `, ${addedToCohort.length} existing supervisors added to the cohort` : '') +
        (reEnrolled.length ? `, ${reEnrolled.length} returning students enrolled again` : ''),
      reEnrolledCount: reEnrolled.length,
      createdCount: createdUsers.length,
      addedToCohortCount: addedToCohort.length,
      totalStudentCount,
      totalSupervisorCapacity,
      supervisorCount,
      capacityUtilization: totalSupervisorCapacity > 0 ?
        `${Math.round((totalStudentCount / totalSupervisorCapacity) * 100)}%` : '0%',
      createdUsers: createdUsers,
      addedToCohort,
      warnings: errors.length > 0 ? errors : []
    };

    if (createdUsers.length === 0 && addedToCohort.length === 0 && reEnrolled.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No users were created due to errors',
        errors: errors
      });
    }

    // Return successful response
    res.json(response);

  } catch (error) {
    // Clean up uploaded file on error
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    console.error('Bulk upload error:', error);
    res.status(500).json({
      message: 'Error processing bulk upload: ' + error.message
    });
  }
});

module.exports = router;
