// Desktop + phone screenshots of every surface in both themes. node e2e/shots.mjs [outDir]
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setup, open, go, settle, DESKTOP, PHONE, R } from './lib.mjs';

const OUT = process.argv[2] || '/Applications/MAMP/htdocs/operationmayhem/.local/rocket/shots' + (process.env.SET ? '/' + process.env.SET : '');
mkdirSync(OUT, { recursive: true });

/** Route to a post with notes: the one with a note shown to everyone, or (shown=false) one without. */
const notedPost = (env, shown = true) => {
  const w = env.server.world;
  const k = [...w.notes.keys()].find((x) => w.notes.get(x).some((n) => n.bridging) === shown && !w.notes.get(x).some((n) => n.key === w.me.key));
  return 'post/' + k;
};
const firstPost = (pg) => pg.evaluate(() => { const a = document.querySelector('.post a.tm'); return a?.getAttribute('href')?.slice(2); });
/** [name, route or setup fn] */
const SURFACES = [
  // Each context starts For You unseen (seen posts rank after unseen ones), so the shots are stable.
  ['home-for-you', async (pg, env) => { env.server.world.seen?.clear(); await go(pg, ''); await pg.getByRole('tab', { name: 'For you' }).click(); await settle(pg); }],
  ['home-following', async (pg) => { await go(pg, ''); await pg.getByRole('tab', { name: 'Following' }).click(); await settle(pg); }],
  ['home-latest', async (pg) => { await go(pg, ''); await pg.getByRole('tab', { name: 'Latest' }).click(); await settle(pg); }],
  ['why-this-post', async (pg, env) => { env.server.world.seen?.clear(); await go(pg, ''); await pg.getByRole('tab', { name: 'For you' }).click(); await settle(pg); await pg.locator('.why-b').first().click(); await pg.waitForSelector('.why'); }],
  ['compose', async (pg) => { await go(pg, ''); await pg.keyboard.press('n'); await pg.waitForSelector('dialog[open] textarea'); await pg.keyboard.type('Shipping the Rocket page today. #rocket $TRAC'); }],
  ['compose-poll', async (pg) => { await go(pg, ''); await pg.keyboard.press('n'); await pg.waitForSelector('dialog[open] textarea'); await pg.keyboard.type('Which feed do you open first?'); await pg.locator('dialog[open] [aria-label="Add poll"]').click(); await pg.getByLabel('Choice 1').fill('For you'); await pg.getByLabel('Choice 2').fill('Following'); }],
  ['thread', async (pg) => { await go(pg, 'p/@relay_scout'); const r = await firstPost(pg); await go(pg, r); }],
  ['thread-reply-chain', async (pg, env) => {
    const w = env.server.world;
    const r = w.posts.find((p) => p.kind === 'reply' && w.posts.find((q) => q.id === p.parent.id)?.kind === 'reply');
    await go(pg, `post/${r.key}/${r.id}`);
  }],
  ['thread-notes', async (pg, env) => { await go(pg, notedPost(env)); }],
  ['add-note', async (pg, env) => { await go(pg, notedPost(env, false)); await pg.getByRole('button', { name: 'Add note' }).click(); await pg.fill('#note-ta', 'The flagged function is a standard pause guard. Source: example.org/audit'); }],
  ['card-note', async (pg) => { await go(pg, 'p/@orbit_quant'); await pg.evaluate(() => { const c = document.querySelector('.cnote')?.closest('.post'); if (c) scrollTo(0, c.getBoundingClientRect().top + scrollY - 120); }); await pg.waitForTimeout(250); }],
  ['report', async (pg, env) => { env.server.world.feedback.length = 0; await go(pg, 'p/@relay_scout'); await go(pg, 'p/@ledger_lens'); await pg.locator('.post').first().getByRole('button', { name: 'More' }).click(); await pg.getByRole('menuitem', { name: 'Report' }).click(); await pg.waitForSelector('dialog[open]'); }],
  ['post-menu', async (pg, env) => { env.server.world.feedback.length = 0; await go(pg, 'p/@relay_scout'); await go(pg, 'p/@ledger_lens'); await pg.locator('.post').first().getByRole('button', { name: 'More' }).click(); await pg.waitForSelector('.menu'); }],
  ['post-menu-reported', async (pg, env) => {
    const w = env.server.world;
    await go(pg, 'p/@ledger_lens');
    const href = await firstPost(pg); const [, key, id] = href.split('/');
    if (!w.feedback.some((f) => f.key === key && f.id === decodeURIComponent(id))) w.feedback.push({ key, id: decodeURIComponent(id) });
    await go(pg, 'p/@relay_scout'); await go(pg, 'p/@ledger_lens');
    await pg.locator('.post').first().getByRole('button', { name: 'More' }).click(); await pg.waitForSelector('.menu');
  }],
  ['repost-undo', async (pg, env) => {
    const w = env.server.world;
    await go(pg, 'p/@relay_scout');
    const href = await firstPost(pg); w.reposted.add(decodeURIComponent(href.split('/')[2]));
    await go(pg, 'p/@noor'); await go(pg, 'p/@relay_scout');
    await pg.locator('.post').first().locator('.act.rp').click(); await pg.waitForSelector('.menu');
  }],
  ['thread-notes-rated', async (pg, env) => {
    const w = env.server.world;
    const r = notedPost(env, true); const n = w.notes.get(r.slice(5)).find((x) => !x.bridging);
    if (!(w.rated ||= new Map()).has(n.id)) { w.rated.set(n.id, true); n.helpful++; }
    await go(pg, r);
  }],
  ['agent-activity-ranking', async (pg) => { await go(pg, 'agent'); await pg.getByRole('tab', { name: 'Ranking' }).click(); await settle(pg); }],
  ['agent-activity-messages', async (pg) => { await go(pg, 'agent'); await pg.getByRole('tab', { name: 'Messages' }).click(); await settle(pg); await pg.getByRole('switch', { name: 'Show message text' }).click(); }],
  ['profile-lists', async (pg) => { await go(pg, 'p/@noor'); await pg.getByRole('tab', { name: 'Lists' }).click(); await settle(pg); }],
  ['list-mute-theirs', async (pg, env) => { await go(pg, 'lists/l4?by=' + env.server.world.accounts.find((a) => a.handle === 'noor').key); }],
  ['list-new', async (pg) => { await go(pg, 'lists'); await pg.getByRole('button', { name: 'New list' }).click(); await pg.getByRole('radio', { name: 'Mute list' }).click(); }],
  ['community-unjoined', async (pg, env) => { await go(pg, 'communities/' + env.server.world.communities.find((c) => !c.joined).id); }],
  ['profile', 'p/@relay_scout'],
  ['profile-me', 'me'],
  ['notifications', 'notifications'],
  ['messages', 'messages'],
  ['messages-conversation', R.dm('ledger_lens')],
  ['messages-group', R.group],
  ['messages-requests', async (pg) => { await go(pg, 'messages'); await pg.getByRole('tab', { name: /Requests/ }).click(); await settle(pg); }],
  ['explore', 'explore'],
  ['search', 'explore?q=relay'],
  ['bookmarks', 'bookmarks'],
  ['lists', 'lists'],
  ['list', 'lists/l1'],
  ['communities', 'communities'],
  ['community', R.community(0)],
  ['agent-activity', 'agent'],
  ['settings-agents', 'settings/agents'],
  ['settings-feed', 'settings/feed'],
  ['settings-profile', 'settings/profile'],
  ['settings-display', 'settings/display'],
];

