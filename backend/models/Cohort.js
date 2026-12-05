const { getDB } = require('../config/database');
const { ObjectId } = require('mongodb');

const toId = (id) => (id instanceof ObjectId ? id : new ObjectId(id));

class Cohort {
  static collection() {
    return getDB().collection('cohorts');
  }

  static async create({ moduleId, name, academicYear }) {
    if (!moduleId) throw new Error('moduleId is required');
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('Cohort name is required');

    const existing = await this.collection().findOne({ moduleId: toId(moduleId), name: cleanName });
    if (existing) throw new Error(`This module already has a cohort called "${cleanName}"`);

    const doc = {
      moduleId: toId(moduleId),
      name: cleanName,
      academicYear: academicYear ? String(academicYear).trim() : '',
      status: 'active', // active | archived
      createdAt: new Date(),
      updatedAt: new Date()
    };
    const result = await this.collection().insertOne(doc);
    return { ...doc, _id: result.insertedId };
  }

  static async findById(id) {
    if (!id || !ObjectId.isValid(id.toString())) return null;
    return await this.collection().findOne({ _id: toId(id) });
  }

  static async getAll() {
    return await this.collection().find().sort({ createdAt: 1 }).toArray();
  }

  static async getByModuleIds(moduleIds) {
    const list = (moduleIds || []).map(toId);
    if (list.length === 0) return [];
    return await this.collection().find({ moduleId: { $in: list } }).sort({ createdAt: 1 }).toArray();
  }

  static async getByIds(ids) {
    const list = (ids || []).map(toId);
    if (list.length === 0) return [];
    return await this.collection().find({ _id: { $in: list } }).sort({ createdAt: 1 }).toArray();
  }

  static async update(id, { name, academicYear, status }) {
    const set = { updatedAt: new Date() };
    if (name !== undefined) {
      if (!String(name).trim()) throw new Error('Cohort name cannot be empty');
      set.name = String(name).trim();
    }
    if (academicYear !== undefined) set.academicYear = String(academicYear).trim();
    if (status !== undefined) {
      if (!['active', 'archived'].includes(status)) throw new Error('Invalid status');
      set.status = status;
    }
    return await this.collection().updateOne({ _id: toId(id) }, { $set: set });
  }

  static async delete(id) {
    return await this.collection().deleteOne({ _id: toId(id) });
  }
}

module.exports = Cohort;
