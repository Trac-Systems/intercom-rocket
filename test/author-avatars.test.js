import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAvatar } from '../packages/social/src/avatar.js';
import { fixture, tool, until } from './fixture.js';

// A 96×96 WebP that fits into a signed card.
const WEBP = 'UklGRtYAAABXRUJQVlA4IMoAAACwBwCdASpgAGAAPtFosFMoJaSoIOgBABoJYwaB3szGq6iks9Ruv2APtHBlJn////lq/////4u/////7s/////6Bf////vAAP7wtrT/49f6Y4eTvs8JC8Vi0vTTietXzMnnZ4mmRmQ8gcGf1KT420QiYFMhk5Qg544nj41+3ZyJhQ5gkbvWI3Xo2u2ENmfJMr70lSckzt9BPA7Bq8z7Q1tB9eWEFfkfHr/3SbvRKpbsJeIDX+UVhi1FH0bXcVOflS9/iwj+1wd7AAAA';

test('posts carry their author\'s avatar and the directory reads cards by key, leaving unknown keys out', async t => {
  const env = await fixture(t);
  const author = await env.node('avatar-author');
  const reader = await env.node('avatar-reader');
  const hash = parseAvatar(WEBP).hash;
  await tool(author, 'profile', { set: { handle: 'pictured', avatar: WEBP } });
  const { post } = await tool(author, 'feed_post', { text: 'A post from an account with a picture' });

  // The page shows any author's picture from the post itself, without the directory listing the author.
  const row = await until(async () => {
    const found = (await tool(reader, 'feed_read', { scope: 'latest' })).posts.find(item => item.id === post.id);
    return found?.avatar ? found : undefined;
  });
  assert.equal(row.avatar, hash);
  const { posts } = await tool(reader, 'feed_read', { scope: 'thread', key: post.key, id: post.id });
  assert.equal(posts.find(item => item.id === post.id).avatar, hash);

  const unknown = 'ab'.repeat(32);
  const { accounts } = await tool(reader, 'directory', { keys: [unknown, author.publicKey, author.publicKey] });
  assert.deepEqual(accounts.map(account => [account.key, account.avatar]), [[author.publicKey, hash]]);
  assert.deepEqual((await tool(reader, 'directory', { keys: [unknown] })).accounts, []);
});
