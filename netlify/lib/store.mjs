import { getStore } from '@netlify/blobs';

let productionStore = null;

/**
 * Every function in this project uses one strongly consistent Blobs store.
 * Tests can inject an in-memory store via globalThis.__ECARD_TEST_STORE__.
 */
export function db() {
  if (globalThis.__ECARD_TEST_STORE__) return globalThis.__ECARD_TEST_STORE__;
  if (!productionStore) {
    productionStore = getStore({ name: 'ecard', consistency: 'strong' });
  }
  return productionStore;
}

export async function readJson(key) {
  const value = await db().get(key, { type: 'json', consistency: 'strong' });
  return value === undefined ? null : value;
}

export async function readJsonWithMeta(key) {
  return db().getWithMetadata(key, { type: 'json', consistency: 'strong' });
}

export async function writeJson(key, value, options = {}) {
  return db().setJSON(key, value, options);
}

export async function writeText(key, value, options = {}) {
  return db().set(key, value, options);
}

export async function remove(key) {
  return db().delete(key);
}

export async function listKeys(prefix) {
  const keys = [];
  for await (const page of db().list({ prefix, paginate: true })) {
    for (const blob of page.blobs || []) keys.push(blob.key);
  }
  return keys;
}