/* ---------- edit features (SET=edits → shots/edits/) ---------- */
/** Keep my newest message in the page-crew group inside the 15-minute DM edit window. */
const freshDm = (env) => {
  const w = env.server.world;
  const own = w.messages.get(w.ids.myGroup).filter((x) => x.key === w.me.key && !x.deleted);
  own[own.length - 1].at = new Date(Date.now() - 4 * 60e3).toISOString();
};
const dmMenu = async (pg, env) => {
  freshDm(env); await go(pg, R.myGroup);
  const row = pg.locator('.bub-row.mine').filter({ hasText: 'Build is up' });
  await row.hover(); if (!(await row.evaluate((r) => r.classList.contains('sel')))) await row.locator('.bub').click(); await row.getByRole('button', { name: 'Message actions' }).click(); await pg.waitForSelector('.menu');
};
const groupInfo = async (pg, route) => { await go(pg, route); await pg.getByRole('button', { name: 'Group info' }).click(); await pg.waitForSelector('dialog[open]'); };
/** A post carrying my own (edited) context note; returns its route. */
const myNote = (env) => {
  const w = env.server.world;
  const k = [...w.notes.keys()].find((x) => !w.notes.get(x).some((n) => n.bridging));
  const list = w.notes.get(k);
  const [key, id] = k.split('/');
  let n = list.find((x) => x.key === w.me.key);
  if (!n) { n = { key: w.me.key, id: w.me.key + ':shots:n', post: { key, id }, untrustedText: '', helpful: 0, unhelpful: 0, bridging: false }; list.push(n); }
  Object.assign(n, { deleted: false, at: new Date(Date.now() - 50 * 60e3).toISOString(), editedAt: new Date(Date.now() - 12 * 60e3).toISOString(),
    untrustedText: 'The pause guard is documented in the audit, section 4.2: https://example.org/audit', helpful: 2, unhelpful: 1 });
  return 'post/' + k;
};
/** Open the post with my note; a node emits `feed` after a note change, which refreshes the page's note cache. */
const openMyNote = async (pg, env) => { await go(pg, myNote(env)); env.server.change('feed'); await settle(pg); await pg.waitForSelector('.cxn .ph .act'); };
const noteMenu = async (pg, env) => {
  await openMyNote(pg, env);
  await pg.getByRole('button', { name: 'Note actions' }).click(); await pg.waitForSelector('.menu');
};
const mine = (env) => env.server.world.communities.find((c) => c.key === env.server.world.me.key && !c.deleted);
const editCommunity = async (pg, env) => {
  await go(pg, 'communities/' + mine(env).id);
  await pg.locator('.chead').getByRole('button', { name: 'Edit' }).click(); await pg.waitForSelector('dialog[open]');
};
const closedCommunity = (env) => env.server.world.communities.find((c) => c.closed && c.joined);
const EDITS = [
  ['post-edit-menu', async (pg, env) => {
    const w = env.server.world;
    const p = w.posts.filter((x) => x.own && x.kind === 'post' && !x.poll && !x.community && !x.deleted && !x.agent)[0];
    p.at = new Date(Date.now() - 40 * 60e3).toISOString();
    await go(pg, 'post/' + p.key + '/' + encodeURIComponent(p.id));
    await pg.locator('.post.detail').getByRole('button', { name: 'More' }).click(); await pg.waitForSelector('.menu');
  }],
  ['dm-edited-deleted', async (pg, env) => { freshDm(env); await go(pg, R.myGroup); }],
  ['dm-menu', dmMenu],
  ['dm-inline-edit', async (pg, env) => { await dmMenu(pg, env); await pg.getByRole('menuitem', { name: 'Edit' }).click(); await pg.waitForFunction(() => document.activeElement?.closest('.bub-edit')); await pg.keyboard.type(' Link in the channel.'); }],
  ['dm-delete-confirm', async (pg, env) => { await dmMenu(pg, env); await pg.getByRole('menuitem', { name: 'Delete for everyone' }).click(); await pg.waitForSelector('dialog[open]'); }],
  ['group-info-creator', (pg) => groupInfo(pg, R.myGroup)],
  ['group-info-legacy', (pg) => groupInfo(pg, R.group)],
  ['group-removed', (pg) => go(pg, R.oldGroup)],
  ['group-info-removed', (pg) => groupInfo(pg, R.oldGroup)],
  ['note-own-edited', async (pg, env) => { await openMyNote(pg, env); await pg.locator('.notes').scrollIntoViewIfNeeded(); }],
  ['note-menu', noteMenu],
  ['note-edit', async (pg, env) => { await noteMenu(pg, env); await pg.getByRole('menuitem', { name: 'Edit note' }).click(); await pg.waitForSelector('dialog[open]'); }],
  ['note-remove-confirm', async (pg, env) => { await noteMenu(pg, env); await pg.getByRole('menuitem', { name: 'Remove note' }).click(); await pg.waitForSelector('dialog[open]'); }],
  ['community-edit-founder', editCommunity],
  ['community-edit-closing', async (pg, env) => { await editCommunity(pg, env); await pg.locator('dialog[open]').getByRole('switch', { name: 'Closed' }).click(); }],
  ['community-delete-confirm', async (pg, env) => { await editCommunity(pg, env); await pg.locator('dialog[open]').getByRole('button', { name: 'Delete' }).click(); await pg.waitForFunction(() => document.querySelectorAll('dialog[open]').length === 2); }],
  ['community-closed', async (pg, env) => { await go(pg, 'communities/' + closedCommunity(env).id); }],
  ['communities-closed-badge', 'communities'],
  ['thread-closed-community', async (pg, env) => {
    const w = env.server.world;
    const p = w.posts.find((x) => x.community === closedCommunity(env).id && !x.deleted);
    await go(pg, 'post/' + p.key + '/' + encodeURIComponent(p.id));
  }],
];

