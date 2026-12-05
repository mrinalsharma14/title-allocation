'use strict';
/**
 * A very small in-memory stand-in for the parts of the MongoDB driver this project uses, so the
 * real Express routes can be exercised in automated tests without a database server.
 * Supports: find/findOne/insertOne/insertMany/updateOne/updateMany/deleteOne/deleteMany/
 * countDocuments/createIndex (unique indexes ARE enforced) and the operators
 * $in $nin $ne $exists $or $and $set $push $pull $setOnInsert, dotted paths and "$" positional updates.
 */
const { ObjectId } = require('mongodb');

const isId = (v) => v instanceof ObjectId;
const same = (a, b) => {
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (isId(a) || isId(b)) return a !== null && b !== null && String(a) === String(b);
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return a === b;
};

function getPath(doc, path) {
  let cur = [doc];
  for (const part of path.split('.')) {
    const next = [];
    for (const c of cur) {
      if (c === null || c === undefined) continue;
      const v = c[part];
      if (Array.isArray(v)) next.push(...v);
      else next.push(v);
    }
    cur = next;
  }
  return cur;
}

function matchCond(values, cond) {
  const vals = values.length === 0 ? [undefined] : values;
  if (cond && typeof cond === 'object' && !isId(cond) && !(cond instanceof Date) && !Array.isArray(cond)) {
    const keys = Object.keys(cond);
    if (keys.some((k) => k.startsWith('$'))) {
      return keys.every((k) => {
        const arg = cond[k];
        switch (k) {
          case '$in': return vals.some((v) => arg.some((a) => same(v, a)));
          case '$nin': return !vals.some((v) => arg.some((a) => same(v, a)));
          case '$ne': return !vals.some((v) => same(v, arg));
          case '$exists': return arg ? values.length > 0 && values.some((v) => v !== undefined) : !(values.length > 0 && values.some((v) => v !== undefined));
          default: throw new Error('fakeDb: unsupported operator ' + k);
        }
      });
    }
  }
  return vals.some((v) => same(v, cond));
}

function matches(doc, filter) {
  return Object.entries(filter || {}).every(([k, cond]) => {
    if (k === '$or') return cond.some((f) => matches(doc, f));
    if (k === '$and') return cond.every((f) => matches(doc, f));
    return matchCond(getPath(doc, k), cond);
  });
}

const clone = (v) => {
  if (isId(v) || v instanceof Date) return v;
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]));
  return v;
};

class Cursor {
  constructor(rows) { this.rows = rows; }
  sort(spec) {
    const [[key, dir]] = Object.entries(spec);
    this.rows.sort((a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * dir);
    return this;
  }
  async toArray() { return this.rows.map(clone); }
}

class Collection {
  constructor(name) { this.name = name; this.docs = []; this.uniques = []; }

  async createIndex(spec, options = {}) {
    if (options.unique) {
      const keys = Object.keys(spec);
      this.uniques.push(keys);
      // verify existing data like MongoDB does
      const seen = new Set();
      for (const d of this.docs) {
        const k = keys.map((x) => String(getPath(d, x)[0])).join('|');
        if (seen.has(k)) { const e = new Error(`E11000 duplicate key creating index on ${this.name}`); e.code = 11000; throw e; }
        seen.add(k);
      }
    }
    return 'idx';
  }

  _checkUnique(candidate, ignoreId) {
    for (const keys of this.uniques) {
      const k = keys.map((x) => String(getPath(candidate, x)[0])).join('|');
      for (const d of this.docs) {
        if (ignoreId && String(d._id) === String(ignoreId)) continue;
        if (keys.map((x) => String(getPath(d, x)[0])).join('|') === k) {
          const e = new Error(`E11000 duplicate key error collection: ${this.name} index: ${keys.join('_')}`);
          e.code = 11000;
          throw e;
        }
      }
    }
  }

  find(filter) { return new Cursor(this.docs.filter((d) => matches(d, filter))); }
  async findOne(filter) { const d = this.docs.find((x) => matches(x, filter)); return d ? clone(d) : null; }
  async countDocuments(filter) { return this.docs.filter((d) => matches(d, filter)).length; }

