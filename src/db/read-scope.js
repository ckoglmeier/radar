import { AsyncLocalStorage } from 'node:async_hooks';
import { serialize } from 'node:v8';

// Explicit read-operation lifetime. No tenant-global/cross-request data cache.
const storage = new AsyncLocalStorage();
export const READ_SCOPE_MAX_BYTES = 8 * 1024 * 1024;
export const READ_SCOPE_MAX_ENTRIES = 64;
export async function withReportReadScope(fn) {
  if (storage.getStore()?.active) return fn();
  const scope = { active: true, entries: new Map(), identities: new WeakMap(), nextId: 0, bytes: 0, epoch: 0 };
  try { return await storage.run(scope, fn); }
  finally { scope.active = false; scope.entries.clear(); scope.bytes = 0; }
}
export function clearReportReadScope() {
  const scope = storage.getStore();
  if (scope) { scope.epoch++; scope.entries.clear(); scope.bytes = 0; }
}
export async function scopedReportRead(identity, name, args, load) {
  const scope = storage.getStore();
  if (!scope?.active || !identity) return load();
  if (!scope.identities.has(identity)) scope.identities.set(identity, ++scope.nextId);
  const key = JSON.stringify([scope.identities.get(identity), name, args]);
  if (scope.entries.has(key)) return structuredClone(await scope.entries.get(key).promise);
  if (scope.entries.size >= READ_SCOPE_MAX_ENTRIES || scope.bytes >= READ_SCOPE_MAX_BYTES) return load();
  const epoch = scope.epoch;
  const entry = {};
  entry.promise = Promise.resolve().then(load).then(value => {
    if (!scope.active || scope.epoch !== epoch) return value;
    const bytes = serialize(value).byteLength;
    if (bytes > READ_SCOPE_MAX_BYTES - scope.bytes) scope.entries.delete(key);
    else { scope.bytes += bytes; entry.bytes = bytes; }
    return structuredClone(value);
  }, error => { if (scope.entries.get(key) === entry) scope.entries.delete(key); throw error; });
  scope.entries.set(key, entry);
  // Every consumer owns its result, including the initial/parallel caller.
  return structuredClone(await entry.promise);
}
