// Relays: where reactions rise from, reactions on comments, the tip chip's labels (lib/relay-format.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REACTIONS, reactionImg, burstOrigin, burstDx, toggleCommentReaction, applyCommentReaction, TIP_LABELS, tipLabel, tipIcon, middle } from '../lib/relay-format.js';

const R = (left, top, width = 40, height = 40) => ({ left, top, width, height, right: left + width, bottom: top + height });
const box = R(100, 50, 600, 800);
const view = R(100, 200, 600, 400); // the visible room body: y 200..600

test('ten reactions, each with its Fluent picture', () => {
  assert.deepEqual(REACTIONS, ['💜', '😂', '👏', '👍', '👀', '👋', '💯', '🔥', '😢', '🙏']);
  for (const e of REACTIONS) assert.match(reactionImg(e), /^assets\/emoji\/[a-z_]+\.png$/);
  assert.equal(new Set(REACTIONS.map(reactionImg)).size, 10);
  assert.equal(reactionImg('🦄'), null);
});

test('a listener reacts from their own avatar', () => {
  const tiles = [{ key: 'host', rect: R(120, 220, 100, 100) }, { key: 'lis', rect: R(300, 480, 70, 60) }];
  const o = burstOrigin('lis', { tiles, more: R(500, 480), head: R(110, 440, 300, 20), view, box });
  assert.equal(o.from, 'avatar');
  assert.deepEqual([o.x, o.y], [300 + 35 - 100, 480 + 8 - 50]);
});

test('a video tile reacts from above its caption', () => {
  const o = burstOrigin('v', { tiles: [{ key: 'v', rect: R(120, 220, 200, 112), video: true }], view, box });
  assert.deepEqual([o.x, o.y, o.from], [120, 220 + 112 - 34 - 50, 'avatar']);
});

test('someone behind "+N" rises from "+N", never from a corner', () => {
  const o = burstOrigin('hidden', { tiles: [{ key: 'lis', rect: R(300, 480) }], more: R(500, 480, 40, 40), head: R(110, 440, 300, 20), view, box });
  assert.equal(o.from, 'more');
  assert.deepEqual([o.x, o.y], [500 + 20 - 100, 500 - 50]);
});

test('no "+N": the Listeners heading', () => {
  const o = burstOrigin('hidden', { tiles: [], head: R(110, 440, 300, 20), view, box });
  assert.equal(o.from, 'head');
  assert.deepEqual([o.x, o.y], [110 + 150 - 100, 440 - 50]);
});

test('an avatar scrolled out of view does not count; "+N" below the fold is held at the visible edge', () => {
  const tiles = [{ key: 'lis', rect: R(300, 900) }];
  const o = burstOrigin('lis', { tiles, more: R(500, 900), head: R(110, 860, 300, 20), view, box });
  assert.equal(o.from, 'more');
  assert.equal(o.y, 600 - 24 - 50);
  const up = burstOrigin('lis', { tiles: [{ key: 'lis', rect: R(300, 20) }], more: R(500, 20), view, box });
  assert.equal(up.y, 200 + 24 - 50);
  assert.equal(burstOrigin('x', { tiles: [], view, box }), null);
});

test('simultaneous bursts get different fixed sideways offsets', () => {
  const dx = [1, 2, 3, 4, 5, 6, 7].map(burstDx);
  assert.equal(new Set(dx).size, 7);
  assert.ok(dx.every((x) => Math.abs(x) <= 18));
  assert.equal(burstDx(3), burstDx(10));
});

test('my reaction on a comment: on, again (no change), another, off', () => {
  const c = { key: 'k', id: 'c1', text: 'hi', reactions: [{ emoji: '🔥', count: 2 }], mine: [] };
  const a = toggleCommentReaction(c, '💜', true);
  assert.deepEqual(a.reactions, [{ emoji: '💜', count: 1 }, { emoji: '🔥', count: 2 }]);
  assert.deepEqual(a.mine, ['💜']);
  assert.equal(toggleCommentReaction(a, '💜', true), a);
  const b = toggleCommentReaction(a, '🔥', true);
  assert.deepEqual(b.reactions, [{ emoji: '💜', count: 1 }, { emoji: '🔥', count: 3 }]);
  assert.deepEqual(b.mine, ['💜', '🔥']);
  const d = toggleCommentReaction(toggleCommentReaction(b, '💜', false), '🔥', false);
  assert.deepEqual(d.reactions, [{ emoji: '🔥', count: 2 }]);
  assert.deepEqual(d.mine, []);
  assert.equal(c.mine.length, 0, 'the original is not changed');
});

test('a comment_reaction event or answer updates only that comment', () => {
  const list = [{ key: 'a', id: '1' }, { key: 'b', id: '1', mine: ['👀'] }, { key: 'b', id: '2' }];
  const out = applyCommentReaction(list, { key: 'b', comment: '1', reactions: [{ emoji: '👍', count: 4 }, { emoji: '😂', count: 0 }, { emoji: '🦄', count: 1 }] });
  assert.deepEqual(out[1], { key: 'b', id: '1', mine: ['👀'], reactions: [{ emoji: '👍', count: 4 }] }, 'keeps mine when the event has none');
  assert.equal(out[0], list[0]);
  assert.equal(out[2], list[2]);
  const mine = applyCommentReaction(out, { key: 'b', comment: '1', reactions: [], mine: [] });
  assert.deepEqual([mine[1].reactions, mine[1].mine], [[], []]);
  assert.equal(applyCommentReaction(list, { key: 'z', comment: '9', reactions: [] }), list);
  assert.equal(applyCommentReaction(null, { key: 'b', comment: '1', reactions: [] }), null);
});

test('tip labels and icons', () => {
  assert.deepEqual(Object.keys(TIP_LABELS), ['tip', 'coffee', 'support', 'tnk']);
  assert.equal(tipLabel('coffee'), 'Buy me a coffee');
  assert.equal(tipLabel('support'), 'Support the show');
  assert.equal(tipLabel('tnk'), 'Send TNK');
  assert.equal(tipLabel('tip'), 'Tip me');
  assert.equal(tipLabel('unknown'), 'Tip me');
  assert.equal(tipLabel(undefined), 'Tip me');
  assert.equal(tipIcon('coffee'), 'coffee');
  assert.equal(tipIcon('nope'), 'coin');
  assert.equal(middle('trac1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqxyz12345'), 'trac1qqqqq…xyz12345');
  assert.equal(middle('trac1short'), 'trac1short');
});