  async insertOne(doc) {
    const d = clone(doc);
    if (!d._id) d._id = new ObjectId();
    this._checkUnique(d);
    this.docs.push(d);
    return { insertedId: d._id, acknowledged: true };
  }
  async insertMany(docs) {
    const staged = [];
    for (const doc of docs) {
      const d = clone(doc);
      if (!d._id) d._id = new ObjectId();
      this._checkUnique(d);
      this.docs.push(d); // push as we go so duplicates inside one batch are caught
      staged.push(d);
    }
    return { insertedCount: staged.length };
  }

  _apply(doc, update, filter, isInsert) {
    if (update.$set) {
      for (const [path, value] of Object.entries(update.$set)) {
        const parts = path.split('.');
        let target = doc;
        let rest = parts;
        const pos = parts.indexOf('$');
        if (pos >= 0) {
          // positional operator: act on the array element the filter matched, e.g. 'cohorts.$.capacity'
          const arrPath = parts.slice(0, pos).join('.');
          const arr = arrPath.split('.').reduce((o, k) => o[k], doc);
          const filterKey = Object.keys(filter).find((k) => k.startsWith(arrPath + '.'));
          const sub = filterKey.slice(arrPath.length + 1);
          target = arr.find((el) => same(el[sub], filter[filterKey]));
          rest = parts.slice(pos + 1);
        }
        for (let i = 0; i < rest.length - 1; i++) {
          if (target[rest[i]] === undefined) target[rest[i]] = {};
          target = target[rest[i]];
        }
        target[rest[rest.length - 1]] = clone(value);
      }
    }
    if (update.$push) for (const [k, v] of Object.entries(update.$push)) { doc[k] = doc[k] || []; doc[k].push(clone(v)); }
    if (update.$pull) {
      for (const [k, cond] of Object.entries(update.$pull)) {
        doc[k] = (doc[k] || []).filter((el) => !Object.entries(cond).every(([ck, cv]) => same(el[ck], cv)));
      }
    }
    if (isInsert && update.$setOnInsert) Object.assign(doc, clone(update.$setOnInsert));
  }

  async updateOne(filter, update, options = {}) {
    const doc = this.docs.find((x) => matches(x, filter));
    if (!doc) {
      if (options.upsert) {
        const base = {};
        for (const [k, v] of Object.entries(filter)) if (!k.startsWith('$') && !(v && typeof v === 'object' && !isId(v))) base[k] = v;
        const created = { ...base, _id: new ObjectId() };
        this._apply(created, update, filter, true);
        this._checkUnique(created);
        this.docs.push(created);
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
      }
      return { matchedCount: 0, modifiedCount: 0 };
    }
    const draft = clone(doc);
    this._apply(draft, update, filter, false);
    this._checkUnique(draft, doc._id);
    Object.keys(doc).forEach((k) => delete doc[k]);
    Object.assign(doc, draft);
    return { matchedCount: 1, modifiedCount: 1 };
  }

  async updateMany(filter, update) {
    const hits = this.docs.filter((x) => matches(x, filter));
    hits.forEach((d) => this._apply(d, update, filter, false));
    return { matchedCount: hits.length, modifiedCount: hits.length };
  }

  async deleteOne(filter) {
    const i = this.docs.findIndex((x) => matches(x, filter));
    if (i >= 0) this.docs.splice(i, 1);
    return { deletedCount: i >= 0 ? 1 : 0 };
  }
  async deleteMany(filter) {
    const before = this.docs.length;
    this.docs = this.docs.filter((x) => !matches(x, filter));
    return { deletedCount: before - this.docs.length };
  }
}

class FakeDb {
  constructor() { this.cols = new Map(); }
  collection(name) {
    if (!this.cols.has(name)) this.cols.set(name, new Collection(name));
    return this.cols.get(name);
  }
}

module.exports = { FakeDb };
