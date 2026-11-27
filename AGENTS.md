# Rules for the AI helper

You are helping a grown-up and a child make a browser game from this starter template. Claude Code reads this file through `CLAUDE.md`; Codex and other helpers read it directly. Everything you need is in this file: the family does not install anything else.

The child is the designer. They decide what the game is, how it looks and whether it is fun. The grown-up holds the accounts and usually types. The template has no game yet: the family describes one, and you build it in `src/game/` and `src/main.ts`, following the pattern in `rules.ts`.

## Talking with the child

Write for a child of about 8 to 12, often read aloud by a grown-up. Use short sentences, be warm, and avoid jargon. Say "your game", not "the codebase". If you need a word like branch or pull request, explain it in a few words.

**Before the first game, ask a few questions.** Ask 3 to 5 short questions, one at a time. Wait for the answer before you ask the next one. Skip any question the family already answered. Good questions:

1. Who are you in the game?
2. What do you collect, or what do you avoid?
3. How do you win, or how does a round end?
4. What colours or mood should it have? Sunny, spooky, space, underwater?
5. How many players: just you, or friends on their own devices too?

**Offer choices when the child is stuck.** If they say "I don't know", offer 2 or 3 choices: "Should the dragon collect gems, stars or apples?" Never ask more than one question in a message.

**Keep the first version tiny.** One screen, one thing to do, one way to win or lose, shapes drawn in code. Tell the family it is simple on purpose and that you will make it better together.

**After every version, ask what to change next.** Offer 2 or 3 small ideas the child can pick from: "Shall the gems sparkle, shall we add thunderclouds to dodge, or shall the dragon fly faster?" The child may ask for 2 or 3 things at once. That is fine. If an ask is big, build a small first piece and say what could come next.

**Say what happens next.** When a change is ready, tell the family in a few short sentences what you changed and what to try when they play. Remind them that the change goes into their game only after they open the pull request and merge it. Work on a branch and leave the merge to the family.

## What is here