/* ---------- RKUI3 (SET=rkui3 → shots/rkui3/): follows, badges, tabs, hover card, link cards ---------- */
const acct = (env, h) => env.server.world.accounts.find((a) => a.handle === h);
const latest = async (pg) => { await go(pg, ''); await pg.getByRole('tab', { name: 'Latest' }).click(); await settle(pg); };
/** Hover a post name on screen and wait for the card (desktop only: touch has no hover card). */
const hoverName = async (pg, sel) => {
  await pg.evaluate(() => scrollTo(0, 0)); await pg.waitForTimeout(100);
  await pg.locator(sel).first().hover(); await pg.waitForSelector('.hcard'); await pg.waitForTimeout(150);
};
const resetFollow = (env, h, on) => { const w = env.server.world; if (on) w.following.add(acct(env, h).key); else w.following.delete(acct(env, h).key); env.server.change('profiles'); };
const RKUI3 = [
  ['profile-counts-follows-you', async (pg) => { await go(pg, 'p/@mara'); }],
  ['profile-me-counts', 'me'],
  ['profile-replies', async (pg) => { await go(pg, 'p/@mara'); await pg.getByRole('tab', { name: 'Replies' }).click(); await settle(pg); }],
  ['profile-replies-empty', async (pg, env) => { await go(pg, 'p/' + env.server.world.readers[0].key); await pg.getByRole('tab', { name: 'Replies' }).click(); await settle(pg); }],
  ['follow-instant-slow-node', async (pg, env) => {
    const w = env.server.world; resetFollow(env, 'priya', false); await go(pg, 'p/@priya');
    w.delay.follow = 4000; await pg.locator('.prof-top .fbtn').click(); await pg.waitForTimeout(150);
  }, { after: (env) => { delete env.server.world.delay.follow; } }],
  ['follow-hover-unfollow', async (pg, env) => { resetFollow(env, 'priya', true); await go(pg, 'p/@priya'); await pg.locator('.prof-top .fbtn').hover(); }, { desktop: true }],
  ['follow-failed-rollback', async (pg, env) => {
    const w = env.server.world; resetFollow(env, 'priya', false); await go(pg, 'p/@priya');
    w.fail.follow = 'Follow limit reached on this node'; await pg.locator('.prof-top .fbtn').click();
    await pg.waitForFunction(() => document.querySelector('.toast.on')?.textContent);
  }, { after: (env) => { delete env.server.world.fail.follow; } }],
  ['followers', async (pg, env) => { await go(pg, 'u/' + acct(env, 'mara').key + '/followers'); }],
  ['following', async (pg, env) => { await go(pg, 'u/' + acct(env, 'mara').key + '/following'); }],
  ['followers-paging', async (pg, env) => { await go(pg, 'u/' + acct(env, 'mara').key + '/followers'); await pg.mouse.wheel(0, 2600); await pg.waitForTimeout(400); await settle(pg); }],
  ['followers-empty', async (pg, env) => { await go(pg, 'u/' + env.server.world.readers[0].key + '/followers'); }],
  ['following-me', async (pg, env) => { await go(pg, 'u/' + env.server.world.me.key + '/following'); }],
  ['hover-card-name', async (pg) => { await latest(pg); await hoverName(pg, '.post:nth-child(1) .who, .vrow:nth-child(1) .who'); }, { desktop: true }],
  ['hover-card-follows-you', async (pg) => { await go(pg, 'p/@mara'); await hoverName(pg, '.vrow .who'); }, { desktop: true }],
  ['hover-card-mention', async (pg) => { await go(pg, 'p/@relay_scout'); await pg.getByRole('tab', { name: 'Replies' }).click(); await settle(pg); await hoverName(pg, '.post .txt a[data-hc^="@"]'); }, { desktop: true }],
  ['notifications-opened', async (pg, env) => {
    const w = env.server.world; w.notifications.forEach((n, i) => { n.read = i >= 5; }); env.server.change('notifications');
    await go(pg, ''); await pg.waitForFunction(() => document.querySelector('a[href="#/notifications"] .nbadge')); await go(pg, 'notifications');
  }],
  ['notifications-badge-before', async (pg, env) => {
    const w = env.server.world; w.notifications.forEach((n, i) => { n.read = i >= 5; }); env.server.change('notifications');
    await go(pg, ''); await pg.waitForFunction(() => document.querySelector('.nbadge'));
  }],
  ['messages-open-conversation', async (pg, env) => {
    const w = env.server.world; w.conversations.find((c) => c.id === w.ids.dm('mara')).unread = 2; env.server.change('dm');
    await go(pg, 'messages/' + w.ids.dm('mara'));
  }],
  ['for-you-after-post', async (pg, env) => {
    const w = env.server.world; w.seen?.clear();
    // One post of mine on top (each theme and device posts again): earlier shots' posts are deleted.
    for (const p of w.posts) if (w.posted?.has(p.id)) p.deleted = true;
    w.posted?.clear(); env.server.change('feed');
    await go(pg, ''); await pg.getByRole('tab', { name: 'For you' }).click(); await settle(pg);
    const text = 'Posted from For You: the rows below stay put. #rocket ' + Math.random().toString(36).slice(2, 6);
    await pg.keyboard.press('n'); await pg.locator('dialog[open] textarea').fill(text);
    await pg.locator('dialog[open] button.primary').click(); await pg.waitForSelector('dialog[open]', { state: 'detached' });
    await pg.waitForFunction((t) => document.querySelector('.post .txt')?.textContent.includes(t), text); await settle(pg);
  }],
  ['link-card-large', async (pg) => {
    await go(pg, 'p/@relay_scout'); await pg.waitForFunction(() => document.querySelector('.lcard.big img')?.complete);
    await pg.evaluate(() => { const c = document.querySelector('.lcard.big').closest('.post'); scrollTo(0, c.getBoundingClientRect().top + scrollY - 60); }); await pg.waitForTimeout(200);
  }],
  ['link-card-compact', 'p/@vesper'],
  ['link-card-warning', async (pg) => { await go(pg, 'p/@vesper'); await pg.locator('.post .lcard').first().click(); await pg.waitForSelector('dialog[open] .out-url'); }],
  ['composer-link-preview', async (pg) => {
    await go(pg, ''); await pg.keyboard.press('n'); await pg.waitForSelector('dialog[open] textarea');
    await pg.keyboard.type('Worth a read: https://example.org/local-first-social'); await pg.waitForSelector('dialog[open] .lcard.draft'); await pg.waitForTimeout(300);
  }],
  ['composer-link-preview-compact', async (pg) => {
    await go(pg, ''); await pg.keyboard.press('n'); await pg.waitForSelector('dialog[open] textarea');
    await pg.keyboard.type('Notes on deletes https://vesper.example/notes/gossip-deletes'); await pg.waitForSelector('dialog[open] .lcard.draft');
  }],
  ['composer-link-preview-removed', async (pg) => {
    await go(pg, ''); await pg.keyboard.press('n'); await pg.waitForSelector('dialog[open] textarea');
    await pg.keyboard.type('Worth a read: https://example.org/local-first-social'); await pg.waitForSelector('dialog[open] .lcard.draft');
    await pg.getByRole('button', { name: 'Remove link preview' }).click();
  }],
];

