// Save sync: keeps a game's localStorage saves on a family server, so progress follows a
// child to another device and survives a wiped browser. Local first: the game keeps using
// localStorage exactly as before; this module notices changes and sends them in the
// background, and pulls what other devices saved.
//
// No dependencies beyond fetch, Web Storage and crypto. The server address is passed in
// by the game (`apiBase`); nothing here names a host. Nothing is ever logged: no token, no
// save value, no console call at all.

export interface SaveStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** A copy of a save that lost a clash, kept by the server for 30 days. */
export interface SaveCopy {
  id: string;
  client_at: number;
  device_name: string | null;
  value: object;
}

export interface SaveSyncOptions {
  /** Base address of the accounts service, e.g. "https://accounts.example". Empty or missing: sync stays fully off (no requests, no timers). */
  apiBase?: string;
  /** The game's registered id, e.g. "math-cats". */
  game: string;
  /** The localStorage keys to sync, e.g. ["mathcats_v3"]. */
  keys: string[];
  /** "family", a profile id, or a function returning one. */
  owner: string | (() => string);
  storage?: SaveStorage;
  fetch?: typeof fetch;
  now?: () => number;
  /** A newer save arrived and is now in storage: the game reloads its state. */
  onRemoteChange?(key: string, value: object): void;
  /** A save lost a clash and the server kept it as a copy the game can offer. */
  onConflict?(key: string, copy: SaveCopy): void;
}

export interface SaveSync {
  /** Links this device with the 8-character code from a parent. Rejects with `.code` set on a bad code. */
  link(code: string, deviceName: string): Promise<void>;
  /** Removes this device from the family and clears the link. Local saves stay. */
  unlink(): Promise<void>;
  linked(): boolean;
  /** Tell the sync a save changed (call after the game's own setItem). */
  saveNow(key: string): void;
  /** Send changes and pull now. */
  syncNow(): Promise<void>;
  conflicts(key: string): Promise<SaveCopy[]>;
  /** Makes the copy the current save, then dismisses it. */
  keepCopy(id: string): Promise<void>;
  dismissCopy(id: string): Promise<void>;
  stop(): void;
}

interface KeyState {
  owner: string;
  /** Revision of the slot this device last saw (the next write's base). */
  rev: number;
  /** The local value (raw string) the server is known to hold, or null. */
  sent: string | null;
  /** The last local value observed, to notice changes. */
  seen: string | null;
  /** Local save time of `seen`. */
  at: number;
  dirty: boolean;
  /** A value the server refused (too large and the like); not retried until the value changes. */
  bad: string | null;
}

interface LinkState {
  token: string;
  familyId: string;
  deviceId: string;
  cursor: number;
  keys: Record<string, KeyState>;
}

interface Reply {
  status: number;
  body: any;
  retryAfter: number | null;
}

interface SlotJson {
  owner: string;
  game: string;
  key: string;
  value: object;
  revision: number;
}

interface ConflictNote {
  id: string;
  kept: 'yours' | 'theirs';
  client_at: number;
  device_name: string | null;
}

const MIN_PUT_GAP_MS = 2000;
const TICK_MS = 10_000;
const PULL_EVERY_MS = 30_000;
const MAX_BACKOFF_MS = 60_000;

class LinkLost extends Error {}
class Retry extends Error {}

