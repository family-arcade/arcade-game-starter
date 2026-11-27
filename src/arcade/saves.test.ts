import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSaveSync, type SaveCopy, type SaveStorage, type SaveSync } from './saves';

const GAME = 'star-catch';
const KEY = 'arcade-kit:star-catch:Ana:progress';
const API = 'https://accounts.test';

// ---- A fake server that follows the contract's "Save slots" section ----

interface Slot { value: object | null; revision: number; at: number; device: string; seq: number; deleted?: boolean }
interface Copy { id: string; value: object; at: number; device: string }

class FakeServer {
  slots = new Map<string, Slot>();
  copies = new Map<string, Copy[]>();
  tokens = new Map<string, string>(); // token -> device id
  names = new Map<string, string>();
  codes = new Set<string>();
  seq = 0;
  n = 0;
  offline = false;
  retryAfter = 7;
  keepalives: boolean[] = [];
  rate = 0; // answer this many next PUTs with 429
  revoked = new Set<string>();
  deleteStatus = 0; // answer every DELETE of a slot with this status
  deletes: { base: number; at: number }[] = [];
  puts: { base: number; value: any; sent_at?: number; at: number }[] = [];
  gate: { match: string; wait: Promise<void> } | null = null;
  rateKeys = new Set<string>(); // PUTs for these keys get a 429
  refuse = 0; // answer this many next PUTs with 413
  codeGame: string | null = null; // the game the next codes are made for
  listChildren = true; // GET /children answers the list; false answers 403 scope
  refuseScope = false; // saves answer 403 scope
  pageSize = 0; // when set, GET /saves answers this many slots at a time
  foreign: { owner: string; key: string; value: object; revision: number }[] = []; // slots of another owner

  newCode(): string {
    const code = 'CODE' + ++this.n;
    this.codes.add(code);
    return code;
  }

  json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
    return new Response(body === null ? null : JSON.stringify(body), { status, headers });
  }

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    if (this.offline) throw new TypeError('network down');
    const u = new URL(url);
    const path = u.pathname.replace('/api/v1', '');
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body as string) : null;
    if (this.gate && method === this.gate.match.split(' ')[0] && path.startsWith(this.gate.match.split(' ')[1])) {
      const g = this.gate;
      this.gate = null;
      await g.wait;
    }
    if (method === 'POST' && path === '/devices/link') {
      if (body.game && body.game !== this.codeGame) return this.json(422, { error: { code: 'game_mismatch', message: 'no' } });
      if (!this.codes.delete(body.code)) return this.json(422, { error: { code: 'invalid_code', message: 'bad' } });
      const id = 'dev' + ++this.n;
      const token = 'dt_secret' + this.n;
      this.tokens.set(token, id);
      this.names.set(id, body.device_name);
      return this.json(201, { device_token: token, device: { id, name: body.device_name }, family: { id: 'fam1', name: 'F' } });
    }
    const token = String((init.headers as Record<string, string>)?.authorization ?? '').replace('Bearer ', '');
    const device = this.tokens.get(token);
    if (!device || this.revoked.has(token)) {
      return this.json(401, { error: { code: device ? 'token_revoked' : 'invalid_token', message: 'no' } });
    }
    if (method === 'DELETE' && path === '/devices/me') {
      this.revoked.add(token);
      return this.json(204, null);
    }
    if (this.refuseScope && path.startsWith('/saves')) return this.json(403, { error: { code: 'scope', message: 'no' } });
    if (method === 'PUT' || (method === 'DELETE' && path.startsWith('/saves/') && !path.startsWith('/saves/conflicts/'))) this.keepalives.push((init as { keepalive?: boolean }).keepalive === true);
    const list = this.copies;
    if (method === 'PUT' && path.startsWith('/saves/')) {
      if (this.refuse > 0) {
        this.refuse -= 1;
        return this.json(413, { error: { code: 'too_large', message: 'big' } });
      }
      if (this.rateKeys.has(decodeURIComponent(path.split('/')[3]))) {
        return this.json(429, { error: { code: 'rate_limited', message: 'slow' } }, { 'retry-after': '7' });
      }
      if (this.rate > 0) {
        this.rate -= 1;
        return this.json(429, { error: { code: 'rate_limited', message: 'slow' } }, { 'retry-after': String(this.retryAfter) });
      }
      const key = decodeURIComponent(path.split('/')[3]);
      const now = Date.now();
      const at = Math.max(0, Math.min(body.client_at + (body.sent_at === undefined ? 0 : now - body.sent_at), now + 300_000));
      this.puts.push({ base: body.base_revision, value: body.value, sent_at: body.sent_at, at });
      const slot = this.slots.get(key);
      const keep = (c: Copy) => {
        const cs = list.get(key) ?? [];
        if (JSON.stringify(slot?.value) === JSON.stringify(body.value)) return null;
        cs.push(c);
        list.set(key, cs.slice(-10));
        return c;
      };
      const out = (s: Slot, conflict?: { id: string; kept: string }) =>
        this.json(200, { slot: { owner: body.owner, game: GAME, key, value: s.value, revision: s.revision, client_at: s.at, seq: s.seq, deleted: s.deleted === true }, ...(conflict ? { conflict: { ...conflict, client_at: 0, device_name: null } } : {}) });
      const write = (rev: number) => {
        const s: Slot = { value: body.value, revision: rev, at, device, seq: ++this.seq };
        this.slots.set(key, s);
        return s;
      };
      // Revisions start at the slot's seq, like the real server: never assume 1.
      if (!slot) return out(write(this.seq + 1));
      if (slot.revision === body.base_revision) return out(write(slot.revision + 1));
      if (slot.device === device && JSON.stringify(slot.value) === JSON.stringify(body.value)) return out(slot);
      if (at >= slot.at) {
        const c = slot.deleted ? null : keep({ id: 'c' + ++this.n, value: slot.value!, at: slot.at, device: slot.device });
        return out(write(slot.revision + 1), c ? { id: c.id, kept: 'yours' } : undefined);
      }
      const c = keep({ id: 'c' + ++this.n, value: body.value, at, device });
      return out(slot, c ? { id: c.id, kept: 'theirs' } : undefined);
    }
    if (method === 'DELETE' && path.startsWith('/saves/') && !path.startsWith('/saves/conflicts/')) {
      const key = decodeURIComponent(path.split('/')[3]);
      if (this.rateKeys.has(key)) return this.json(429, { error: { code: 'rate_limited', message: 'slow' } }, { 'retry-after': '7' });
      const now = Date.now();
      const at = Math.max(0, Math.min(body.client_at + (body.sent_at === undefined ? 0 : now - body.sent_at), now + 300_000));
      this.deletes.push({ base: body.base_revision, at });
      if (this.deleteStatus) return this.json(this.deleteStatus, { error: { code: 'refused', message: 'no' } });
      const slot = this.slots.get(key);
      if (!slot) return this.json(404, { error: { code: 'not_found', message: 'no' } });
      const view = (s: Slot) => ({ owner: body.owner, game: GAME, key, value: s.value, revision: s.revision, client_at: s.at, seq: s.seq, deleted: s.deleted === true });
      if (slot.deleted) return slot.device === device ? this.json(200, { slot: view(slot) }) : this.json(404, { error: { code: 'not_found', message: 'no' } });
      let conflict: object | undefined;
      if (slot.revision !== body.base_revision) {
        if (at < slot.at) return this.json(200, { slot: view(slot), kept: 'theirs' });
        const id = 'c' + ++this.n;
        const cs = this.copies.get(key) ?? [];
        cs.push({ id, value: slot.value!, at: slot.at, device: slot.device });
        this.copies.set(key, cs);
        conflict = { id, kept: 'yours', client_at: slot.at, device_name: null };
      }
      const t: Slot = { value: null, revision: slot.revision + 1, at, device, seq: ++this.seq, deleted: true };
      this.slots.set(key, t);
      return this.json(200, { slot: view(t), ...(conflict ? { conflict } : {}) });
    }
    if (method === 'GET' && path === '/saves') {
      const after = Number(u.searchParams.get('after'));
      const all = [...this.slots.entries()]
        .filter(([, s]) => s.seq > after)
        .sort((x, y) => x[1].seq - y[1].seq)
        .map(([key, s]) => ({ owner: 'family', game: GAME, key, value: s.value, revision: s.revision, seq: s.seq, deleted: s.deleted === true }));
      const foreign = this.foreign.map((f) => ({ ...f, game: GAME, seq: this.seq + 1 }));
      const slots = this.pageSize ? all.slice(0, this.pageSize) : [...all, ...foreign];
      const more = this.pageSize > 0 && all.length > this.pageSize;
      const cursor = more ? slots[slots.length - 1].seq : this.seq;
      return this.json(200, { slots: this.pageSize ? slots : slots, cursor, more });
    }
    if (method === 'GET' && path.startsWith('/saves/')) {
      const key = decodeURIComponent(path.split('/')[3]);
      const s = this.slots.get(key);
      if (!s) return this.json(404, { error: { code: 'not_found', message: 'no' } });
      const conflicts = (this.copies.get(key) ?? []).map((c) => ({ id: c.id, value: c.value, client_at: c.at, device_name: this.names.get(c.device) ?? null }));
      return this.json(200, { slot: { key, revision: s.revision, deleted: s.deleted === true }, conflicts, ...(s.deleted ? { deleted: true } : {}) });
    }
    if (method === 'GET' && path === '/children') {
      if (this.listChildren) return this.json(200, { children: [{ id: 'p-1', nickname: 'Robin', color: '#e11d48' }] });
      return this.json(403, { error: { code: 'scope', message: 'no' } });
    }
    if (method === 'DELETE' && path.startsWith('/saves/conflicts/')) {
      const id = path.split('/')[3];
      for (const [k, cs] of this.copies) this.copies.set(k, cs.filter((c) => c.id !== id));
      return this.json(204, null);
    }
    return this.json(404, { error: { code: 'not_found', message: 'no' } });
  };
}