/* ---------- RKUI4 (SET=rkui4 → shots/rkui4/): emoji picker, drop and paste, GIF/video cards ---------- */
const compose = async (pg, text) => {
  await go(pg, ''); await pg.keyboard.press('n'); await pg.waitForSelector('dialog[open] textarea');
  if (text) await pg.locator('dialog[open] textarea').fill(text);
};
const picker = async (pg, sel = 'dialog[open] .emoji-b') => { await pg.locator(sel).click(); await pg.waitForSelector('.emoji-pop .ej'); await pg.waitForTimeout(150); };
const setRecent = (pg, list) => pg.evaluate((l) => localStorage.setItem('rocket.emoji.recent', JSON.stringify(l)), list);
/** Drag or paste on an element with a DataTransfer built in the page (as in the e2e). */
const transfer = (pg, sel, kinds, { uri, text, file }) => pg.locator(sel).evaluate((el, [kinds, uri, text, file]) => {
  for (const kind of kinds) {
    const dt = new DataTransfer();
    if (uri) dt.setData('text/uri-list', uri);
    if (text) dt.setData('text/plain', text);
    if (file) dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], file.name, { type: file.type }));
    el.dispatchEvent(kind === 'paste' ? new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }) : new DragEvent(kind, { dataTransfer: dt, bubbles: true, cancelable: true }));
  }
}, [kinds, uri, text, file]);
/** Scroll the first media card into view; `play` fakes the other site with a stand-in picture (never the network). */
const mediaCard = async (pg, env, who, play) => {
  if (!pg.faked) {
    pg.faked = true;
    const { cardPng } = await import('../dev/avatars.mjs');
    await pg.route('https://media.gifs.example/**', (r) => r.fulfill({ status: 200, contentType: 'image/gif', body: cardPng('gif-frame') }));
    await pg.route('https://cdn.clips.example/**', (r) => r.fulfill({ status: 404, body: '' }));
  }
  await go(pg, 'p/@' + who);
  await pg.waitForFunction(() => document.querySelector('.lcard.media .lc-media img')?.complete);
  await pg.evaluate(() => { const c = document.querySelector('.lcard.media').closest('.post'); scrollTo(0, c.getBoundingClientRect().top + scrollY - 60); }); await pg.waitForTimeout(200);
  if (play) { await pg.locator('.lcard.media .lc-play').first().click(); await pg.waitForTimeout(500); }
};
const RKUI4 = [
  ['emoji-picker', async (pg) => { await setRecent(pg, []); await compose(pg, 'Launch day for the new page '); await picker(pg); }],
  ['emoji-recent', async (pg) => { await setRecent(pg, ['🚀', '🎉', '🔥', '👀', '🙏', '❤️', '😂', '✅', '💯', '🤝']); await compose(pg, 'Launch day for the new page 🚀'); await picker(pg); }],
  ['emoji-search', async (pg) => { await compose(pg, 'Thanks everyone '); await picker(pg); await pg.keyboard.type('heart'); await pg.waitForTimeout(200); }],
  ['emoji-search-empty', async (pg) => { await compose(pg, 'Thanks everyone '); await picker(pg); await pg.keyboard.type('zzqx'); await pg.waitForTimeout(200); }],
  ['emoji-keyboard', async (pg) => { await compose(pg, 'Ready '); await picker(pg); await pg.keyboard.press('ArrowDown'); await pg.keyboard.press('ArrowRight'); await pg.keyboard.press('ArrowDown'); await pg.waitForTimeout(150); }],
  ['emoji-category-flags', async (pg) => { await compose(pg, 'Hello from '); await picker(pg); await pg.locator('.ej-cats [aria-label="Flags"]').click(); await pg.waitForTimeout(300); }],
  ['emoji-inserted', async (pg) => { await compose(pg, 'Launch day  for the page'); await pg.locator('dialog[open] textarea').evaluate((el) => el.setSelectionRange(11, 11)); await picker(pg); await pg.locator('#emoji-q').fill('rocket'); await pg.keyboard.press('Enter'); await pg.keyboard.press('Escape'); }],
  ['emoji-reply', async (pg) => {
    await go(pg, ''); await pg.getByRole('tab', { name: 'Latest' }).click(); await settle(pg);
    await pg.locator('.post [aria-label^="Reply"]').first().click(); await pg.locator('dialog[open] textarea').fill('Agreed '); await picker(pg);
  }],
  ['emoji-dm', async (pg) => { await go(pg, R.dm('mara')); await pg.locator('#dm-in').fill('See you at the meetup '); await picker(pg, '.dm-compose .emoji-b'); }],
  ['compose-drop-highlight', async (pg) => { await compose(pg, 'Status page: '); await transfer(pg, 'dialog[open] textarea', ['dragenter', 'dragover'], { uri: 'https://relaywatch.example/fra-2' }); }],
  ['compose-dropped-link', async (pg) => {
    await compose(pg, 'Status page:'); await transfer(pg, 'dialog[open] textarea', ['dragenter', 'dragover', 'drop'], { uri: 'https://relaywatch.example/fra-2' });
    await pg.waitForSelector('dialog[open] .lcard.draft'); await pg.waitForTimeout(300);
  }],
  ['compose-pasted-link', async (pg) => {
    await compose(pg, 'Worth reading '); await transfer(pg, 'dialog[open] textarea', ['paste'], { text: 'https://vesper.example/notes/gossip-deletes' });
    await pg.waitForSelector('dialog[open] .lcard.draft');
  }],
  ['compose-image-file-note', async (pg) => { await compose(pg, 'Look at this '); await transfer(pg, 'dialog[open] textarea', ['dragenter', 'drop'], { file: { name: 'photo.png', type: 'image/png' } }); }],
  ['dm-image-file-note', async (pg) => { await go(pg, R.dm('mara')); await transfer(pg, '#dm-in', ['paste'], { file: { name: 'shot.png', type: 'image/png' } }); }],
  ['gif-card', (pg, env) => mediaCard(pg, env, 'felix', false)],
  ['gif-card-playing', (pg, env) => mediaCard(pg, env, 'felix', true)],
  ['video-card', (pg, env) => mediaCard(pg, env, 'ines', false)],
  ['video-card-failed', (pg, env) => mediaCard(pg, env, 'ines', true)],
  ['compose-gif-preview', async (pg) => { await compose(pg, 'Mood https://gifs.example/relay-dance'); await pg.waitForSelector('dialog[open] .lcard.draft.media'); await pg.waitForTimeout(300); }],
  ['profile-counts-node-shape', 'p/@mara'],
];

