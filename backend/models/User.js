const { getDB } = require('../config/database');
const bcrypt = require('bcryptjs');
const { ObjectId } = require('mongodb');

const toId = (id) => (id instanceof ObjectId ? id : new ObjectId(id));

class User {
  static collection() {
    return getDB().collection('users');
  }

  static async create(userData) {

    // Validate input
    if (!userData.username || !userData.password) {
      throw new Error('Username and password are required');
    }

    // Validate role
    const validRoles = ['student', 'supervisor', 'admin', 'moduleAdmin'];
    if (!validRoles.includes(userData.role)) {
      throw new Error('Invalid role');
    }

    // Validate email format if provided
    if (userData.email && !this.isValidEmail(userData.email)) {
      throw new Error('Invalid email format');
    }

    const role = userData.role || 'student';
    const hashedPassword = await bcrypt.hash(userData.password, 12);
    const user = {
      username: userData.username.toLowerCase().trim(),
      password: hashedPassword,
      role,
      name: (userData.name || userData.fullName || '').trim(),
      email: userData.email ? userData.email.toLowerCase().trim() : '',
      // Legacy single capacity is kept at 0; the real capacity now lives per cohort (see cohorts below)
      capacity: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastLogin: null,
      loginAttempts: 0,
      lockUntil: null
    };

    // Cohort / module membership
    if (role === 'student') {
      user.cohortId = userData.cohortId ? toId(userData.cohortId) : null;
    }
    if (role === 'supervisor') {
      const cap = parseInt(userData.capacity) || 0;
      user.cohorts = userData.cohortId ? [{ cohortId: toId(userData.cohortId), capacity: cap }] : [];
    }
    if (role === 'moduleAdmin') {
      user.moduleIds = (userData.moduleIds || []).map(toId);
    }

    const result = await this.collection().insertOne(user);
    return { ...user, _id: result.insertedId };
  }

  static isValidEmail(email) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
  }

  static async findByUsername(username) {
    return await this.collection().findOne({
      username: username.toLowerCase().trim()
    });
  }

  static async findById(id) {
    if (!id) return null;
    if (typeof id === 'string') {
      // Validate ObjectId format
      if (!ObjectId.isValid(id)) {
        return null;
      }
      id = new ObjectId(id);
    }
    return await this.collection().findOne({ _id: id });
  }

  static async updatePassword(userId, newPassword) {
    if (typeof userId === 'string') {
      userId = new ObjectId(userId);
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);
    return await this.collection().updateOne(
      { _id: userId },
      {
        $set: {
          password: hashedPassword,
          updatedAt: new Date()
        }
      }
    );
  }

  static async comparePassword(plainPassword, hashedPassword) {
    return await bcrypt.compare(plainPassword, hashedPassword);
  }

  static async getAllByRole(role) {
    return await this.collection().find({ role }).toArray();
  }

  static async getAll() {
    return await this.collection().find().toArray();
  }

  // ------------------------------------------------------------------------------------
  // Cohort aware helpers
  // ------------------------------------------------------------------------------------

  /** Capacity a supervisor has in one cohort (0 if they are not in it). */
  static capacityIn(user, cohortId) {
    const entry = (user.cohorts || []).find((c) => c.cohortId.toString() === cohortId.toString());
    return entry ? entry.capacity || 0 : 0;
  }

  static isInCohort(user, cohortId) {
    if (!user || !cohortId) return false;
    if (user.role === 'student') return !!user.cohortId && user.cohortId.toString() === cohortId.toString();
    if (user.role === 'supervisor') return (user.cohorts || []).some((c) => c.cohortId.toString() === cohortId.toString());
    return false;
  }

  static async getStudentsInCohort(cohortId) {
    // previousCohortIds: a student who later re-sits the module moves to the new cohort but
    // must still show up in the archived one they came from.
    const cid = toId(cohortId);
    return await this.collection().find({ role: 'student', $or: [{ cohortId: cid }, { previousCohortIds: cid }] }).toArray();
  }

  /**
   * Place an EXISTING student in a (new) cohort - e.g. a student who failed and re-sits the module.
   * The old cohort is remembered, the account is switched back on, and the new password is set.
   */
  static async enrolStudent(userId, cohortId, { password, name, email } = {}) {
    const user = await this.findById(userId);
    const set = { cohortId: toId(cohortId), disabled: false, updatedAt: new Date() };
    if (password) set.password = await bcrypt.hash(password, 12);
    if (name) set.name = name.trim();
    if (email) set.email = email.toLowerCase().trim();
    const update = { $set: set };
    if (user && user.cohortId && user.cohortId.toString() !== toId(cohortId).toString()) {
      update.$addToSet = { previousCohortIds: user.cohortId };
    }
    await this.collection().updateOne({ _id: toId(userId) }, update);
    return await this.findById(userId);
  }

  /** Switch the logins of the students currently placed in a cohort off (archive) or on (re-activate). */
  static async setStudentsDisabled(cohortId, disabled) {
    return await this.collection().updateMany(
      { role: 'student', cohortId: toId(cohortId) },
      { $set: { disabled: !!disabled, updatedAt: new Date() } }
    );
  }

  /**
   * Supervisors that belong to a cohort. The returned objects carry `capacity` = their capacity
   * IN THIS COHORT, so existing code that reads supervisor.capacity keeps working.
   */
  static async getSupervisorsInCohort(cohortId) {
    const supervisors = await this.collection()
      .find({ role: 'supervisor', 'cohorts.cohortId': toId(cohortId) })
      .toArray();
    return supervisors.map((s) => ({ ...s, capacity: this.capacityIn(s, cohortId) }));
  }

  /** Add a supervisor to a cohort, or change their capacity if they are already in it. */
  static async setSupervisorCohortCapacity(userId, cohortId, capacity) {
    const uid = toId(userId);
    const cid = toId(cohortId);
    const cap = Math.max(0, parseInt(capacity) || 0);
    const updated = await this.collection().updateOne(
      { _id: uid, 'cohorts.cohortId': cid },
      { $set: { 'cohorts.$.capacity': cap, updatedAt: new Date() } }
    );
    if (updated.matchedCount === 0) {
      await this.collection().updateOne(
        { _id: uid },
        { $push: { cohorts: { cohortId: cid, capacity: cap } }, $set: { updatedAt: new Date() } }
      );
    }
    return cap;
  }

  static async removeSupervisorFromCohort(userId, cohortId) {
    return await this.collection().updateOne(
      { _id: toId(userId) },
      { $pull: { cohorts: { cohortId: toId(cohortId) } }, $set: { updatedAt: new Date() } }
    );
  }

  static async setModuleIds(userId, moduleIds) {
    return await this.collection().updateOne(
      { _id: toId(userId) },
      { $set: { moduleIds: (moduleIds || []).map(toId), updatedAt: new Date() } }
    );
  }

  static async getModuleAdminsForModule(moduleId) {
    return await this.collection().find({ role: 'moduleAdmin', moduleIds: toId(moduleId) }).toArray();
  }

  /** Users to show for a cohort: its students and supervisors. */
  static async getAllInCohort(cohortId) {
    const [students, supervisors] = await Promise.all([
      this.getStudentsInCohort(cohortId),
      this.getSupervisorsInCohort(cohortId)
    ]);
    return [...students, ...supervisors];
  }

  // Security: Don't expose passwords in returned objects
  static toSafeUser(user) {
    if (!user) return null;

    const { password, loginAttempts, lockUntil, ...safeUser } = user;
    return safeUser;
  }
}

module.exports = User;