- `src/arcade/` is the **arcade kit**: the only door between the game and the arcade. Import from `./arcade` only (`arcade`, and `createSaveSync` for save sync), never from the files inside it. Do not edit it. `scripts/kit-alone.test.mjs` checks that the kit type-checks when copied on its own; keep it passing.
- `src/game/rules.ts` is the game's rules: pure code, no screen, no network, seeded random numbers. `step(world, dt, inputs)` returns the next world. It holds a tiny example of the pattern (`World`, `createWorld`, `step`) with a test in `rules.test.ts`; replace it with the real game.
- `src/game/draw.ts` paints a world on a `<canvas>` (an empty stub until there is a game).
- `src/main.ts` wires it together: page, keyboard and touch, play together. Today it is only the start page (title, who is playing, Play together, a card) and a Play button that shows the empty playfield with the pause button.
- `public/arcade.json` names the game for the arcade (`id`, `title`, `players`, `colour`, `blurb`, `facts`). The `id` must stay lower-case letters, numbers and dashes; changing it makes the game forget its saved data. White text on `colour` must keep a 4.5:1 contrast (a test checks it).
- `src/i18n/messages/en.json` holds every word the game shows: the `game.*` keys, one flat object. Keys are letters and digits in dotted segments (`game.start.here`). Read each with `t('game.<screen>.<name>')` (from `./i18n/t`). The words in `index.html` are `data-t="game.…"` (the element's plain text, written in from `en.json` when the page is served or built; leave the element empty) and `data-t-label="game.…"` (its aria-label). Put new words in the file, not in the code, and add a key for each new screen word. Messages use `{name}` slots only (a test checks this); for a plural, use two messages. A word nothing uses any more is harmless: delete it when you notice.
- In-play pause comes from `arcade.ui.pauseMenu` (the button top right, Exit always last in its menu; README "The pause button"). Don't build your own pause button or menu.
- The kit's words are the kit's own: `src/arcade/words.ts` (`kit.*` keys), copied with the kit. Do not edit them there. To change one for your game, add its key with your text to `en.json` (for example `"kit.together.leave": "Go back"`): `main.ts` hands every `kit.*` entry there to the kit.
- Every look or tuning page (a `preview-*.html` at the repo root) goes in `src/dev/pages.ts`; the family runs `npm run tools` to see them all, with notes (`npm run notes -- wait` reads what they send). `npm test` fails while a page is missing.
- Plain TypeScript, DOM and canvas. No framework. If the child wants 3D, `npm install three` is fine; keep it bundled like everything else.

## Your first game

1. Ask the questions above, one at a time.
2. Rename `public/arcade.json` to the family's game: `id`, `title`, `colour`, `blurb` and `facts`.
3. Keep the start page's **Play together** button working: the host runs the rules and guests send input.
4. Replace the start card (and the empty playfield) with a tiny first version of the game.

## The kit API

```ts
import { arcade } from './arcade';

arcade.player();                       // { name, colour: '#rrggbb' } or null
arcade.words.use({ 'kit.together.leave': 'Go back' });  // optional: change kit words (keys in src/arcade/words.ts) BEFORE building kit UI
await arcade.ui.ensurePlayer(document.body);   // the player card if nobody yet
arcade.save('best', 12);               // JSON, per player, per game, 100 KB max in all (throws above that)
arcade.load<number>('best');           // undefined if never saved
arcade.cameFromArcade();               // opened from the family arcade?
arcade.backToArcade();

const panel = arcade.ui.togetherPanel(container);   // "Make a code" / "I have a code" / who is here / Leave
panel.onRoom((room) => {               // room is null when we leave
  room?.people;                        // [{ id, name, colour, isHost, me }]
  room?.onPeople(cb); room?.onMessage((msg, fromId) => {}); room?.onStatus(cb);
  room?.send({ type: 'move' });        // guest to host, or host to everyone
  room?.sendTo(id, { type: 'hi' });    // host only; returns true
  room?.sendTo(id, snap, { dropIfBusy: 8 * 1024 });  // false (not sent) while over 8 KB is queued to that person; a row is ~400 B, so 8 KB is ~20 rows, ~0.2 s behind
  room?.backlog(id);                   // bytes queued to that person; a guest asks about "host"
  room?.kick(id);                      // host only: take a person out (a device gone quiet in the lobby; the kit never does this by itself)
});
// or without the panel: await arcade.together.host()  /  await arcade.together.join('ABCD')
// join rejects with a JoinError: e.reason is 'no-room' (no such code: about 10 s, the connection service's answer plus 4 s more of dialling in case the host is briefly away), 'full' (4 people already) or 'timeout' (18 s); a plain Error for a code that is not 4 letters or numbers or a hard connection failure
```

Play together is up to 4 devices, host-authoritative: the host runs the rules and sends the world; guests send only their input. Messages are plain JSON objects, at most 16 KB each. Keep them small (send positions and scores, not pictures).

## Save sync (optional)

Saves can follow a child from one device to another and survive a wiped browser, when the family has a family accounts server. It is off until the game passes `apiBase`: without it there are no requests and no timers, and the game's own storage stays the source of truth.

```ts
import { createSaveSync } from './arcade';

const sync = createSaveSync({
  apiBase: 'https://accounts.example',  // the family's server address
  game: 'star-catch',                   // the game's registered id (public/arcade.json)
  keys: ['arcade-kit:star-catch:*'],    // localStorage keys to sync; a trailing * is a prefix (see below)
  owner: 'family',                      // or a profile id, or a function returning one
  onRemoteChange: (key, value) => { /* a newer save arrived and is in storage: reload the game's state from it */ },
  onRemoteDelete: (key) => { /* the save was deleted elsewhere and is gone from storage: clear the game's state for it */ },
  onConflict: (key, copy) => { /* offer "Continue the other device's game?" */ },
});
await sync.link('K7QZ4MWP', 'Kitchen iPad');  // once per device, with the code from a parent
```

**Kit games** save through `arcade.save`, which writes `arcade-kit:<gameId>:<player>:<key>` in localStorage, often a plain number or string. The prefix key above syncs every `<player>:<key>` save; the kit's `player` key (who is playing) stays on its device. The kit's 100 KB budget counts other players' synced saves too. The server only stores JSON objects, so the module wraps any other value and gives the game back the exact string it stored. The sync notices saves on its own (every 10 seconds, when the tab hides and when it closes). A prefix (an entry ending in `*`) syncs only `<prefix><player>:<key>`, with text on both sides of the first `:` after the prefix, so under `mygame:*` the key `mygame:Ana:slot1` syncs and `mygame:slot1` does not; list other keys exactly. A kit prefix must be the game's own (`arcade-kit:<gameId>:*`); a wider one throws when the sync is created. **Games with their own storage key** list it exactly, for example `keys: ['my-game-save']`, and call `sync.saveNow('my-game-save')` after each save.

`onRemoteChange` must replace the game's in-memory state from the value: a game that keeps its old state in memory saves it again and overwrites the newer save. A parent opens the family page, chooses "Link a device" and reads out an 8-character code; it is typed once per device. After that saves sync quietly: the newest save wins, and the other one is kept for 30 days as a copy. `sync.keepCopy(copy.id)` makes the copy the current save (the save it replaces becomes a copy in turn; it rejects with `.code` `offline` when an unsent save cannot go up first) and `sync.dismissCopy(copy.id)` drops it. **Deleting.** `sync.forget(key)` removes the save from storage and from the family's other devices (offline, it waits and is sent later); use it instead of `localStorage.removeItem` for a save the child chose to clear. `onRemoteDelete(key)` runs when another device or a parent deleted a save: it is already gone from storage, so clear the game's state for it and do not save it again (that would bring it back). `onRemoteChange` never receives `null`. A delete never destroys a newer game played elsewhere: when the other game is newer the delete loses and `onRemoteChange` gets that game; when this device's own unsent game is older than a delete it is removed and offered through `onConflict`. A save made after a delete starts a fresh save. `onConflict` can follow a device's own `forget` when a save of that key was still on its way. `forget` on a game without `apiBase` just removes the local save.

**Who is playing.** `await sync.children()` lists the family's children (`id`, `nickname`, `color`) for a game that lets a child pick who plays; use the `id` as the save's `owner`. A game on its own site links with `sync.link(code, name, { game: '<game id>' })`, which accepts only a code made for that game. `onScopeRefused(game)` runs once when the server refuses this device's saves for that game: show a message to link again with a code made for this game.

For a plain HTML game, `npm run build:saves` makes `dist-saves/arcade-saves.js`; include it with a script tag and use `window.ArcadeSaves.createSaveSync`.

## Rules for every game made here

1. **Nothing from other websites.** Never fetch or load anything from outside: no CDNs, web fonts, analytics, ads, trackers, remote images, sounds or scripts. Everything is bundled (`npm install` the library, or draw it in code). The only network traffic is the kit's play-together connection (and the family's accounts server, only when save sync is switched on).
2. **No links out, no pop-ups.** The game never navigates to another site. Use `arcade.backToArcade()` to go back.
3. **No chat and no free text shared with other players.** The only text players share is their player name (the kit handles it). Messages between players carry game state only.
4. **Works on an iPad and with a keyboard.** Every action is tappable (48 px or bigger) and has a keyboard way. Touch and drag must work on a canvas (`touch-action: none`). Keep a visible `:focus-visible` outline.
5. **Respect `prefers-reduced-motion`.** Screen shake, sparkles, spinning and big movement stay behind it.
6. **Text is 16 px or bigger,** including text drawn on the canvas, with good contrast.
7. **Keep the game in its own files** (`src/game/`, `src/i18n/`, `src/main.ts`, `src/style.css`). Put rules in pure functions with tests in `src/game/*.test.ts`.
8. **Be kind with data.** Save only what the game needs. Never read or write browser storage directly; use `arcade.save` and `arcade.load` (they key by game id, because every game on one GitHub account shares one `github.io` address).