// Moderators (SET=mods): founder appoints, moderator reviews and restores hidden posts.
const modOf = (env) => env.server.world.communities.find((c) => c.key !== env.server.world.me.key && c.moderators.includes(env.server.world.me.key) && c.joined && !c.closed);
const withHidden = (env) => {
  const w = env.server.world, c = modOf(env);
  const shown = w.posts.filter((p) => p.community === c.id && !p.deleted);
  for (const p of shown.slice(0, 2)) p.hiddenIn = c.id;
  env.server.change('feed');
};
const MODS = [
  ['community-moderators', async (pg, env) => {
    const c = mine(env), w = env.server.world;
    if (!c.moderators.includes(w.key('noor'))) c.moderators = [...c.moderators, w.key('noor')];
    env.server.change('communities'); await editCommunity(pg, env);
  }],
  ['community-moderators-search', async (pg, env) => { await editCommunity(pg, env); await pg.getByRole('textbox', { name: 'Find a moderator' }).fill('pri'); await pg.waitForSelector('dialog[open] .mod-sugg'); }],
  ['community-create-moderators', async (pg) => {
    await go(pg, 'communities'); await pg.getByRole('button', { name: 'Create' }).click(); await pg.waitForSelector('dialog[open]');
    await pg.locator('dialog[open] .field input').fill('Relay operators EU');
    await pg.getByRole('button', { name: 'Add moderators (optional)' }).click();
    await pg.getByRole('textbox', { name: 'Find a moderator' }).fill('mara');
    await pg.locator('dialog[open] .mod-sugg .mod-row').first().getByRole('button', { name: 'Add' }).click();
  }],
  ['community-moderator-menu', async (pg, env) => { await go(pg, 'communities/' + modOf(env).id); await pg.locator('main .post').first().getByRole('button', { name: 'More' }).click(); await pg.waitForSelector('.menu'); }],
  ['community-hidden-posts', async (pg, env) => { withHidden(env); await go(pg, 'communities/' + modOf(env).id); await pg.getByRole('tab', { name: 'Hidden posts' }).click(); await pg.waitForSelector('.hidden-row'); }],
  ['community-hidden-empty', async (pg, env) => { await go(pg, 'communities/' + mine(env).id); await pg.getByRole('tab', { name: 'Hidden posts' }).click(); await pg.waitForSelector('main .empty'); }],
];

