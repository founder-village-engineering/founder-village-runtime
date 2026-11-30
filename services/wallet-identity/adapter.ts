import { errors, type AdapterPayload } from "oidc-provider";

// The wallet issuer is a single instance. Keycloak owns durable accounts and
// sessions. In-flight wallet authorizations may be retried after a restart.
export function walletAdapter() {
  const storage = new Map<
    string,
    { payload: AdapterPayload; expires: number }
  >();
  return class WalletAdapter {
    constructor(private readonly model: string) {}

    async upsert(id: string, payload: AdapterPayload, seconds = 300) {
      const now = Date.now();
      const key = `${this.model}:${id}`;
      if (!storage.has(key) && storage.size >= 4_096) {
        for (const [entry, value] of storage) {
          if (value.expires <= now) storage.delete(entry);
        }
        if (storage.size >= 4_096) throw new errors.TemporarilyUnavailable();
      }
      storage.set(key, { payload, expires: now + seconds * 1_000 });
    }

    async find(id: string) {
      const key = `${this.model}:${id}`;
      const entry = storage.get(key);
      if (entry && entry.expires > Date.now()) return entry.payload;
      storage.delete(key);
      return undefined;
    }

    async findByUid(uid: string) {
      for (const [key, entry] of storage) {
        if (key.startsWith(this.model + ":") && entry.payload.uid === uid)
          return this.find(key.slice(this.model.length + 1));
      }
    }

    async findByUserCode() {
      return undefined;
    }

    async consume(id: string) {
      const entry = storage.get(`${this.model}:${id}`);
      if (!entry || entry.expires <= Date.now() || entry.payload.consumed)
        throw new errors.InvalidGrant(
          "Authorization code was already used or expired",
        );
      entry.payload.consumed = Math.floor(Date.now() / 1_000);
    }

    async destroy(id: string) {
      storage.delete(`${this.model}:${id}`);
    }

    async revokeByGrantId(id: string) {
      for (const [key, entry] of storage) {
        if (key.startsWith(this.model + ":") && entry.payload.grantId === id)
          storage.delete(key);
      }
    }
  };
}
