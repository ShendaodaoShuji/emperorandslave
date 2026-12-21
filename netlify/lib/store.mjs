import { getStore as getBlobStore } from '@netlify/blobs';
import { SupabaseKvStore } from './supabase-store.mjs';

let productionStore = null;
let productionSignature = '';

function envTrim(name) {
  const value = process.env[name];
  return value && String(value).trim() ? String(value).trim() : '';
}

function normalizeSupabaseUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  return value
    .replace(/\/+$/, '')
    .replace(/\/(rest|storage)\/v1$/i, '')
    .replace(/\/+$/, '');
}

function createBlobStore() {
  return getBlobStore({ name: 'ecard', consistency: 'strong' });
}

/**
 * Storage selection:
 * - ECARD_STORAGE=supabase    → require SUPABASE_URL + service key and use Postgres
 * - ECARD_STORAGE=blobs, unset: use the original Netlify Blobs store
 *
 * Supabase credentials alone do not switch the live site; the explicit flag
 * prevents a deployment from switching before the SQL schema exists.
 * Tests can still inject globalThis.__ECARD_TEST_STORE__.
 */
function storageConfig() {
  const forced = envTrim('ECARD_STORAGE').toLowerCase();
  const supabaseUrl = normalizeSupabaseUrl(envTrim('SUPABASE_URL'));
  const supabaseKey = envTrim('SUPABASE_SERVICE_ROLE_KEY') || envTrim('SUPABASE_SECRET_KEY');
  const hasSupabase = !!(supabaseUrl && supabaseKey);

  if (forced === 'supabase') {
    if (!hasSupabase) {
      throw new Error('ECARD_STORAGE=supabase requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
    }
    return {
      signature: `supabase:${supabaseUrl}`,
      create: () => new SupabaseKvStore({ url: supabaseUrl, key: supabaseKey })
    };
  }

  if (forced && forced !== 'blobs') {
    throw new Error(`Unknown ECARD_STORAGE value: ${forced}`);
  }

  return {
    signature: 'netlify-blobs',
    create: createBlobStore
  };
}

export function db() {
  if (globalThis.__ECARD_TEST_STORE__) return globalThis.__ECARD_TEST_STORE__;
  const config = storageConfig();
  if (!productionStore || productionSignature !== config.signature) {
    productionStore = config.create();
    productionSignature = config.signature;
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

export { db as rawStore };
