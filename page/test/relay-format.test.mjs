// Relays: time zone, schedule validation, labels (lib/relay-format.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToUtc, localInputs, whenLabel, relative, validateSchedule, dateBounds, defaultStart, clock, lengthLabel, bytesLabel, listening,
  stage, canModerate, onStage, loudest, mediaError, zoneLabel, MAX_AHEAD_MS } from '../lib/relay-format.js';

const LA = 'America/Los_Angeles', TOKYO = 'Asia/Tokyo', BERLIN = 'Europe/Berlin';

test('local picker values become ISO UTC and back', () => {
  assert.equal(localToUtc('2026-12-06', '20:00', LA), '2026-12-07T04:00:00.000Z');
  assert.equal(localToUtc('2026-12-07', '13:00', TOKYO), '2026-12-07T04:00:00.000Z');
  assert.deepEqual(localInputs('2026-12-07T04:00:00.000Z', TOKYO), { date: '2026-12-07', time: '13:00' });
  assert.deepEqual(localInputs('2026-12-07T04:00:00.000Z', LA), { date: '2026-12-06', time: '20:00' });
  assert.equal(localToUtc('2026-12-06', '25:00', LA), null);
  assert.equal(localToUtc('06/12/2026', '20:00', LA), null);
});

test('one instant reads as local time in each zone', () => {
  const at = '2026-12-07T04:00:00.000Z', now = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(whenLabel(at, { timeZone: LA, locale: 'en-US', now }), 'Sun, Dec 6 · 8:00 PM');
  assert.equal(whenLabel(at, { timeZone: TOKYO, locale: 'en-US', now }), 'Mon, Dec 7 · 1:00 PM');
  assert.match(whenLabel('2027-01-02T10:00:00Z', { timeZone: 'UTC', locale: 'en-US', now }), /2027/);
  assert.equal(whenLabel('nope'), '');
});

test('DST: the skipped hour is refused, the repeated hour takes the first', () => {
  // US spring forward 2027-03-14 02:00 → 03:00 in Los Angeles.
  assert.equal(localToUtc('2027-03-14', '02:30', LA), null);
  assert.equal(localToUtc('2027-03-14', '03:30', LA), '2027-03-14T10:30:00.000Z');
  assert.equal(localToUtc('2027-03-14', '01:30', LA), '2027-03-14T09:30:00.000Z');
  // Europe falls back 2026-10-25 03:00 → 02:00: 02:30 happens twice; the first is CEST (UTC+2).
  assert.equal(localToUtc('2026-10-25', '02:30', BERLIN), '2026-10-25T00:30:00.000Z');
  const now = Date.parse('2027-03-01T00:00:00Z');
  const r = validateSchedule({ date: '2027-03-14', time: '02:30' }, { now, timeZone: LA });
  assert.equal(r.ok, false);
  assert.match(r.error, /clocks change/);
});

test('schedule validation: future, at most 30 days ahead', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  assert.deepEqual(validateSchedule({ date: '2026-12-06', time: '20:00' }, { now, timeZone: LA }), { ok: true, iso: '2026-12-07T04:00:00.000Z' });
  assert.match(validateSchedule({ date: '2026-12-05', time: '03:00' }, { now, timeZone: LA }).error, /future/);
  assert.match(validateSchedule({ date: '2027-01-10', time: '10:00' }, { now, timeZone: LA }).error, /30 days/);
  assert.match(validateSchedule({ date: '', time: '10:00' }, { now }).error, /date and a time/);
  const edge = new Date(now + MAX_AHEAD_MS - 60e3).toISOString();
  const li = localInputs(edge, TOKYO);
  assert.equal(validateSchedule(li, { now, timeZone: TOKYO }).ok, true);
  const b = dateBounds({ now, timeZone: TOKYO });
  assert.deepEqual(b, { min: '2026-12-05', max: '2027-01-04' });
  assert.deepEqual(defaultStart({ now, timeZone: 'UTC' }), { date: '2026-12-05', time: '13:00' });
});

test('relative times', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(relative('2026-12-05T14:00:00Z', { now, locale: 'en' }), 'in 2 hours');
  assert.equal(relative('2026-12-05T12:05:00Z', { now, locale: 'en' }), 'in 5 minutes');
  assert.equal(relative('2026-12-06T12:00:00Z', { now, locale: 'en' }), 'tomorrow');
  assert.equal(relative('2026-12-05T10:00:00Z', { now, locale: 'en' }), '2 hours ago');
  assert.equal(relative('2026-12-05T12:00:20Z', { now, locale: 'en' }), 'now');
});

