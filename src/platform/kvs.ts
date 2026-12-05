// Forge KVS implementation of the Store's KeyValue interface.
import kvs, { WhereConditions } from '@forge/kvs';
import { KeyValue } from '../store/store';

export const forgeKV: KeyValue = {
  get: <T>(key: string) => kvs.get<T>(key),
  set: <T>(key: string, value: T) => kvs.set(key, value),
  delete: (key: string) => kvs.delete(key),
  async list<T>(prefix: string) {
    const out: Array<{ key: string; value: T }> = [];
    let cursor: string | undefined;
    do {
      let query = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
      if (cursor) query = query.cursor(cursor);
      const page = await query.getMany<T>();
      out.push(...page.results.map((r) => ({ key: r.key, value: r.value })));
      cursor = page.nextCursor;
    } while (cursor);
    return out.sort((a, b) => a.key.localeCompare(b.key));
  },
};