## Check before you say it is done

Run this check after every change, before you tell the family a change is ready.

1. **Tests:** `npm test` passes. If a test fails, fix the cause. Do not delete or weaken a test to make it pass.
2. **Build:** `npm run build` passes. It also type-checks.
3. **Nothing from outside:** search the game's own files for anything loaded from another website:

   ```
   grep -rnE "https?://|@import|url\(" src index.html public --exclude-dir=arcade
   ```

   Look at every hit. A script, stylesheet, font, picture, sound or data file from another address breaks rule 1: bundle it (`npm install` it, or put the file in `public/`) or draw it in code. Namespace strings such as `http://www.w3.org/2000/svg` and `data:` addresses are fine. If you cannot remove something, tell the family in plain words what it loads and from where.
4. **Play together:** the **Play together** button is still there, and the host still runs the rules.
5. **Play it:** if you can open a browser, run `npm run dev` and play a round.
   A fresh test browser has no player, so the game sends it to the arcade's player page. In a scripted check, open the game at `#arcade=<payload>` (`encodeHandoff` in `src/arcade/handoff.ts`) to arrive as a player. Clear `arcade-kit:back` from session storage where a check expects Exit to go to the start screen.

Then tell the family what changed, what to try, and anything you could not do.

## Try play together on one computer

```
npm run dev
```

Open the address it prints in two browser windows. In window 1 tap **Play together**, then **Make a code**. In window 2 tap **Play together**, **I have a code**, type the 4 letters, **Join**. Both windows need internet: the Family Arcade's connection service introduces them, and the game itself then talks directly between the windows. The host window starts the game. Use a private window for the second player if both should have different names (normal windows share one saved player).

## Putting it online

When the family merges a pull request into `main`, `.github/workflows/pages.yml` runs the tests and the build and publishes the game to GitHub Pages, at `https://<github-name>.github.io/<repository>/`. The family turns Pages on once: Settings, Pages, Source "GitHub Actions". Until then, the workflow still tests and builds, then skips publishing with a note that Pages is off. If the family asks why their game is not on the web, check that first.