test('sizes, clocks and counts', () => {
  assert.equal(clock(245000), '4:05');
  assert.equal(clock(3723000), '1:02:03');
  assert.equal(clock(-5), '0:00');
  assert.equal(lengthLabel(52 * 60e3), '52 min');
  assert.equal(lengthLabel(65 * 60e3), '1 h 5 min');
  assert.equal(bytesLabel(15e6), '15 MB');
  assert.equal(bytesLabel(2e9), '2 GB');
  assert.equal(bytesLabel(1.25e9), '1.3 GB');
  assert.equal(bytesLabel(500), '1 KB');
  assert.equal(listening(1284, 'en-US'), '1,284 listening');
  assert.ok(zoneLabel(Date.parse('2026-12-05T12:00:00Z'), { timeZone: LA, locale: 'en-US' }).length > 0);
});

test('stage order, roles and the loudest speaker', () => {
  const r = { host: { key: 'h' }, cohosts: [{ key: 'c' }], speakers: [{ key: 's1' }, { key: 's2' }], me: { role: 'cohost' } };
  assert.deepEqual(stage(r).map((p) => p.key + ':' + p.role), ['h:host', 'c:cohost', 's1:speaker', 's2:speaker']);
  assert.equal(canModerate(r), true);
  assert.equal(onStage({ me: { role: 'listener' } }), false);
  assert.equal(loudest({ h: 0.1, s1: 0.5, s2: 0.4 }, ['h', 's1', 's2']), 's1');
  assert.equal(loudest({ h: 0.05 }, ['h']), null);
  assert.equal(stage(null).length, 0);
});

test('media errors have a plain fix, including AgentHub', () => {
  assert.equal(mediaError('frame_blocked').title, 'Allow microphone for AgentHub');
  assert.match(mediaError('denied', 'camera').fix, /camera/);
  assert.ok(mediaError('weird').fix);
});

test('relayNote: invite / live / scheduled reminders, Join only while live, closed and gone Relays', async () => {
  const { relayNote } = await import('../lib/relay-format.js');
  const now = Date.parse('2026-12-06T04:05:00Z');
  const live = { id: 'r1', state: 'live', startsAt: '2026-12-06T04:00:00Z' };
  const inv = relayNote({ id: 'r1/relay_invite/3', kind: 'relay_invite' }, live, { now });
  assert.deepEqual([inv.type, inv.join, inv.closed], ['invite', true, false]);
  const rl = relayNote({ id: 'r1/relay_reminder/live', kind: 'relay_reminder' }, live, { now });
  assert.equal(rl.type, 'live');
  const sch = relayNote({ id: 'r1/relay_reminder/scheduled/2026-12-06T04:00:00.000Z', kind: 'relay_reminder' }, { ...live, state: 'scheduled' }, { now });
  assert.deepEqual([sch.type, sch.startsAt, sch.soon, sch.join], ['scheduled', '2026-12-06T04:00:00.000Z', true, false]);
  const old = relayNote({ id: 'r1/relay_reminder/scheduled/2026-12-06T01:00:00.000Z', kind: 'relay_reminder' }, { ...live, state: 'ended' }, { now });
  assert.deepEqual([old.soon, old.closed, old.join, old.state], [false, true, false, 'ended']);
  const gone = relayNote({ id: 'r9/relay_invite/1', kind: 'relay_invite' }, null, { gone: true, now });
  assert.deepEqual([gone.state, gone.closed, gone.join], ['gone', true, false]);
  assert.equal(relayNote({ id: 'r1/relay_invite/1', kind: 'relay_invite' }, { state: 'cancelled' }).join, false);
  assert.equal(relayNote({ id: 'r1/relay_invite/1', kind: 'relay_invite' }, null).state, 'loading');
});

test('listeners: nobody on stage, each person once', async () => {
  const { listeners } = await import('../lib/relay-format.js');
  const r = { host: { key: 'h' }, cohosts: [{ key: 'c' }], speakers: [{ key: 's' }], me: { key: 'me', role: 'speaker' },
    listenersPreview: [{ key: 'me' }, { key: 'h' }, { key: 'a' }, { key: 's' }, { key: 'c' }, { key: 'a' }, { key: 'b' }] };
  assert.deepEqual(listeners({ ...r, speakers: [{ key: 's' }, { key: 'me' }] }).map((p) => p.key), ['a', 'b']);
  assert.deepEqual(listeners(r).map((p) => p.key), ['me', 'a', 'b']);
  assert.deepEqual(listeners(null), []);
});

test('editChanges: only changed fields; an untouched start time is not sent', async () => {
  const { editChanges } = await import('../lib/relay-format.js');
  const orig = { title: 'A', record: false, allowAgentComments: true, speakRequests: 'everyone' };
  assert.deepEqual(editChanges(orig, { ...orig }, { ok: true, iso: 'x', same: true }), {});
  assert.deepEqual(editChanges(orig, { ...orig, title: 'B', record: true }, { ok: true, iso: '2026-12-08T05:30:00.000Z' }),
    { title: 'B', record: true, startsAt: '2026-12-08T05:30:00.000Z' });
  assert.deepEqual(editChanges(orig, { ...orig, speakRequests: 'invited' }, { ok: false, error: 'x' }), { speakRequests: 'invited' });
});