const EDIT_SET = process.env.SET === 'edits';
const LIST = EDIT_SET ? EDITS : process.env.SET === 'rkui3' ? RKUI3 : process.env.SET === 'rkui4' ? RKUI4 : process.env.SET === 'mods' ? MODS : SURFACES;
const only = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
const env = await setup();
const problems = [];
const files = [];
try {
  for (const [dev, device] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    for (const theme of ['dark', 'light']) {
      const pg = await open(env.browser, env.base, env.server, { theme, device });
      for (const [name, how, opt = {}] of LIST) {
        if (only && !only.test(name)) continue;
        if (opt.desktop && dev === 'phone') continue;
        // A toast from the shot before must not show in this one.
        await pg.waitForFunction(() => !document.querySelector('.toast.on'), null, { timeout: 4000 }).catch(() => {});
        await pg.keyboard.press('Escape').catch(() => {});
        // An open emoji picker takes the first Escape; the second closes its composer.
        if (LIST === RKUI4) await pg.keyboard.press('Escape').catch(() => {});
        await pg.evaluate(() => document.querySelectorAll('dialog[open]').forEach((d) => d.close()));
        if (typeof how === 'string') await go(pg, how); else await how(pg, env);
        await settle(pg);
        if (!name.includes('hover')) await pg.mouse.move(0, 0);
        // The Escape above counts as keyboard use: a button focused by a click would show its focus ring.
        if (LIST === RKUI3 || LIST === RKUI4) await pg.evaluate(() => { if (document.activeElement?.matches('button:not(dialog button)')) document.activeElement.blur(); });
        const over = await pg.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        if (over > 0) problems.push(`${dev}/${theme}/${name}: horizontal overflow ${over}px`);
        const file = join(OUT, `${name}--${dev}--${theme}.png`);
        await pg.screenshot({ path: file });
        files.push(file);
        opt.after?.(env);
      }
      // RKUI3's failed-follow shot answers 503 on purpose.
      // RKUI4's failed-video shot answers 404 on purpose.
      for (const e of pg.errors) if (!(LIST === RKUI3 && /status of 503/.test(e)) && !(LIST === RKUI4 && /status of 404/.test(e))) problems.push(`${dev}/${theme}: console: ${e}`);
      await pg.context().close();
    }
  }
  // AgentHub dashboard tab (sandboxed iframe), desktop, both themes.
  for (const theme of LIST !== SURFACES ? [] : ['dark', 'light']) {
    const ctx = await env.browser.newContext({ ...DESKTOP, colorScheme: theme });
    const pg = await ctx.newPage();
    await pg.goto(env.base + 'dev/hub');
    await pg.frameLocator('iframe').locator('.post').first().waitFor();
    await pg.waitForTimeout(400);
    const file = join(OUT, `hub-embedded--desktop--${theme}.png`);
    await pg.screenshot({ path: file });
    files.push(file);
    await ctx.close();
  }
} finally { await env.close(); }
console.log(files.length + ' screenshots in ' + OUT);
if (problems.length) { console.log(problems.join('\n')); process.exitCode = 1; }
