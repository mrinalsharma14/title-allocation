const { getDB } = require('../config/database');
const { ObjectId } = require('mongodb');

const toId = (id) => (id instanceof ObjectId ? id : new ObjectId(id));

class Module {
  static collection() {
    return getDB().collection('modules');
  }

  static async create({ code, name }) {
    const cleanCode = String(code || '').trim().toUpperCase();
    if (!cleanCode) throw new Error('Module code is required');
    if (!String(name || '').trim()) throw new Error('Module name is required');

    const existing = await this.collection().findOne({ code: cleanCode });
    if (existing) throw new Error(`Module ${cleanCode} already exists`);

    const doc = { code: cleanCode, name: String(name).trim(), createdAt: new Date(), updatedAt: new Date() };
    const result = await this.collection().insertOne(doc);
    return { ...doc, _id: result.insertedId };
  }

  static async getAll() {
    return await this.collection().find().sort({ code: 1 }).toArray();
  }

  static async getByIds(ids) {
    const list = (ids || []).map(toId);
    if (list.length === 0) return [];
    return await this.collection().find({ _id: { $in: list } }).sort({ code: 1 }).toArray();
  }

  static async findById(id) {
    if (!id || !ObjectId.isValid(id.toString())) return null;
    return await this.collection().findOne({ _id: toId(id) });
  }

  static async update(id, { code, name }) {
    const set = { updatedAt: new Date() };
    if (code !== undefined) {
      const c = String(code).trim().toUpperCase();
      if (!c) throw new Error('Module code cannot be empty');
      const clash = await this.collection().findOne({ code: c, _id: { $ne: toId(id) } });
      if (clash) throw new Error(`Module ${c} already exists`);
      set.code = c;
    }
    if (name !== undefined) {
      if (!String(name).trim()) throw new Error('Module name cannot be empty');
      set.name = String(name).trim();
    }
    return await this.collection().updateOne({ _id: toId(id) }, { $set: set });
  }

  static async delete(id) {
    return await this.collection().deleteOne({ _id: toId(id) });
  }
}

module.exports = Module;
