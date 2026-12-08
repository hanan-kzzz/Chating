'use strict';

const config = require('../config');
const SupabaseAdapter = require('./supabaseAdapter');
const MemoryAdapter = require('./memoryAdapter');

let dbInstance = null;

function getDb() {
  if (dbInstance) return dbInstance;
  if (config.useMemoryDb) {
    dbInstance = new MemoryAdapter(process.env.MEMORY_DB_FILE || null);
  } else {
    dbInstance = new SupabaseAdapter();
  }
  return dbInstance;
}

function setDb(customDb) {
  dbInstance = customDb;
}

module.exports = { getDb, setDb, MemoryAdapter, SupabaseAdapter };
