/**
 * Supabase Postgres-backed replacement for the Netlify Blobs key/value API.
 *
 * The rest of the server treats this object like the Blob store returned by
 * @netlify/blobs: keys are strings, values are JSON, and writes support
 * only-if-new / only-if-match optimistic concurrency.
 *
 * Table/function contract: see supabase/ecard_schema.sql.
 */
export class SupabaseKvStore {
  constructor({ url, key, fetchImpl = globalThis.fetch, table = 'ecard_kv' }) {
    if (!url) throw new Error('SupabaseKvStore requires url');
    if (!key) throw new Error('SupabaseKvStore requires key');
    if (typeof fetchImpl !== 'function') throw new Error('SupabaseKvStore requires fetch');
    this.url = String(url).replace(/\/+$/, '').replace(/\/(rest|storage)\/v1$/i, '').replace(/\/+$/, '');
    this.key = key;
    this.fetchImpl = fetchImpl;
    this.table = table;
  }

  headers(extra = {}) {
    return {
      apikey: this.key,
      authorization: `Bearer ${this.key}`,
      accept: 'application/json',
      ...extra
    };
  }

  async request(path, options = {}) {
    const response = await this.fetchImpl(`${this.url}/rest/v1${path}`, {
      ...options,
      headers: this.headers(options.headers)
    });
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (error) {
        data = text;
      }
    }
    if (!response.ok) {
      const message = data && typeof data === 'object' && data.message
        ? data.message
        : (typeof data === 'string' && data ? data.slice(0, 300) : `Supabase request failed with status ${response.status}`);
      const error = new Error(message);
      error.status = response.status;
      if (data && typeof data === 'object') {
        error.code = data.code || null;
        error.details = data.details || null;
        error.hint = data.hint || null;
      }
      throw error;
    }
    return data;
  }

  async get(key, options = {}) {
    const rows = await this.request(`/${this.table}?select=value&key=eq.${encodeURIComponent(key)}`);
    if (!Array.isArray(rows) || !rows.length) return null;
    const value = rows[0].value;
    if (options.type && options.type !== 'json') {
      return typeof value === 'string' ? value : JSON.stringify(value);
    }
    return value === undefined ? null : value;
  }

  async getWithMetadata(key, options = {}) {
    const rows = await this.request(`/${this.table}?select=value,version&key=eq.${encodeURIComponent(key)}`);
    if (!Array.isArray(rows) || !rows.length) return null;
    let value = rows[0].value;
    if (options.type && options.type !== 'json') {
      value = typeof value === 'string' ? value : JSON.stringify(value);
    }
    return {
      data: value === undefined ? null : value,
      etag: String(rows[0].version),
      metadata: {}
    };
  }

  async setJSON(key, value, options = {}) {
    return this.write(key, value ?? null, options);
  }

  async set(key, value, options = {}) {
    return this.write(key, String(value), options);
  }

  async delete(key) {
    await this.request(`/${this.table}?key=eq.${encodeURIComponent(key)}`, { method: 'DELETE' });
  }

  async write(key, value, options = {}) {
    const onlyIfNew = options.onlyIfNew === true;
    let onlyIfMatch = null;
    if (options.onlyIfMatch !== undefined && options.onlyIfMatch !== null && options.onlyIfMatch !== '') {
      onlyIfMatch = Number(options.onlyIfMatch);
      if (!Number.isSafeInteger(onlyIfMatch)) {
        throw new Error('SupabaseKvStore onlyIfMatch must be an integer version');
      }
    }
    const data = await this.request('/rpc/ecard_kv_set', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        p_key: key,
        p_value: value,
        p_only_if_new: onlyIfNew,
        p_only_if_match: onlyIfMatch
      })
    });
    const row = Array.isArray(data) ? data[0] : data;
    return {
      modified: !!(row && row.modified),
      etag: row && row.version !== undefined && row.version !== null ? String(row.version) : undefined
    };
  }

  async *list({ prefix = '', paginate = true } = {}) {
    const pageSize = 1000;
    const seen = new Set();
    let offset = 0;
    for (let page = 0; page < 10000; page += 1) {
      const pattern = encodeURIComponent(`${prefix}*`);
      const rows = await this.request(
        `/${this.table}?select=key&key=like.${pattern}&order=key.asc&limit=${pageSize}&offset=${offset}`
      );
      if (!Array.isArray(rows) || !rows.length) break;
      const blobs = [];
      for (const row of rows) {
        if (!row || typeof row.key !== 'string' || seen.has(row.key)) continue;
        seen.add(row.key);
        blobs.push({ key: row.key });
      }
      if (!blobs.length) break;
      yield { blobs, directories: [] };
      if (!paginate) break;
      offset += rows.length;
    }
  }
}
