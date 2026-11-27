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
  /** Needed only for prefix keys ("name*"); localStorage has both. */
  readonly length?: number;
  key?(index: number): string | null;
}

/** A copy of a save that lost a clash, kept by the server for 30 days. */
export interface SaveCopy {
  id: string;
  client_at: number;
  device_name: string | null;
  /** The saved value: the parsed JSON, or the raw string when it was not JSON. */
  value: unknown;
}

export interface SaveSyncOptions {
  /** Base address of the accounts service, e.g. "https://accounts.example". Empty or missing: sync stays fully off (no requests, no timers). */
  apiBase?: string;
  /** The game's registered id, e.g. "star-catch". */
  game: string;
  /**
   * The localStorage keys to sync. An entry ending in `*` is a prefix: a kit game that saves through
   * `arcade.save` keeps its saves under `arcade-kit:<gameId>:<player>:<key>`, so `arcade-kit:star-catch:*`
   * syncs them all. A prefix syncs only `<prefix><player>:<key>`, with something on each side of the first
   * `:` after the prefix; list any other key exactly. A kit prefix must be the game's own
   * (`arcade-kit:<game>:*`); a prefix that could match `arcade-kit:` keys of other games throws. Values that are not JSON objects (a number, a string) are wrapped for the server and
   * come back as the exact string the game stored.
   */
  keys: string[];
  /** "family", a profile id, or a function returning one. */
  owner: string | (() => string);
  storage?: SaveStorage;
  fetch?: typeof fetch;
  now?: () => number;
  /** A newer save arrived and is now in storage: the game reloads its state. */
  onRemoteChange?(key: string, value: unknown): void;
  /**
   * The save was deleted on another device (or by a parent) and is now gone from storage: the game
   * drops it from memory too. A game that keeps the old state and saves it again brings the save back.
   */
  onRemoteDelete?(key: string): void;
  /** A save lost a clash and the server kept it as a copy the game can offer. */
  onConflict?(key: string, copy: SaveCopy): void;
  /**
   * The accounts server refused this device's saves with 403 "scope": its token is made for another
   * game than `game`, so nothing of this game syncs. Called once per refused game id; show the player a
   * message (link again with a code made for this game).
   */
  onScopeRefused?(game: string): void;
}

/** A child of the family, as the accounts server shares it with a game. */
export interface SaveChild {
  id: string;
  nickname: string;
  color: string;
}

export interface SaveSync {
  /** Links this device with the 8-character code from a parent. Rejects with `.code` set on a bad code.
   * Pass `{ game }` (the game's id) to accept only a code made for that game: a code for the whole family or
   * another game rejects with `.code` "game_mismatch" and stays unused. A game on its own site should always pass it. */
  link(code: string, deviceName: string, options?: { game?: string }): Promise<void>;
  /** Removes this device from the family and clears the link. Local saves stay. */
  unlink(): Promise<void>;
  linked(): boolean;
  /**
   * The family's children (id, nickname, color), for a game that lets a child pick who is playing.
   * Use `id` as the save's owner. Rejects with `.code` "scope" when the accounts server refuses this
   * device (it is not allowed to read it), "offline" when the server cannot be reached and
   * "not_linked" before `link`.
   */
  children(): Promise<SaveChild[]>;
  /**
   * Deletes a save: removes it from storage now and from the family's other devices at the next sync.
   * Offline, the delete waits and goes up later. A newer game saved elsewhere is never lost: it stays,
   * or is kept as a copy (`onConflict`).
   */
  forget(key: string): Promise<void>;
  /** Tell the sync a save changed (call after the game's own setItem). */
  saveNow(key: string): void;
  /** Send changes and pull now. */
  syncNow(): Promise<void>;
  conflicts(key: string): Promise<SaveCopy[]>;
  /**
   * Makes the copy the current save, then dismisses it. The save it replaces (and any unsent one) is
   * kept by the server as a new copy. Rejects with `.code` "offline" when an unsent save cannot be sent
   * first; nothing changes then.
   */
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
  /** A delete (`forget`) not yet sent. */
  del?: boolean;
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
  /** null on a deleted slot. */
  value: unknown;
  revision: number;
  deleted?: boolean;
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
const MAX_RETRY_AFTER_S = 600;
const KEEPALIVE_MAX_BYTES = 60_000;
const RAW = '_arcadeRaw';

/** What the server stores: an object stays as it is; anything else is wrapped with its exact string. */
function toWire(raw: string): object {
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === 'object' && !Array.isArray(v) && !(RAW in v)) return v;
  } catch {
    /* not JSON: wrapped below */
  }
  return { [RAW]: raw };
}