export function createSaveSync(opts: SaveSyncOptions): SaveSync {
  if (!opts.apiBase) return inertSync();
  const storage: SaveStorage = opts.storage ?? localStorage;
  const doFetch: typeof fetch = opts.fetch ?? ((...a) => fetch(...a));
  const now = opts.now ?? (() => Date.now());
  const base = opts.apiBase!.replace(/\/+$/, '') + '/api/v1';
  const stateKey = `arcade-kit:saves:${opts.game}`;

  let link: LinkState | null = readLink();
  let stopped = false;
  let running: Promise<void> | null = null;
  let rerun: { force: boolean; pull: boolean } | null = null;
  let fails = 0;
  let backoffUntil = 0;
  let rateUntil = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const pushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const lastPut = new Map<string, number>();
  const copies = new Map<string, { key: string; copy: SaveCopy }>();
  let ticks = 0;

  function readLink(): LinkState | null {
    try {
      const raw = storage.getItem(stateKey);
      if (!raw) return null;
      const s = JSON.parse(raw) as LinkState;
      return s && typeof s.token === 'string' && s.keys ? s : null;
    } catch {
      return null;
    }
  }

  function persist(): void {
    try {
      if (link) storage.setItem(stateKey, JSON.stringify(link));
      else storage.removeItem(stateKey);
    } catch {
      /* storage full or blocked: the link lives on in memory */
    }
  }

  function owner(): string {
    return typeof opts.owner === 'function' ? opts.owner() : opts.owner;
  }

  function keyState(key: string): KeyState {
    const o = owner();
    let st = link!.keys[key];
    // A different owner is a different slot: start it fresh.
    if (!st || st.owner !== o) {
      st = link!.keys[key] = { owner: o, rev: 0, sent: null, seen: null, at: 0, dirty: false, bad: null };
    }
    return st;
  }

  function parseObject(raw: string | null): object | null {
    if (raw == null) return null;
    try {
      const v = JSON.parse(raw);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch {
      return null;
    }
  }

  /** Notices a local change by comparing storage with the last value seen. */
  function detect(key: string): void {
    if (!link) return;
    const st = keyState(key);
    const cur = storage.getItem(key);
    if (cur === st.seen) return;
    st.seen = cur;
    if (cur === st.sent || parseObject(cur) === null) return;
    st.at = now();
    st.dirty = true;
    st.bad = null;
  }

  function isDirty(key: string): boolean {
    return keyState(key).dirty;
  }

  async function api(method: string, path: string, body?: unknown, auth = true): Promise<Reply> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (auth && link) headers.authorization = 'Bearer ' + link.token;
    let res: Response;
    try {
      res = await doFetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      throw new Retry('offline');
    }
    let json: any = null;
    if (res.status !== 204) {
      try {
        json = await res.json();
      } catch {
        json = null;
      }
    }
    const ra = Number(res.headers.get('retry-after'));
    const reply: Reply = { status: res.status, body: json, retryAfter: Number.isFinite(ra) && ra > 0 ? ra : null };
    const code = json?.error?.code;
    if (res.status === 401 && auth && (code === 'token_revoked' || code === 'invalid_token')) {
      clearLink();
      throw new LinkLost('link lost');
    }
    if (res.status === 429) {
      rateUntil = now() + (reply.retryAfter ?? 5) * 1000;
      throw new Retry('rate limited');
    }
    if (res.status >= 500) throw new Retry('server error');
    return reply;
  }

  function clearLink(): void {
    link = null;
    persist();
    for (const t of pushTimers.values()) clearTimeout(t);
    pushTimers.clear();
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    copies.clear();
  }

  function slotPath(key: string, withOwner: boolean): string {
    const p = `/saves/${encodeURIComponent(opts.game)}/${encodeURIComponent(key)}`;
    return withOwner ? `${p}?owner=${encodeURIComponent(keyState(key).owner)}` : p;
  }

  /** Sends one dirty key. Follows the contract's in-flight rule. */
  async function push(key: string): Promise<void> {
    detect(key);
    const st = keyState(key);
    if (!st.dirty || st.bad === storage.getItem(key)) return;
    const cur = storage.getItem(key)!;
    const value = parseObject(cur)!;
    const res = await api('PUT', slotPath(key, false), {
      owner: st.owner,
      base_revision: st.rev,
      client_at: st.at,
      sent_at: now(),
      value,
    });
    lastPut.set(key, now());
    if (res.status !== 200) {
      // The server refused this value; wait for the game to change it.
      st.bad = cur;
      persist();
      return;
    }
    const slot = res.body.slot as SlotJson;
    const note = res.body.conflict as ConflictNote | undefined;
    // Did the game save again while the PUT was in flight?
    const changed = storage.getItem(key) !== cur;
    detect(key);
    if (note?.kept === 'theirs') {
      if (!changed) {
        const raw = JSON.stringify(slot.value);
        storage.setItem(key, raw);
        st.rev = slot.revision;
        st.sent = raw;
        st.seen = raw;
        st.dirty = false;
        persist();
        opts.onRemoteChange?.(key, slot.value);
      }
      // A newer local save keeps its old base: the next PUT clashes again and the
      // server keeps the other device's value as a copy, instead of overwriting it.
    } else {
      st.rev = slot.revision;
      if (!changed) {
        st.sent = cur;
        st.dirty = false;
      }
      persist();
    }
    if (note) await announce(key, note);
  }

  async function announce(key: string, note: ConflictNote): Promise<void> {
    if (!opts.onConflict) return;
    let list: SaveCopy[] = [];
    try {
      list = await listCopies(key);
    } catch (e) {
      if (e instanceof LinkLost) throw e;
    }
    const copy = list.find((c) => c.id === note.id);
    if (copy) opts.onConflict(key, copy);
  }

  async function listCopies(key: string): Promise<SaveCopy[]> {
    const res = await api('GET', slotPath(key, true));
    if (res.status !== 200) return [];
    const out: SaveCopy[] = (res.body.conflicts ?? []).map((c: any) => ({
      id: c.id,
      client_at: c.client_at,
      device_name: c.device_name ?? null,
      value: c.value,
    }));
    for (const c of out) copies.set(c.id, { key, copy: c });
    return out;
  }

  async function pull(): Promise<void> {
    let more = true;
    while (more) {
      const res = await api('GET', `/saves?after=${link!.cursor}`);
      if (res.status !== 200) throw new Retry('pull failed');
      for (const s of res.body.slots as SlotJson[]) {
        if (s.game !== opts.game || !opts.keys.includes(s.key) || s.owner !== owner()) continue;
        detect(s.key);
        const st = keyState(s.key);
        // Never adopt over a save that is not on the server yet: it goes up first.
        if (isDirty(s.key) || s.revision <= st.rev) continue;
        const raw = JSON.stringify(s.value);
        storage.setItem(s.key, raw);
        st.rev = s.revision;
        st.sent = raw;
        st.seen = raw;
        st.dirty = false;
        st.bad = null;
        opts.onRemoteChange?.(s.key, s.value);
      }
      link!.cursor = res.body.cursor;
      more = res.body.more === true;
      persist();
    }
  }

  async function cycle(force: boolean, doPull: boolean): Promise<void> {
    for (const key of opts.keys) {
      if (!link) return;
      detect(key);
      if (!isDirty(key) || keyState(key).bad === storage.getItem(key)) continue;
      const due = (lastPut.get(key) ?? -Infinity) + MIN_PUT_GAP_MS;
      if (!force && now() < due) {
        schedulePush(key);
        continue;
      }
      await push(key);
    }
    if (doPull && link) await pull();
  }

  /** One sync at a time; a request made meanwhile runs once more afterwards. */
  function run(force: boolean, doPull: boolean): Promise<void> {
    if (!link || stopped) return Promise.resolve();
    if (running) {
      rerun = { force: (rerun?.force ?? false) || force, pull: (rerun?.pull ?? false) || doPull };
      return running;
    }
    if (now() < rateUntil || (!force && now() < backoffUntil)) {
      scheduleRetry();
      return Promise.resolve();
    }
    running = (async () => {
      try {
        await cycle(force, doPull);
        fails = 0;
      } catch (e) {
        if (e instanceof Retry) {
          fails += 1;
          backoffUntil = now() + Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (fails - 1));
          scheduleRetry();
        } else if (!(e instanceof LinkLost)) {
          // An unexpected failure must never break the game.
          fails += 1;
          backoffUntil = now() + Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (fails - 1));
          scheduleRetry();
        }
      } finally {
        running = null;
        const again = rerun;
        rerun = null;
        if (again) void run(again.force, again.pull);
      }
    })();
    return running;
  }

  function scheduleRetry(): void {
    if (retryTimer || !link || stopped) return;
    const wait = Math.max(0, Math.max(backoffUntil, rateUntil) - now()) + 50;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void run(false, true);
    }, wait);
  }

  function schedulePush(key: string): void {
    if (pushTimers.has(key) || !link || stopped) return;
    const wait = Math.max(0, (lastPut.get(key) ?? -Infinity) + MIN_PUT_GAP_MS - now());
    pushTimers.set(
      key,
      setTimeout(() => {
        pushTimers.delete(key);
        void run(false, false);
      }, wait),
    );
  }

  function checkAll(): void {
    if (!link) return;
    for (const key of opts.keys) {
      detect(key);
      if (isDirty(key)) schedulePush(key);
    }
    persist();
  }

  const onVisibility = (): void => {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'visible') void run(false, true);
    else {
      checkAll();
      void run(true, false);
    }
  };
  const onPageHide = (): void => {
    checkAll();
    void run(true, false);
  };
  const timer = setInterval(() => {
    if (!link) return;
    checkAll();
    ticks += 1;
    const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
    if (visible && ticks % (PULL_EVERY_MS / TICK_MS) === 0) void run(false, true);
  }, TICK_MS);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);
  if (link) void run(false, true);

  return {
    async link(code, deviceName) {
      const res = await api('POST', '/devices/link', { code, device_name: deviceName }, false);
      if (res.status !== 201) {
        const err = new Error(res.body?.error?.message ?? 'link failed') as Error & { code?: string };
        err.code = res.body?.error?.code;
        throw err;
      }
      link = {
        token: res.body.device_token,
        familyId: res.body.family.id,
        deviceId: res.body.device.id,
        cursor: 0,
        keys: {},
      };
      fails = 0;
      backoffUntil = 0;
      // A save that exists before linking is older than anything the family
      // already stored: the stored game wins and this one is kept as a copy,
      // so a wiped device never overwrites progress with an empty game.
      for (const key of opts.keys) {
        const cur = storage.getItem(key);
        if (parseObject(cur) === null) continue;
        const st = keyState(key);
        st.seen = cur;
        st.at = 0;
        st.dirty = true;
      }
      persist();
      await run(true, true);
    },
    async unlink() {
      if (link) {
        try {
          await api('DELETE', '/devices/me');
        } catch {
          /* the link is cleared either way */
        }
      }
      clearLink();
    },
    linked: () => link !== null,
    saveNow(key) {
      if (!link || !opts.keys.includes(key)) return;
      detect(key);
      if (isDirty(key)) schedulePush(key);
      persist();
    },
    syncNow: () => run(true, true),
    async conflicts(key) {
      if (!link) return [];
      try {
        return await listCopies(key);
      } catch {
        return [];
      }
    },
    async keepCopy(id) {
      if (!link) return;
      let hit = copies.get(id);
      if (!hit) {
        for (const key of opts.keys) {
          await this.conflicts(key);
          hit = copies.get(id);
          if (hit) break;
        }
      }
      if (!hit) return;
      const { key, copy } = hit;
      storage.setItem(key, JSON.stringify(copy.value));
      detect(key); // a new local save, so it wins the next write
      await this.dismissCopy(id);
      opts.onRemoteChange?.(key, copy.value);
      saveSoon(key);
    },
    async dismissCopy(id) {
      copies.delete(id);
      if (!link) return;
      try {
        await api('DELETE', `/saves/conflicts/${encodeURIComponent(id)}`);
      } catch (e) {
        if (!(e instanceof Retry)) throw e;
      }
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      for (const t of pushTimers.values()) clearTimeout(t);
      pushTimers.clear();
      if (retryTimer) clearTimeout(retryTimer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
    },
  };

  function saveSoon(key: string): void {
    if (isDirty(key)) schedulePush(key);
    persist();
  }
}

/** What a game gets when it passes no `apiBase`: every call does nothing, nothing is scheduled. */
function inertSync(): SaveSync {
  return {
    async link() {
      throw new Error('save sync is off: no apiBase');
    },
    async unlink() {},
    linked: () => false,
    saveNow() {},
    async syncNow() {},
    async conflicts() {
      return [];
    },
    async keepCopy() {},
    async dismissCopy() {},
    stop() {},
  };
}