function memoryStorage(): SaveStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k)! : null),
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
    get length() {
      return data.size;
    },
    key: (i) => [...data.keys()][i] ?? null,
  };
}

interface Device {
  sync: SaveSync;
  storage: ReturnType<typeof memoryStorage>;
  remote: unknown[];
  conflicts: SaveCopy[];
  deleted: string[];
  /** true: this device cannot reach the server (the others can). */
  off: boolean;
  play(value: object): void;
  read(): any;
}

function device(server: FakeServer, seed?: object, extra: Partial<Parameters<typeof createSaveSync>[0]> = {}): Device {
  const storage = memoryStorage();
  if (seed) storage.setItem(KEY, JSON.stringify(seed));
  const d: Device = {
    storage,
    remote: [],
    conflicts: [],
    deleted: [],
    off: false,
    sync: createSaveSync({
      apiBase: API,
      game: GAME,
      keys: [KEY],
      owner: 'family',
      storage,
      fetch: ((u: string, i: RequestInit) => (d.off ? Promise.reject(new TypeError('offline')) : server.fetch(u, i))) as unknown as typeof fetch,
      onRemoteDelete: (k) => void d.deleted.push(k),
      onRemoteChange: (_k, v) => void d.remote.push(v),
      onConflict: (_k, c) => void d.conflicts.push(c),
      ...extra,
    }),
    play(value) {
      storage.setItem(KEY, JSON.stringify(value));
      d.sync.saveNow(KEY);
    },
    read: () => JSON.parse(storage.getItem(KEY) ?? 'null'),
  };
  return d;
}

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('save sync', () => {
  let server: FakeServer;
  let spies: ReturnType<typeof vi.spyOn>[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    server = new FakeServer();
    spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
  });
  afterEach(() => {
    for (const s of spies) s.mockRestore();
    vi.useRealTimers();
  });

  async function linked(seed?: object): Promise<Device> {
    const d = device(server, seed);
    await d.sync.link(server.newCode(), 'Tablet');
    return d;
  }

  it('lists the children, and reports a refused device as scope', async () => {
    const a = await linked();
    expect(await a.sync.children()).toEqual([{ id: 'p-1', nickname: 'Robin', color: '#e11d48' }]);
    server.listChildren = false;
    await expect(a.sync.children()).rejects.toMatchObject({ code: 'scope' });
    const b = device(server);
    await expect(b.sync.children()).rejects.toMatchObject({ code: 'not_linked' });
  });

  it('tells the game once when its saves are refused with scope', async () => {
    const refused: string[] = [];
    const d = device(server, undefined, { onScopeRefused: (g: string) => void refused.push(g) });
    await d.sync.link(server.newCode(), 'Tablet');
    server.refuseScope = true;
    d.play({ stars: 9 });
    await d.sync.syncNow();
    await d.sync.syncNow();
    expect(refused).toEqual([GAME]);
  });

  it('link with a game refuses a code of another scope', async () => {
    const d = device(server);
    await expect(d.sync.link(server.newCode(), 'Tablet', { game: GAME })).rejects.toMatchObject({ code: 'game_mismatch' });
    expect(d.sync.linked()).toBe(false);
    server.codeGame = GAME;
    await d.sync.link(server.newCode(), 'Tablet', { game: GAME });
    expect(d.sync.linked()).toBe(true);
  });

  it('uploads existing local saves on the first link', async () => {
    const a = await linked({ stars: 3 });
    expect(a.sync.linked()).toBe(true);
    expect(server.slots.get(KEY)?.value).toEqual({ stars: 3 });
    expect(server.puts[0].base).toBe(0);
    expect(server.puts[0].sent_at).toBe(Date.now());
    a.sync.stop();
  });

  it('a second device gets the first one\'s save', async () => {
    const a = await linked({ stars: 3 });
    const b = await linked();
    expect(b.read()).toEqual({ stars: 3 });
    expect(b.remote).toEqual([{ stars: 3 }]);
    a.sync.stop();
    b.sync.stop();
  });

  it('a wiped device that saved a fresh game before linking gets the stored game back', async () => {
    const a = await linked();
    a.play({ stars: 3 });
    await tick(5000);
    const b = await linked({ stars: 0 });
    expect(b.read()).toEqual({ stars: 3 });
    expect(server.slots.get(KEY)?.value).toEqual({ stars: 3 });
    expect(b.conflicts.length).toBe(1);
    a.sync.stop();
    b.sync.stop();
  });

  it('keepCopy brings back the other save and the server keeps the save it replaces', async () => {
    const a = await linked({ stars: 3 });
    await tick(3000);
    a.play({ stars: 3, played: 'after link' });
    await tick(60_000);
    const t = await linked({ stars: 40 });
    expect(t.conflicts.map((c) => c.value)).toEqual([{ stars: 40 }]);
    expect(t.read()).toEqual({ stars: 3, played: 'after link' });
    await t.sync.keepCopy(t.conflicts[0].id);
    await tick(3000);
    expect(server.slots.get(KEY)?.value).toEqual({ stars: 40 });
    expect((server.copies.get(KEY) ?? []).map((c) => c.value)).toEqual([{ stars: 3, played: 'after link' }]);
    expect(t.conflicts).toHaveLength(1); // the replaced save is not announced as a new prompt
    a.sync.stop();
    t.sync.stop();
  });

  it('keepCopy over a save not sent yet sends that save first, so the server keeps it as a copy', async () => {
    const a = await linked({ n: 1 });
    const b = await linked();
    await tick(3000);
    server.offline = true;
    b.play({ who: 'B' });
    await tick(1000);
    a.play({ who: 'A' });
    server.offline = false;
    await a.sync.syncNow();
    await b.sync.syncNow();
    const id = b.conflicts[0].id;
    b.play({ who: 'A', n: 3, note: 'played on after adopting' }); // not sent yet
    await b.sync.keepCopy(id);
    await tick(3000);
    expect(server.slots.get(KEY)?.value).toEqual({ who: 'B' });
    expect(JSON.stringify([...(server.copies.get(KEY) ?? [])])).toContain('played on after adopting');
    a.sync.stop();
    b.sync.stop();
  });

  it('keepCopy offline changes nothing and says so', async () => {
    const a = await linked({ n: 1 });
    const b = await linked();
    await tick(3000);
    server.offline = true;
    b.play({ who: 'B' });
    await tick(1000);
    a.play({ who: 'A' });
    server.offline = false;
    await a.sync.syncNow();
    await b.sync.syncNow();
    const id = b.conflicts[0].id;
    b.play({ note: 'unsent' });
    server.offline = true;
    await expect(b.sync.keepCopy(id)).rejects.toMatchObject({ code: 'offline' });
    expect(b.read()).toEqual({ note: 'unsent' });
    a.sync.stop();
    b.sync.stop();
  });

  it('a save made while a clean PUT is in flight still goes up', async () => {
    const a = await linked({ n: 1 });
    await tick(3000);
    let release!: () => void;
    server.gate = { match: 'PUT /saves', wait: new Promise<void>((r) => (release = r)) };
    a.play({ n: 2 });
    await tick(10);
    a.play({ n: 3 }); // saved while n:2 is on the wire
    release();
    await tick(15_000);
    expect(server.slots.get(KEY)?.value).toEqual({ n: 3 });
    a.sync.stop();
  });

  it('syncs a kit game\'s keys by prefix, wraps non-object values and returns the exact string', async () => {
    const prefix = 'arcade-kit:star-catch:Ana:';
    const make = (seed: Record<string, string>) => {
      const storage = memoryStorage();
      for (const [k, v] of Object.entries(seed)) storage.setItem(k, v);
      const remote: [string, unknown][] = [];
      const sync = createSaveSync({
        apiBase: API, game: GAME, keys: ['arcade-kit:star-catch:*'], owner: 'family', storage,
        fetch: server.fetch as unknown as typeof fetch, onRemoteChange: (k, v) => void remote.push([k, v]),
      });
      return { storage, sync, remote };
    };
    const a = make({ [prefix + 'best']: '12', [prefix + 'name']: '"Ana"', [prefix + 'run']: '{"level":4}', 'other-game': '5' });
    await a.sync.link(server.newCode(), 'A');
    expect(server.slots.get(prefix + 'best')?.value).toEqual({ _arcadeRaw: '12' });
    expect(server.slots.get(prefix + 'run')?.value).toEqual({ level: 4 });
    expect(server.slots.has('other-game')).toBe(false);
    const b = make({});
    await b.sync.link(server.newCode(), 'B');
    expect(b.storage.getItem(prefix + 'best')).toBe('12');
    expect(b.storage.getItem(prefix + 'name')).toBe('"Ana"');
    expect(b.storage.getItem(prefix + 'run')).toBe('{"level":4}');
    expect(b.remote).toContainEqual([prefix + 'best', 12]);
    // a later save through the game's own storage call is noticed without saveNow
    a.storage.setItem(prefix + 'best', '15');
    await tick(12_000);
    expect(server.slots.get(prefix + 'best')?.value).toEqual({ _arcadeRaw: '15' });
    a.sync.stop();
    b.sync.stop();
  });

  // ---- Kit games: keys under a prefix ----

  const PREFIX_KEYS = ['arcade-kit:star-catch:*'];
  const PLAYER = 'arcade-kit:star-catch:player';
  const ANA = 'arcade-kit:star-catch:Ana:';
  const BEN = 'arcade-kit:star-catch:Ben:';

  function kitDevice(seed: Record<string, string>, game = GAME, keys = PREFIX_KEYS) {
    const storage = memoryStorage();
    for (const [k, v] of Object.entries(seed)) storage.setItem(k, v);
    const remote: [string, unknown][] = [];
    const conflicts: [string, SaveCopy][] = [];
    const sync = createSaveSync({
      apiBase: API, game, keys, owner: 'family', storage,
      fetch: server.fetch as unknown as typeof fetch,
      onRemoteChange: (k, v) => void remote.push([k, v]),
      onConflict: (k, c) => void conflicts.push([k, c]),
    });
    return { storage, sync, remote, conflicts };
  }

  it('never syncs the kit\'s "who is playing" key: one device picking a player leaves the others alone', async () => {
    const tablet = kitDevice({ [PLAYER]: 'Ana', [ANA + 'progress']: '{"level":2}' });
    await tablet.sync.link(server.newCode(), 'Tablet');
    const laptop = kitDevice({ [PLAYER]: 'Ben', [BEN + 'progress']: '{"level":1}' });
    await laptop.sync.link(server.newCode(), 'Laptop');
    expect(server.slots.has(PLAYER)).toBe(false);
    expect(laptop.storage.getItem(PLAYER)).toBe('Ben');
    expect(laptop.conflicts).toEqual([]);
    // the tablet picks a player again and the laptop keeps its own
    tablet.storage.setItem(PLAYER, 'Ana');
    tablet.storage.setItem(ANA + 'progress', '{"level":3}');
    await tick(12_000);
    await laptop.sync.syncNow();
    expect(server.slots.has(PLAYER)).toBe(false);
    expect(laptop.storage.getItem(PLAYER)).toBe('Ben');
    // each child's save arrives on the other device under that child's own key
    expect(laptop.storage.getItem(ANA + 'progress')).toBe('{"level":3}');
    expect(laptop.storage.getItem(BEN + 'progress')).toBe('{"level":1}');
    tablet.sync.stop();
    laptop.sync.stop();
  });

  it('syncs only keys shaped <prefix><player>:<key>', async () => {
    const d = kitDevice({ [PLAYER]: 'Ana', 'arcade-kit:star-catch:': 'x', [ANA + 'best']: '4', 'arcade-kit:star-catch:lone': '1', [ANA]: '2' });
    await d.sync.link(server.newCode(), 'Tablet');
    expect([...server.slots.keys()]).toEqual([ANA + 'best']);
    d.sync.stop();
  });

  it('never syncs its own link state, even when the game id is "saves"', async () => {
    const own = 'arcade-kit:saves:saves';
    for (const keys of [['arcade-kit:saves:*'], [own]]) {
      server = new FakeServer();
      const d = kitDevice({ 'arcade-kit:saves:Ana:best': '2' }, 'saves', keys);
      await d.sync.link(server.newCode(), 'Tablet');
      d.storage.setItem(own, d.storage.getItem(own) ?? '');
      await tick(40_000);
      expect([...server.slots.keys()].filter((k) => k === own)).toEqual([]);
      expect(server.puts.some((p) => JSON.stringify(p.value).includes('dt_secret'))).toBe(false);
      d.sync.stop();
    }
  });

  it('saveNow sends a key under a prefix within seconds, not at the next tick', async () => {
    const d = kitDevice({ [ANA + 'best']: '1' });
    await d.sync.link(server.newCode(), 'Tablet');
    await tick(3000);
    d.storage.setItem(ANA + 'best', '9');
    d.sync.saveNow(ANA + 'best');
    await tick(2100);
    expect(server.slots.get(ANA + 'best')?.value).toEqual({ _arcadeRaw: '9' });
    d.sync.stop();
  });

  it('returns look-alike values byte for byte', async () => {
    const values = [
      '{"_arcadeRaw":"12"}',
      '{"_arcadeRaw":"12","stars":3}',
      '{"_arcadeRaw":12}',
      '"{\\"_arcadeRaw\\":\\"1\\"}"',
      '[{"_arcadeRaw":"1"}]',
      '{"a":{"_arcadeRaw":"1"}}',
      'null', 'true', '""', 'not json', '0', '"Ana"',
    ];
    const seed: Record<string, string> = {};
    values.forEach((v, i) => (seed[ANA + 'k' + i] = v));
    const a = kitDevice(seed);
    await a.sync.link(server.newCode(), 'A');
    const b = kitDevice({});
    await b.sync.link(server.newCode(), 'B');
    values.forEach((v, i) => expect(b.storage.getItem(ANA + 'k' + i)).toBe(v));
    const puts = server.puts.length;
    await tick(40_000);
    expect(server.puts.length).toBe(puts); // B did not echo anything back
    a.sync.stop();
    b.sync.stop();
  });

  it('a refused value is not sent again until the game changes it', async () => {
    const a = await linked({ stars: 1 });
    await tick(3000);
    server.refuse = 1;
    a.play({ stars: 2 });
    await tick(2100);
    const sent = server.puts.length;
    await tick(120_000);
    expect(server.puts.length).toBe(sent);
    expect(server.slots.get(KEY)?.value).toEqual({ stars: 1 });
    a.play({ stars: 3 });
    await tick(3000);
    expect(server.slots.get(KEY)?.value).toEqual({ stars: 3 });
    a.sync.stop();
  });

  it('keepCopy tells why it cannot restore: a refused save says "refused"', async () => {
    const a = await linked({ stars: 1 });
    const b = await linked();
    await tick(3000);
    server.offline = true;
    b.play({ who: 'B' });
    await tick(1000);
    a.play({ who: 'A' });
    server.offline = false;
    await a.sync.syncNow();
    await b.sync.syncNow();
    const id = b.conflicts[0].id;
    server.refuse = 1;
    b.play({ note: 'too big' });
    await expect(b.sync.keepCopy(id)).rejects.toMatchObject({ code: 'refused' });
    a.sync.stop();
    b.sync.stop();
  });

  it('keepCopy leaves the copy in the list until the restored save is on the server', async () => {
    const a = await linked({ stars: 1 });
    const b = await linked();
    await tick(3000);
    server.offline = true;
    b.play({ who: 'B' });
    await tick(1000);
    a.play({ who: 'A' });
    server.offline = false;
    await a.sync.syncNow();
    await b.sync.syncNow();
    const id = b.conflicts[0].id;
    server.rate = 1; // the restored save is turned away once
    await b.sync.keepCopy(id);
    expect(b.read()).toEqual({ who: 'B' });
    expect((await b.sync.conflicts(KEY)).map((c) => c.id)).toContain(id);
    await tick(70_000);
    expect(server.slots.get(KEY)?.value).toEqual({ who: 'B' });
    a.sync.stop();
    b.sync.stop();
  });

  it('keepCopy silences only the key it restores: another key that loses a clash still prompts', async () => {
    const a = kitDevice({ [ANA + 'progress']: '{"level":1}', [ANA + 'best']: '1' });
    await a.sync.link(server.newCode(), 'A');
    const b = kitDevice({});
    await b.sync.link(server.newCode(), 'B');
    await tick(3000);
    server.offline = true;
    b.storage.setItem(ANA + 'progress', '{"level":2}');
    b.storage.setItem(ANA + 'best', '5'); // older than A's, and it stays unsent below
    await tick(100_000);
    a.storage.setItem(ANA + 'progress', '{"level":7}');
    a.storage.setItem(ANA + 'best', '9');
    await tick(12_000);
    server.offline = false;
    await a.sync.syncNow();
    server.rateKeys.add(ANA + 'best'); // B's "best" cannot go up yet
    await b.sync.syncNow();
    const progress = b.conflicts.find(([k]) => k === ANA + 'progress')!;
    expect(b.conflicts.filter(([k]) => k === ANA + 'best')).toHaveLength(0);
    server.rateKeys.clear();
    await tick(7000); // the 7 s wait is over, the retry timer is 50 ms away
    await b.sync.keepCopy(progress[1].id);
    expect(b.storage.getItem(ANA + 'best')).toBe('9'); // the older save lost
    expect(b.conflicts.filter(([k]) => k === ANA + 'best')).toHaveLength(1);
    a.sync.stop();
    b.sync.stop();
  });

  it('ignores slots that belong to another owner', async () => {
    server.foreign = [{ owner: 'someone-else', key: KEY, value: { stars: 99 }, revision: 5 }];
    const a = await linked({ stars: 1 });
    await tick(40_000);
    expect(a.read()).toEqual({ stars: 1 });
    expect(a.remote).toEqual([]);
    a.sync.stop();
  });

  it('follows every page of the pull', async () => {
    const a = kitDevice({ [ANA + 'a']: '1', [ANA + 'b']: '2', [ANA + 'c']: '3' });
    await a.sync.link(server.newCode(), 'A');
    server.pageSize = 1;
    const b = kitDevice({});
    await b.sync.link(server.newCode(), 'B');
    for (const k of ['a', 'b', 'c']) expect(b.storage.getItem(ANA + k)).not.toBeNull();
    a.sync.stop();
    b.sync.stop();
  });

  it('saveNow on its own link state sends nothing, even when that key is listed', async () => {
    const own = 'arcade-kit:saves:star-catch';
    const d = kitDevice({ [ANA + 'best']: '1' }, GAME, [own, ...PREFIX_KEYS]);
    await d.sync.link(server.newCode(), 'Tablet');
    await tick(3000);
    const before = server.puts.length;
    d.sync.saveNow(own);
    await tick(5000);
    expect(server.puts.length).toBe(before);
    expect(server.slots.has(own)).toBe(false);
    d.sync.stop();
  });

  it('a pull skips the player key and other keys that are not <player>:<key>', async () => {
    server.slots.set(PLAYER, { value: { _arcadeRaw: 'Ana' }, revision: 1, at: 1, device: 'x', seq: ++server.seq });
    server.slots.set('arcade-kit:star-catch:lone', { value: { _arcadeRaw: '1' }, revision: 1, at: 1, device: 'x', seq: ++server.seq });
    server.slots.set(ANA + 'best', { value: { _arcadeRaw: '7' }, revision: 1, at: 1, device: 'x', seq: ++server.seq });
    const d = kitDevice({});
    await d.sync.link(server.newCode(), 'Tablet');
    expect(d.storage.getItem(PLAYER)).toBeNull();
    expect(d.storage.getItem('arcade-kit:star-catch:lone')).toBeNull();
    expect(d.storage.getItem(ANA + 'best')).toBe('7');
    d.sync.stop();
  });

  it('refuses a prefix wider than the game\'s own, at creation', () => {
    const make = (keys: string[], game = GAME) => () => kitDevice({}, game, keys);
    for (const bad of ['*', 'arc*', 'arcade-kit:*', 'arcade-kit:other-game:*', 'arcade-kit:star-catch:Ana:*', 'arcade-kit:saves:*']) {
      expect(make([bad]), bad).toThrow(/too wide/);
    }
    expect(make(['arcade-kit:star-catch:*'])).not.toThrow();
    expect(make(['mygame:*'], 'mygame')).not.toThrow();
    expect(make(['arcade-kit:saves:*'], 'saves')).not.toThrow();
  });

  it('a non-kit prefix syncs only <prefix><player>:<key>', async () => {
    const d = kitDevice({ 'mygame:Ana:slot1': '1', 'mygame:slot1': '2' }, 'mygame', ['mygame:*']);
    await d.sync.link(server.newCode(), 'Tablet');
    expect([...server.slots.keys()]).toEqual(['mygame:Ana:slot1']);
    d.sync.stop();
  });

  it('caps a huge retry-after', async () => {
    const a = await linked({ n: 1 });
    server.rate = 1;
    server.retryAfter = 86_400;
    a.play({ n: 2 });
    await tick(2100);
    await tick(11 * 60_000);
    expect(server.slots.get(KEY)?.value).toEqual({ n: 2 });
    a.sync.stop();
  });

  it('sends the save when the page closes with keepalive', async () => {
    const a = await linked({ n: 1 });
    await tick(3000);
    server.keepalives.length = 0;
    a.play({ n: 2 });
    window.dispatchEvent(new Event('pagehide'));
    await tick(10);
    expect(server.slots.get(KEY)?.value).toEqual({ n: 2 });
    expect(server.keepalives).toEqual([true]);
    a.play({ n: 3 });
    await tick(5000);
    expect(server.keepalives).toEqual([true, false]);
    a.sync.stop();
  });

  it('an offline edit syncs later', async () => {
    const a = await linked({ stars: 1 });
    server.offline = true;
    a.play({ stars: 2 });
    await tick(5000);
    expect(server.slots.get(KEY)?.value).toEqual({ stars: 1 });
    server.offline = false;
    await tick(70_000);
    expect(server.slots.get(KEY)?.value).toEqual({ stars: 2 });
    a.sync.stop();
  });

  describe('two devices that both played offline', () => {
    async function pair() {
      const a = await linked({ stars: 1 });
      const b = await linked();
      await tick(3000);
      server.offline = true;
      return { a, b };
    }

    it('the newer save wins and the older one is offered as a copy (loser syncs second)', async () => {
      const { a, b } = await pair();
      a.play({ who: 'A', n: 2 });
      await tick(1000);
      b.play({ who: 'B', n: 2 }); // newer
      server.offline = false;
      await a.sync.syncNow(); // clean write
      await b.sync.syncNow(); // newer: wins, A's save becomes a copy
      expect(server.slots.get(KEY)?.value).toEqual({ who: 'B', n: 2 });
      expect(b.conflicts.map((c) => c.value)).toEqual([{ who: 'A', n: 2 }]);
      await a.sync.syncNow(); // A pulls the winner
      expect(a.read()).toEqual({ who: 'B', n: 2 });
      a.sync.stop();
      b.sync.stop();
    });

    it('the older save loses: the device adopts the winner and keepCopy brings its own back', async () => {
      const { a, b } = await pair();
      b.play({ who: 'B', n: 2 }); // older
      await tick(1000);
      a.play({ who: 'A', n: 2 }); // newer
      server.offline = false;
      await a.sync.syncNow();
      await b.sync.syncNow();
      expect(b.read()).toEqual({ who: 'A', n: 2 });
      expect(b.remote).toContainEqual({ who: 'A', n: 2 });
      expect(b.conflicts).toHaveLength(1);
      expect(b.conflicts[0].value).toEqual({ who: 'B', n: 2 });

      await b.sync.keepCopy(b.conflicts[0].id);
      expect(b.read()).toEqual({ who: 'B', n: 2 });
      await tick(3000);
      expect(server.slots.get(KEY)?.value).toEqual({ who: 'B', n: 2 });
      expect(await b.sync.conflicts(KEY)).not.toContainEqual(expect.objectContaining({ id: b.conflicts[0].id }));
      await a.sync.syncNow();
      expect(a.read()).toEqual({ who: 'B', n: 2 });
      a.sync.stop();
      b.sync.stop();
    });

    it('dismissCopy drops the copy and leaves the save alone', async () => {
      const { a, b } = await pair();
      b.play({ who: 'B' });
      await tick(1000);
      a.play({ who: 'A' });
      server.offline = false;
      await a.sync.syncNow();
      await b.sync.syncNow();
      const id = b.conflicts[0].id;
      await b.sync.dismissCopy(id);
      expect(await b.sync.conflicts(KEY)).toEqual([]);
      expect(b.read()).toEqual({ who: 'A' });
      a.sync.stop();
      b.sync.stop();
    });
  });

  it('a save made while a PUT is in flight keeps its old base after a "theirs" reply', async () => {
    const a = await linked({ n: 1 });
    const b = await linked();
    await tick(3000);
    server.offline = true;
    b.play({ who: 'B1' }); // older
    await tick(8000);
    a.play({ who: 'A2' }); // newer
    server.offline = false;
    await a.sync.syncNow(); // the server holds A2 at revision 2

    let release!: () => void;
    server.gate = { match: 'PUT /saves', wait: new Promise<void>((r) => (release = r)) };
    const sending = b.sync.syncNow();
    await tick(10);
    await tick(2000);
    b.play({ who: 'B2' }); // the game saves again while B1 is on the wire
    release();
    await sending;

    // B1 lost ("theirs"); the newer local save is kept, not replaced by the reply.
    expect(b.read()).toEqual({ who: 'B2' });
    expect(b.remote).toEqual([{ n: 1 }]);
    await b.sync.syncNow();
    const last = server.puts[server.puts.length - 1];
    expect(last.value).toEqual({ who: 'B2' });
    expect(last.base).toBe(1); // the old base, so the server judges it as a clash
    // A's value was not overwritten silently: it is kept as a copy.
    expect(server.copies.get(KEY)?.map((c) => c.value)).toContainEqual({ who: 'A2' });
    a.sync.stop();
    b.sync.stop();
  });

  it('a pull never overwrites a save that is not on the server yet', async () => {
    const a = await linked({ n: 1 });
    const b = await linked();
    await tick(3000);
    b.play({ n: 2 });
    await tick(3000); // B's save is on the server
    let release!: () => void;
    server.gate = { match: 'GET /saves', wait: new Promise<void>((r) => (release = r)) };
    const pulling = a.sync.syncNow();
    await tick(10);
    a.storage.setItem(KEY, JSON.stringify({ n: 'local only' })); // the game saves during the pull
    release();
    await pulling;
    expect(a.read()).toEqual({ n: 'local only' });
    expect(a.remote).toEqual([]);
    a.sync.stop();
    b.sync.stop();
  });

  it('honours retry-after on a 429', async () => {
    const a = await linked({ n: 1 });
    server.rate = 1;
    const before = server.puts.length;
    a.play({ n: 2 });
    await tick(2100); // the debounce lets it go; the server answers 429, retry-after 7
    expect(server.rate).toBe(0);
    expect(server.puts.length).toBe(before);
    await tick(6000);
    expect(server.slots.get(KEY)?.value).toEqual({ n: 1 }); // still waiting for the 7 seconds
    await tick(2000);
    expect(server.slots.get(KEY)?.value).toEqual({ n: 2 });
    a.sync.stop();
  });

  it('a revoked token clears the link and keeps the local save', async () => {
    const a = await linked({ n: 1 });
    for (const t of server.tokens.keys()) server.revoked.add(t);
    a.play({ n: 2 });
    await a.sync.syncNow();
    expect(a.sync.linked()).toBe(false);
    expect(a.storage.getItem(`arcade-kit:saves:${GAME}`)).toBeNull();
    expect(a.read()).toEqual({ n: 2 });
    a.sync.stop();
  });

  it('sends at most one PUT per key every 2 seconds', async () => {
    const a = await linked({ n: 0 });
    const before = server.puts.length;
    for (let i = 1; i <= 5; i++) a.play({ n: i });
    await tick(1900);
    expect(server.puts.length - before).toBe(0); // the link's own PUT was under 2 s ago
    await tick(300);
    expect(server.puts.length - before).toBe(1);
    a.play({ n: 6 });
    await tick(1000);
    expect(server.puts.length - before).toBe(1); // too soon after the last PUT
    await tick(1500);
    expect(server.puts.length - before).toBe(2);
    expect(server.puts[server.puts.length - 1].value).toEqual({ n: 6 });
    a.sync.stop();
  });

  it('never logs a token or a save', async () => {
    const a = await linked({ secret: 'cat-name-zorro' });
    server.offline = true;
    a.play({ secret: 'again' });
    await tick(20_000);
    server.offline = false;
    for (const t of server.tokens.keys()) server.revoked.add(t);
    await a.sync.syncNow();
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    a.sync.stop();
  });

  it('stays fully off without an apiBase', async () => {
    const fetchSpy = vi.fn();
    const timers = vi.spyOn(globalThis, 'setInterval');
    const timeouts = vi.spyOn(globalThis, 'setTimeout');
    const storage = memoryStorage();
    storage.setItem(KEY, '{"n":1}');
    const sync = createSaveSync({ game: GAME, keys: [KEY], owner: 'family', storage, fetch: fetchSpy as unknown as typeof fetch });
    sync.saveNow(KEY);
    await sync.syncNow();
    await tick(120_000);
    expect(sync.linked()).toBe(false);
    expect(await sync.conflicts(KEY)).toEqual([]);
    await expect(sync.link('X', 'Y')).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(timers).not.toHaveBeenCalled();
    expect(timeouts).not.toHaveBeenCalled();
    expect(storage.getItem(KEY)).toBe('{"n":1}');
    expect([...storage.data.keys()]).toEqual([KEY]);
    sync.stop();
  });

  it('keeps working locally when the server is unreachable from the start', async () => {
    server.offline = true;
    const d = device(server, { n: 1 });
    await expect(d.sync.link(server.newCode(), 'Tablet')).rejects.toThrow();
    expect(d.sync.linked()).toBe(false);
    d.play({ n: 2 });
    expect(d.read()).toEqual({ n: 2 });
    d.sync.stop();
  });

  it('reports a wrong code with its error code', async () => {
    const d = device(server);
    await expect(d.sync.link('NOPE', 'Tablet')).rejects.toMatchObject({ code: 'invalid_code' });
    d.sync.stop();
  });

  describe('deleting saves', () => {
    const stored = (d: Device) => d.storage.getItem(KEY);
    const noNull = (d: Device) => expect([...d.storage.data.values()].some((v) => v === 'null')).toBe(false);

    it('forget removes the save here and on the other device at its next pull', async () => {
      const a = await linked({ n: 1 });
      const b = await linked();
      expect(b.read()).toEqual({ n: 1 });
      await a.sync.forget(KEY);
      expect(stored(a)).toBeNull();
      expect(server.slots.get(KEY)?.deleted).toBe(true);
      await b.sync.syncNow();
      expect(stored(b)).toBeNull();
      expect(b.deleted).toEqual([KEY]);
      expect(a.deleted).toEqual([]);
      noNull(b);
      a.sync.stop();
      b.sync.stop();
    });

    it('a delete made on the server (a parent) is applied at the next pull', async () => {
      const a = await linked({ n: 1 });
      const s = server.slots.get(KEY)!;
      server.slots.set(KEY, { ...s, value: null, deleted: true, revision: s.revision + 1, seq: ++server.seq });
      await a.sync.syncNow();
      expect(stored(a)).toBeNull();
      expect(a.deleted).toEqual([KEY]);
      a.sync.stop();
    });

    it('a save made after a delete revives the slot cleanly on the tombstone revision', async () => {
      const a = await linked({ n: 1 });
      const b = await linked();
      await a.sync.forget(KEY);
      await b.sync.syncNow();
      const tomb = server.slots.get(KEY)!.revision;
      server.puts.length = 0;
      b.play({ n: 9 });
      await tick(3000);
      expect(server.puts[0].base).toBe(tomb);
      expect(server.slots.get(KEY)).toMatchObject({ value: { n: 9 } });
      expect(server.slots.get(KEY)?.deleted).toBeUndefined();
      expect(server.copies.get(KEY) ?? []).toEqual([]);
      a.sync.stop();
      b.sync.stop();
    });

    it('a delete never destroys a newer game on another device: it loses and the game comes back', async () => {
      const a = await linked({ n: 1 });
      const b = await linked();
      a.off = true;
      await a.sync.forget(KEY); // queued, stamped now
      await tick(5000);
      b.play({ n: 2 }); // newer than the delete
      await tick(3000);
      expect(server.slots.get(KEY)?.value).toEqual({ n: 2 });
      a.off = false;
      await tick(70_000);
      expect(server.slots.get(KEY)).toMatchObject({ value: { n: 2 } });
      expect(server.slots.get(KEY)?.deleted).toBeUndefined();
      expect(a.read()).toEqual({ n: 2 });
      expect(a.remote).toContainEqual({ n: 2 });
      a.sync.stop();
      b.sync.stop();
    });

    it('a delete that wins over an older game on another device keeps that game as a copy', async () => {
      const a = await linked({ n: 1 });
      const b = await linked();
      b.off = true;
      b.play({ n: 2 }); // not sent
      await tick(5000);
      server.slots.set(KEY, { ...server.slots.get(KEY)!, value: { n: 2 }, revision: server.slots.get(KEY)!.revision + 1, at: Date.now() - 1000, seq: ++server.seq });
      await a.sync.forget(KEY); // base is stale, the delete is newer
      expect(a.conflicts).toHaveLength(1);
      expect(a.conflicts[0].value).toEqual({ n: 2 });
      expect(server.slots.get(KEY)?.deleted).toBe(true);
      a.sync.stop();
      b.sync.stop();
    });

    it('a pulled delete never loses a game not sent yet: a newer unsent game revives the slot', async () => {
      const a = await linked({ n: 1 });
      const b = await linked();
      b.off = true;
      await tick(1000);
      await a.sync.forget(KEY);
      await tick(1000);
      b.play({ n: 5 }); // after the delete
      b.off = false;
      await b.sync.syncNow();
      expect(b.read()).toEqual({ n: 5 });
      expect(b.deleted).toEqual([]);
      expect(server.slots.get(KEY)).toMatchObject({ value: { n: 5 } });
      expect(server.slots.get(KEY)?.deleted).toBeUndefined();
      a.sync.stop();
      b.sync.stop();
    });

    it('an older unsent game loses to the delete: the key goes and the game is offered as a copy', async () => {
      const a = await linked({ n: 1 });
      const b = await linked();
      b.off = true;
      b.play({ n: 5 }); // unsent, older than the delete
      await tick(5000);
      await a.sync.forget(KEY);
      b.off = false;
      await b.sync.syncNow();
      expect(stored(b)).toBeNull();
      expect(b.deleted).toEqual([KEY]);
      expect(b.conflicts).toHaveLength(1);
      expect(b.conflicts[0].value).toEqual({ n: 5 });
      noNull(b);
      a.sync.stop();
      b.sync.stop();
    });

    it('offline, forget is queued across a restart and sent later', async () => {
      const a = await linked({ n: 1 });
      a.off = true;
      await a.sync.forget(KEY);
      expect(stored(a)).toBeNull();
      expect(server.slots.get(KEY)?.deleted).toBeUndefined();
      a.sync.stop();
      // the page reloads: a new sync over the same storage and link
      const again = device(server);
      for (const [k, v] of a.storage.data) again.storage.setItem(k, v);
      again.sync.stop();
      const reborn = createSaveSync({
        apiBase: API, game: GAME, keys: [KEY], owner: 'family', storage: again.storage,
        fetch: server.fetch as unknown as typeof fetch,
      });
      await tick(70_000);
      expect(server.slots.get(KEY)?.deleted).toBe(true);
      expect(server.deletes).toHaveLength(1);
      reborn.stop();
    });

    it('a 404 means already gone and is not retried', async () => {
      const a = await linked({ n: 1 });
      server.slots.delete(KEY);
      await a.sync.forget(KEY);
      await tick(120_000);
      expect(server.deletes).toHaveLength(1);
      expect(stored(a)).toBeNull();
      a.play({ n: 3 });
      await tick(3000);
      expect(server.slots.get(KEY)).toMatchObject({ value: { n: 3 } });
      a.sync.stop();
    });

    it('a 429 on a delete waits and retries', async () => {
      const a = await linked({ n: 1 });
      server.rateKeys.add(KEY);
      await a.sync.forget(KEY);
      expect(server.slots.get(KEY)?.deleted).toBeUndefined();
      server.rateKeys.delete(KEY);
      await tick(70_000);
      expect(server.slots.get(KEY)?.deleted).toBe(true);
      a.sync.stop();
    });

    it('sends the delete with keepalive when the page closes', async () => {
      const a = await linked({ n: 1 });
      a.off = true;
      await a.sync.forget(KEY);
      a.off = false;
      server.keepalives.length = 0;
      window.dispatchEvent(new Event('pagehide'));
      await tick(10);
      expect(server.keepalives).toEqual([true]);
      expect(server.slots.get(KEY)?.deleted).toBe(true);
      a.sync.stop();
    });

    it('never uploads "null": not after a delete, a relink or the 30-day sweep', async () => {
      const a = await linked({ n: 1 });
      const b = await linked();
      await a.sync.forget(KEY);
      await b.sync.syncNow();
      noNull(b);
      const c = await linked(); // links while only the tombstone exists
      expect(stored(c)).toBeNull();
      server.slots.delete(KEY); // the sweep
      server.puts.length = 0;
      await b.sync.syncNow();
      await c.sync.syncNow();
      await b.sync.unlink();
      await b.sync.link(server.newCode(), 'Tablet');
      await tick(70_000);
      expect(server.puts).toEqual([]);
      expect(server.slots.has(KEY)).toBe(false);
      noNull(b);
      noNull(c);
      for (const d of [a, b, c]) d.sync.stop();
    });

    it('forget with sync off still removes the local save', async () => {
      const storage = memoryStorage();
      storage.setItem(KEY, '{"n":1}');
      const sync = createSaveSync({ game: GAME, keys: [KEY], owner: 'family', storage });
      await sync.forget(KEY);
      expect(storage.getItem(KEY)).toBeNull();
    });
  });

  describe('deleting saves while requests are in flight', () => {
    it('a save made while a pull is in flight survives a pulled delete', async () => {
      const a = await linked({ n: 1 });
      const b = await linked();
      await tick(3000);
      await a.sync.forget(KEY);
      let release!: () => void;
      server.gate = { match: 'GET /saves', wait: new Promise<void>((r) => (release = r)) };
      const p = b.sync.syncNow();
      await tick(10);
      b.storage.setItem(KEY, JSON.stringify({ n: 3 })); // the game saves while the pull is on the wire
      release();
      await p;
      await tick(15_000);
      expect(b.read()).toEqual({ n: 3 });
      expect(server.slots.get(KEY)).toMatchObject({ value: { n: 3 } });
      a.sync.stop();
      b.sync.stop();
    });

    it('a pull while a delete is waiting never turns it into a clean delete of a newer game', async () => {
      const a = await linked({ n: 1 });
      const b = await linked();
      await tick(3000);
      let release!: () => void;
      server.gate = { match: 'GET /saves', wait: new Promise<void>((r) => (release = r)) };
      const p = a.sync.syncNow();
      await tick(10);
      const f = a.sync.forget(KEY); // forgotten while a's pull is on the wire
      await tick(1000);
      b.play({ n: 2 }); // newer than the delete, lands before a's pull answers
      await tick(10);
      expect(server.slots.get(KEY)?.value).toEqual({ n: 2 });
      release();
      await p;
      await f;
      await tick(15_000);
      expect(server.slots.get(KEY)?.deleted).toBeUndefined();
      expect(server.slots.get(KEY)?.value).toEqual({ n: 2 });
      expect(a.read()).toEqual({ n: 2 });
      a.sync.stop();
      b.sync.stop();
    });

    it('a save made while a PUT is in flight survives a tombstone reply', async () => {
      const a = await linked({ n: 1 });
      const b = await linked();
      await tick(3000);
      b.off = true;
      b.play({ n: 2 }); // offline: stamped now, sent later
      await tick(2000);
      await a.sync.forget(KEY); // newer than n:2, so a clean delete
      expect(server.slots.get(KEY)?.deleted).toBe(true);
      b.off = false;
      let release!: () => void;
      server.gate = { match: 'PUT /saves', wait: new Promise<void>((r) => (release = r)) };
      const p = b.sync.syncNow();
      await tick(10); // n:2 waits on the wire
      b.play({ n: 3 }); // saved while n:2 is on the wire
      release();
      await p;
      await tick(15_000);
      expect(b.read()).toEqual({ n: 3 });
      expect(server.slots.get(KEY)).toMatchObject({ value: { n: 3 } });
      a.sync.stop();
      b.sync.stop();
    });

    it('a save made after an offline forget survives a delete that loses', async () => {
      const a = await linked({ n: 1 });
      const b = await linked();
      await tick(3000);
      a.off = true;
      await a.sync.forget(KEY);
      await tick(1000);
      a.play({ n: 9 }); // a new game in the same key, still offline
      await tick(1000);
      b.play({ n: 2 }); // newer than both
      await tick(10);
      a.off = false;
      await a.sync.syncNow();
      await tick(15_000);
      const kept = [a.read(), server.slots.get(KEY)?.value, ...a.conflicts.map((c) => c.value), ...(server.copies.get(KEY) ?? []).map((c) => c.value)];
      expect(kept).toContainEqual({ n: 9 });
      expect(server.slots.get(KEY)?.value).toEqual({ n: 2 });
      a.sync.stop();
      b.sync.stop();
    });

    it('a forget that meets a delete from elsewhere (404) stays quiet at the next pull', async () => {
      const a = await linked({ n: 1 });
      await tick(3000);
      a.off = true;
      await a.sync.forget(KEY);
      const s = server.slots.get(KEY)!;
      server.slots.set(KEY, { ...s, value: null, deleted: true, revision: s.revision + 1, device: 'parent', seq: ++server.seq });
      a.off = false;
      await a.sync.syncNow();
      await tick(35_000);
      expect(a.deleted).toEqual([]);
      a.sync.stop();
    });

    it('the deleting device is not told about its own delete at the next pull', async () => {
      const a = await linked({ n: 1 });
      await a.sync.forget(KEY);
      await a.sync.syncNow();
      expect(a.deleted).toEqual([]);
      a.sync.stop();
    });

    it('a forget while the first PUT of a new save is on the wire still deletes it', async () => {
      const a = await linked();
      const b = await linked();
      await tick(3000);
      let release!: () => void;
      server.gate = { match: 'PUT /saves', wait: new Promise<void>((r) => (release = r)) };
      a.play({ n: 1 }); // a new save, never synced
      await tick(10); // its first PUT waits on the wire
      const f = a.sync.forget(KEY);
      release();
      await f;
      await tick(35_000);
      await b.sync.syncNow();
      expect(a.read()).toBeNull();
      expect(b.read()).toBeNull();
      a.sync.stop();
      b.sync.stop();
    });

    it('a delete still waiting from offline is sent before the device unlinks', async () => {
      const a = await linked({ n: 1 });
      const b = await linked();
      await tick(3000);
      a.off = true;
      await a.sync.forget(KEY); // offline: the delete waits
      a.off = false; // back online, unlinked before the retry runs
      await a.sync.unlink();
      await tick(70_000);
      await b.sync.syncNow();
      expect(b.read()).toBeNull();
      a.sync.stop();
      b.sync.stop();
    });

    it('a refused DELETE (409) drops the waiting delete: no retry loop and the key stays removed', async () => {
      const a = await linked({ n: 1 });
      await tick(3000);
      server.deleteStatus = 409;
      await a.sync.forget(KEY);
      await tick(120_000);
      expect(server.deletes).toHaveLength(1);
      expect(a.read()).toBeNull();
      a.sync.stop();
    });
  });
});