/** The exact string to put back in storage. */
function fromWire(value: unknown): string {
  const v = value as Record<string, unknown> | null;
  if (v && typeof v === 'object' && Object.keys(v).length === 1 && typeof v[RAW] === 'string') return v[RAW] as string;
  return JSON.stringify(value);
}

/** A slot that holds no game: a tombstone, or a value that is missing. */
function isGone(s: SlotJson): boolean {
  return s.deleted === true || s.value === null || s.value === undefined;
}

/** What the game is told: the parsed save, or the raw string when it was not JSON. */
function view(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

class LinkLost extends Error {}
class Retry extends Error {}

function checkPrefixes(opts: SaveSyncOptions): void {
  const own = `arcade-kit:${opts.game}:`;
  for (const k of opts.keys) {
    if (!k.endsWith('*')) continue;
    const p = k.slice(0, -1);
    const kit = 'arcade-kit:';
    // Too broad (`*`, `arc*`) or inside the kit's area but not this game's: other games' saves and link states.
    const reachesKit = kit.startsWith(p) || (p.startsWith(kit) && p !== own);
    if (reachesKit) {
      throw new Error(`save sync: the prefix "${k}" is too wide; use "${own}*" for this game or a prefix outside "arcade-kit:"`);
    }
  }
}

export function createSaveSync(opts: SaveSyncOptions): SaveSync {
  checkPrefixes(opts);
  if (!opts.apiBase) return inertSync(opts);
  const storage: SaveStorage = opts.storage ?? localStorage;
  const doFetch: typeof fetch = opts.fetch ?? ((...a) => fetch(...a));
  const now = opts.now ?? (() => Date.now());
  const base = opts.apiBase!.replace(/\/+$/, '') + '/api/v1';
  const stateKey = `arcade-kit:saves:${opts.game}`;

  let link: LinkState | null = readLink();
  let stopped = false;
  let running: Promise<void> | null = null;
  let rerun: { force: boolean; pull: boolean } | null = null;
  let rerunDone: Promise<void> | null = null;
  let rerunResolve: ((p: Promise<void>) => void) | null = null;
  let fails = 0;
  let backoffUntil = 0;
  let rateUntil = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const pushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const lastPut = new Map<string, number>();
  /** Keys whose PUT is on the wire now. */
  const putting = new Set<string>();
  const copies = new Map<string, { key: string; copy: SaveCopy & { raw?: string } }>();
  let ticks = 0;
  let leaving = false;
  let quietKey: string | null = null;
  const prefixes = opts.keys.filter((k) => k.endsWith('*')).map((k) => k.slice(0, -1));
  const exact = opts.keys.filter((k) => !k.endsWith('*'));

  /**
   * Whether a key is one of the game's saves. The module's own link state never is.
   * Under a prefix only the kit's `<player>:<key>` shape counts, so the kit's
   * "who is playing" key (`<prefix>player`, no second `:`) stays on its device.
   */
  function matches(key: string): boolean {
    if (key === stateKey) return false;
    if (exact.includes(key)) return true;
    return prefixes.some((p) => {
      const i = key.indexOf(':', p.length);
      return key.startsWith(p) && i > p.length && i < key.length - 1;
    });
  }

  /** Every key to look at now: the exact keys, plus stored keys under a prefix. */
  function watched(): string[] {
    const out = new Set(exact.filter((k) => k !== stateKey));
    if (prefixes.length && storage.key && typeof storage.length === 'number') {
      for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (k !== null && matches(k)) out.add(k);
      }
    }
    for (const k of link ? Object.keys(link.keys) : []) if (matches(k)) out.add(k);
    return [...out];
  }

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

  /** Notices a local change by comparing storage with the last value seen. */
  function detect(key: string): void {
    if (!link) return;
    const st = keyState(key);
    const cur = storage.getItem(key);
    if (cur === st.seen) return;
    st.seen = cur;
    if (cur === st.sent || cur === null) return;
    st.at = now();
    st.dirty = true;
    st.bad = null;
  }

  function isDirty(key: string): boolean {
    return keyState(key).dirty;
  }

  let scopeTold = false;

  async function api(method: string, path: string, body?: unknown, auth = true): Promise<Reply> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (auth && link) headers.authorization = 'Bearer ' + link.token;
    let res: Response;
    try {
      const text = body === undefined ? undefined : JSON.stringify(body);
      const keepalive = leaving && (method === 'PUT' || method === 'DELETE') && text !== undefined && text.length < KEEPALIVE_MAX_BYTES;
      res = await doFetch(base + path, { method, headers, body: text, ...(keepalive ? { keepalive: true } : {}) });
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
    const reply: Reply = { status: res.status, body: json, retryAfter: Number.isFinite(ra) && ra > 0 ? Math.min(ra, MAX_RETRY_AFTER_S) : null };
    const code = json?.error?.code;
    if (res.status === 401 && auth && (code === 'token_revoked' || code === 'invalid_token')) {
      clearLink();
      throw new LinkLost('link lost');
    }
    if (res.status === 403 && code === 'scope' && !scopeTold) {
      scopeTold = true;
      opts.onScopeRefused?.(opts.game);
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
    const value = toWire(cur);
    putting.add(key);
    let res: Reply;
    try {
      res = await api('PUT', slotPath(key, false), {
        owner: st.owner,
        base_revision: st.rev,
        client_at: st.at,
        sent_at: now(),
        value,
      });
    } finally {
      putting.delete(key);
    }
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
    if (isGone(slot)) {
      // The slot is a tombstone and the delete was newer: this device's own game is the copy.
      if (!changed) {
        dropLocal(key, st, slot.revision);
        persist();
        opts.onRemoteDelete?.(key);
      }
      // A newer local save keeps its old base, like after a "theirs" reply.
    } else if (note?.kept === 'theirs') {
      if (!changed) {
        const raw = fromWire(slot.value);
        storage.setItem(key, raw);
        st.rev = slot.revision;
        st.sent = raw;
        st.seen = raw;
        st.dirty = false;
        persist();
        opts.onRemoteChange?.(key, view(raw));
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

  /** The save is gone elsewhere: remove it here and keep the tombstone's revision as the base. */
  function dropLocal(key: string, st: KeyState, revision: number): void {
    storage.removeItem(key);
    st.rev = revision;
    st.sent = null;
    st.seen = null;
    st.dirty = false;
    st.bad = null;
    st.del = false;
  }

  /** Sends one pending delete (`forget`). */
  async function pushDelete(key: string): Promise<void> {
    const st = keyState(key);
    if (!st.del) return;
    const res = await api('DELETE', slotPath(key, false), {
      owner: st.owner,
      base_revision: st.rev,
      client_at: st.at,
      sent_at: now(),
    });
    lastPut.set(key, now());
    if (res.status === 404) {
      // Already gone elsewhere: done. A later save creates the slot fresh.
      st.del = false;
      st.rev = 0;
      persist();
      return;
    }
    if (res.status !== 200 || !res.body?.slot) {
      // Refused (a removed child, a bad request): do not retry forever.
      st.del = false;
      persist();
      return;
    }
    const slot = res.body.slot as SlotJson;
    const note = res.body.conflict as ConflictNote | undefined;
    st.del = false;
    if (!isGone(slot) && (res.body.kept === 'theirs' || note?.kept === 'theirs')) {
      // The delete lost: another device saved a newer game. A save made meanwhile
      // here stays dirty with its old base; otherwise restore the other game.
      detect(key);
      if (!st.dirty) {
        const raw = fromWire(slot.value);
        storage.setItem(key, raw);
        st.rev = slot.revision;
        st.sent = raw;
        st.seen = raw;
        st.bad = null;
        persist();
        opts.onRemoteChange?.(key, view(raw));
      } else persist();
    } else {
      st.rev = slot.revision;
      st.sent = null;
      persist();
      // A save made since the delete builds on the tombstone: detect() marks it dirty.
      detect(key);
    }
    if (note) await announce(key, note);
  }

  async function announce(key: string, note: ConflictNote): Promise<void> {
    if (!opts.onConflict || key === quietKey) return;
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
    const out: (SaveCopy & { raw: string })[] = (res.body.conflicts ?? []).filter((c: any) => c.value !== null && c.value !== undefined).map((c: any) => ({
      id: c.id,
      client_at: c.client_at,
      device_name: c.device_name ?? null,
      value: view(fromWire(c.value)),
      raw: fromWire(c.value),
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
        if (s.game !== opts.game || !matches(s.key) || s.owner !== owner()) continue;
        detect(s.key);
        const st = keyState(s.key);
        // Never adopt over a save that is not on the server yet: it goes up first.
        if (s.revision <= st.rev) continue;
        if (isGone(s)) {
          // Deleted elsewhere. A save not sent yet goes up first (it wins or becomes a copy).
          if (isDirty(s.key)) continue;
          const wasThere = storage.getItem(s.key) !== null;
          dropLocal(s.key, st, s.revision);
          if (wasThere) opts.onRemoteDelete?.(s.key);
          continue;
        }
        if (isDirty(s.key) || st.del) continue;
        const raw = fromWire(s.value);
        storage.setItem(s.key, raw);
        st.rev = s.revision;
        st.sent = raw;
        st.seen = raw;
        st.dirty = false;
        st.bad = null;
        opts.onRemoteChange?.(s.key, view(raw));
      }
      link!.cursor = res.body.cursor;
      more = res.body.more === true;
      persist();
    }
  }

  async function cycle(force: boolean, doPull: boolean): Promise<void> {
    for (const key of watched()) {
      if (!link) return;
      detect(key);
      const pending = keyState(key).del === true;
      if (!pending && (!isDirty(key) || keyState(key).bad === storage.getItem(key))) continue;
      const due = (lastPut.get(key) ?? -Infinity) + MIN_PUT_GAP_MS;
      if (!force && now() < due) {
        schedulePush(key);
        continue;
      }
      if (pending) {
        await pushDelete(key);
        detect(key);
        if (!isDirty(key) || keyState(key).bad === storage.getItem(key)) continue;
        if (!force) {
          schedulePush(key);
          continue;
        }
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
      rerunDone ??= new Promise<void>((r) => (rerunResolve = r));
      return rerunDone;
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
        const resolve = rerunResolve;
        rerun = null;
        rerunDone = null;
        rerunResolve = null;
        if (again) resolve?.(run(again.force, again.pull));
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
    for (const key of watched()) {
      detect(key);
      if (isDirty(key) || keyState(key).del) schedulePush(key);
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
    leaving = true;
    void run(true, false).finally(() => {
      leaving = false;
    });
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
    async children() {
      if (!link) throw Object.assign(new Error('not linked'), { code: 'not_linked' });
      let res: Reply;
      try {
        res = await api('GET', '/children');
      } catch (e) {
        if (e instanceof LinkLost) throw Object.assign(new Error('link lost'), { code: 'not_linked' });
        throw Object.assign(new Error('offline'), { code: 'offline' });
      }
      if (res.status !== 200 || !Array.isArray(res.body?.children)) {
        const err = new Error(res.body?.error?.message ?? 'children failed') as Error & { code?: string };
        err.code = res.body?.error?.code ?? 'failed';
        throw err;
      }
      return res.body.children as SaveChild[];
    },
    async link(code, deviceName, options) {
      const res = await api('POST', '/devices/link', { code, device_name: deviceName, ...(options?.game ? { game: options.game } : {}) }, false);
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
      for (const key of watched()) {
        const cur = storage.getItem(key);
        if (cur === null) continue;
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
          await run(true, false); // send deletes still waiting
          await api('DELETE', '/devices/me');
        } catch {
          /* the link is cleared either way */
        }
      }
      clearLink();
    },
    linked: () => link !== null,
    saveNow(key) {
      if (!link || !matches(key)) return;
      detect(key);
      if (isDirty(key)) schedulePush(key);
      persist();
    },
    async forget(key) {
      if (!matches(key)) return;
      if (!link) {
        storage.removeItem(key);
        return;
      }
      detect(key);
      const st = keyState(key);
      storage.removeItem(key);
      st.seen = null;
      st.dirty = false;
      st.bad = null;
      st.at = now();
      // Only a save the server may hold needs a delete; a never-synced key has nothing to remove.
      st.del = st.rev > 0 || st.sent !== null || putting.has(key);
      st.sent = null;
      persist();
      if (st.del) await run(true, false);
    },
    syncNow: () => run(true, true),
    conflicts: (key) => conflictsOf(key),
    keepCopy: (id) => keep(id),
    dismissCopy: (id) => dismiss(id),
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

  async function conflictsOf(key: string): Promise<SaveCopy[]> {
    if (!link) return [];
    try {
      return await listCopies(key);
    } catch {
      return [];
    }
  }

  async function dismiss(id: string): Promise<void> {
    copies.delete(id);
    if (!link) return;
    try {
      await api('DELETE', `/saves/conflicts/${encodeURIComponent(id)}`);
    } catch (e) {
      if (!(e instanceof Retry) && !(e instanceof LinkLost)) throw e;
    }
  }

  async function keep(id: string): Promise<void> {
    if (!link) return;
    let hit = copies.get(id);
    if (!hit) {
      for (const key of watched()) {
        await conflictsOf(key);
        hit = copies.get(id);
        if (hit) break;
      }
    }
    if (!hit || !link) return;
    // The current save goes up first, so replacing it never loses it.
    quietKey = hit.key;
    try {
      await keepFlow(id, hit.key, hit.copy);
    } finally {
      quietKey = null;
    }
  }

  async function keepFlow(id: string, key: string, copy: SaveCopy & { raw?: string }): Promise<void> {
    detect(key);
    if (isDirty(key)) {
      await run(true, false);
      detect(key);
      if (!link) return;
      if (isDirty(key)) {
        const err = new Error('the save in progress could not be sent yet') as Error & { code?: string };
        err.code = keyState(key).bad === storage.getItem(key) ? 'refused' : 'offline';
        throw err;
      }
    }
    const st = keyState(key);
    const raw = copy.raw ?? fromWire(copy.value);
    storage.setItem(key, raw);
    st.seen = raw;
    st.at = now();
    st.dirty = true;
    st.bad = null;
    // An old base makes the next write a clash that the restored save wins on time:
    // the server keeps the save it replaces as a copy.
    st.rev = Math.max(0, st.rev - 1);
    persist();
    opts.onRemoteChange?.(key, view(raw));
    await run(true, false);
    if (!isDirty(key)) await dismiss(id);
  }
}

/** What a game gets when it passes no `apiBase`: every call does nothing, nothing is scheduled. */
function inertSync(opts: SaveSyncOptions): SaveSync {
  return {
    async link(): Promise<void> {
      throw new Error('save sync is off: no apiBase');
    },
    async unlink() {},
    linked: () => false,
    async children() {
      throw Object.assign(new Error('save sync is off: no apiBase'), { code: 'not_linked' });
    },
    saveNow() {},
    async syncNow() {},
    async conflicts() {
      return [];
    },
    async forget(key) {
      // Sync is off, but the game still asked for the save to go: remove it from its own storage.
      const listed = opts.keys.some((k) => (k.endsWith('*') ? key.startsWith(k.slice(0, -1)) : k === key));
      if (listed) (opts.storage ?? localStorage).removeItem(key);
    },
    async keepCopy() {},
    async dismissCopy() {},
    stop() {},
  };
}
