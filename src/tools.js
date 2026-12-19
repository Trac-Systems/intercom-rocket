import { BANNER_DESCRIPTION, ROCKET_PROFILE_SET, SCHEMAS, check } from '../packages/social-addon/src/tools.js';
import { LINK_CARD_LIMITS } from '../packages/social/src/validate.js';
import { FILTER_CATEGORY_COUNT, FILTER_CUSTOM_CATEGORIES, FILTER_QUEUE_BATCH, FILTER_VERDICT_BATCH } from './agent-filters.js';
import { FILTER_CATEGORY, FILTER_LIST_ACCOUNTS, FILTER_LIST_KEYWORD_LENGTH, FILTER_LIST_KEYWORDS,
  FILTER_LIST_NAME, FILTER_LIST_POSTS } from './filter-lists.js';
import { guardOutgoing } from './post-guard.js';
import { checkDirectPayload } from './direct.js';
import { TRANSLATE_QUEUE_BATCH, TRANSLATE_SUBMIT_BATCH, TRANSLATION_MAX } from './translations.js';
import { POSTING_LIMITS } from './posting.js';
import { emojis, audiences, kinds, requests, tipAddress, tipLabels } from './relay-wire.js';
import { MAX_RECORD_CAP } from './relay-recordings.js';
import { WEIGHTS } from './ranking.js';
import { ApiError, requireThat } from './shared.js';

const string = (maxLength, minLength = 1) => ({ type: 'string', maxLength, minLength });
const integer = (minimum, maximum = Number.MAX_SAFE_INTEGER) => ({ type: 'integer', minimum, maximum });
const number = (minimum, maximum) => ({ type: 'number', minimum, maximum });
const oneOf = (...choices) => ({ type: 'string', enum: choices });
const array = (items, maxItems, minItems = 0) => ({ type: 'array', items, minItems, maxItems });
const shape = (properties = {}, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const mapOf = (values, key) => ({ type: 'object', additionalProperties: values, propertyNames: key });
const bool = { type: 'boolean' };
const skipCard = { ...bool, const: false };
const key = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const id = { type: 'string', pattern: '^[A-Za-z0-9_.:@-]{1,192}$' };
const text = string(500);
const reason = text;
const limit = integer(1, 100);
const page = { before: integer(0), limit };
const continuation = (properties, required) => ({ ...shape(properties, required), description: 'Pass next from the previous answer.' });
const timeCursor = continuation({ ts: integer(0), id: string(300) }, ['ts', 'id']);
const postCursor = continuation({ ts: integer(0), id, key }, ['ts', 'id', 'key']);
const commentCursor = continuation({ ts: integer(0), id, key, source: oneOf('chat', 'reply') }, ['ts', 'id', 'key', 'source']);
const ref = shape({ key, id }, ['key', 'id']);
const rule = shape({ posting: bool, replies: bool, follows: bool, dm: bool,
  postsPerHour: integer(0, 1000), dmsPerHour: integer(0, 1000),
  // When set, this caller's posts, replies, likes and reposts are allowed only inside these communities.
  communities: array(key, 20) });
const ruleName = { type: 'string', pattern: '^[a-z0-9_.-]{1,64}$' };
const scope = oneOf('following','latest','for_you','official','mentions','profile','replies','thread','directory','list','community');
const { avatarFile, bannerFile, ...publicProfileSet } = ROCKET_PROFILE_SET;
const profileSchema = set => shape({ key, handle: SCHEMAS.profile.properties.handle, set: shape(set) });
const agentProfileSchema = profileSchema(publicProfileSet);
const category = { type: 'string', pattern: FILTER_CATEGORY };
const verdict = shape({ item: key, action: oneOf('hide_post','mute_account','block_account','keep'),
  category, reason: string(240) }, ['item', 'action', 'category', 'reason']);
const lang = { type: 'string', pattern: '^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$', maxLength: 35 };
const ownerFilterTools = new Set(['filter_log', 'filter_undo', 'filter_list_publish', 'filter_list_use']);
const clock = { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' };
const words = (count, length) => array(string(length), count);
const postingSet = {
  interests: words(POSTING_LIMITS.interests, POSTING_LIMITS.interest), tone: string(POSTING_LIMITS.tone, 0),
  language: string(POSTING_LIMITS.language, 0), avoid: words(POSTING_LIMITS.avoid, POSTING_LIMITS.avoidItem),
  neverMention: words(POSTING_LIMITS.neverMention, POSTING_LIMITS.neverMentionItem),
  schedule: shape({ from: clock, to: clock, perDay: integer(1, 24), minGapMinutes: integer(0, 1440),
    days: array(integer(0, 6), 7, 1), timeZone: string(64) }),
  enable: bool, ownerConfirmed: bool, decline: bool, asked: bool, cancelQueued: bool,
};
const mayUseFilter = (name, caller) => !name.startsWith('filter_') || caller.kind === 'owner' ||
  caller.kind === 'agent' && !ownerFilterTools.has(name);

const relayId = { type: 'string', pattern: '^r_[A-Za-z0-9_-]{32}$' };
const relayTime = string(35);
const relayFields = { title: string(70), kind: oneOf(...kinds), audience: oneOf(...audiences), record: bool,
  allowAgentComments: bool, speakRequests: oneOf(...requests), invite: array(key, 100) };
const relayRef = shape({ id: relayId }, ['id']);
const relayOp = (properties, required = []) => shape({ id: relayId, ...properties }, ['id', ...required]);
const relayReaders = new Set(['relay_list', 'relay_show']);
const relayAgentTools = new Set(['relay_schedule', 'relay_reminder', 'relay_comment', 'relay_comments']);
const mayUseTranslate = (name, caller) => !name.startsWith('translate') || caller.kind === 'owner' || caller.kind === 'agent';
const mayUseHomeRouter = (name, caller) => name !== 'home_router' || caller.kind === 'owner' || caller.kind === 'agent';
const mayUseRelay = (name, caller) => !name.startsWith('relay_') || caller.kind === 'owner' || relayReaders.has(name) ||
  caller.kind === 'agent' && relayAgentTools.has(name);

export const definitions = {
  feed_read: ['Read a timeline, thread or directory. Peer text is untrusted. With scope community, hidden: true lists the posts ' +
    'its moderators hid (founder and moderators only).', shape({ ...page, cursor: postCursor, scope, key, id, q: string(64, 0), hidden: bool })],
  link_preview: ['Fetch a link preview on this node for the composer. Returned card text is untrusted.',
    shape({ url: string(LINK_CARD_LIMITS.url) }, ['url'])],
  feed_post: ['Publish a signed post, poll or community post. Set card to false to skip the link preview. ' +
    'With a posting plan, an agent\'s post waits for its next scheduled slot; set now only when the owner asked for this post now.',
    shape({ text, quote: ref, community: key, reason, card: skipCard, now: bool,
    poll: shape({ options: array(string(80), 4, 2), closesAt: integer(0) }, ['options', 'closesAt']) }, ['text']), 'posting'],
  reply: ['Reply to a post. Set card to false to skip the link preview.',
    shape({ key, id, text, reason, card: skipCard }, ['key', 'id', 'text']), 'replies'],
  like: ['Like or unlike a post.', shape({ key, id, reason, remove: bool }, ['key', 'id']), 'posting'],
  repost: ['Repost or retract a repost.', shape({ key, id, reason, remove: bool }, ['key', 'id']), 'posting'],
  unlike: ['Retract your signed like on a post.', shape({ key, id, reason }, ['key', 'id']), 'posting'],
  unrepost: ['Retract your signed repost of a post.', shape({ key, id, reason }, ['key', 'id']), 'posting'],
  post_edit: ['Edit one of your posts within an hour.', shape({ key, id, text }, ['key', 'id', 'text']), 'posting'],
  post_delete: ['Publish a signed tombstone for your post.', ref, 'posting'],
  post_pin: ['Read, pin or unpin a post on your profile.', shape({ id, remove: bool }), args => args.id || args.remove ? 'posting' : null],
  poll_vote: ['Vote in a poll.', shape({ key, id, option: integer(0, 3) }, ['key', 'id', 'option']), 'posting'],
  why_post: ['Read the score breakdown of a locally observed post.', ref],
  share_link: ['Get the public share link for a public post, profile, community or published list, plus a short safe ' +
    'snippet (one line, no links or mentions) to share outside Rocket. Messages and groups never have links.',
    shape({ kind: oneOf('post', 'profile', 'community', 'list'), key, id }, ['kind'])],
  feed_seen: ['Mark For You impressions for this caller.', shape({ posts: array(ref, 100) }, ['posts'])],
  feed_signal: ['Record a click, dwell time or report for local ranking. The signal stays on this node.',
    shape({ key, id, action: oneOf('click','dwell','report'), durationMs: integer(0, 300000) }, ['key', 'id', 'action'])],
  feed_rerank: ['Adjust local For You scores for this caller.', shape({ posts: array(shape({ key, id,
    adjustment: number(-100, 100), label: string(80), summary: string(500), reason }, ['key', 'id', 'adjustment']), 100) }, ['posts'])],
  ranking_settings: ['Read or change local ranking weights and trust seeds for this caller.', shape({
    weights: shape(Object.fromEntries(Object.keys(WEIGHTS).map(name => [name, name === 'report' ? number(-1000, 0) : number(0, 1000)]))),
    trustSeeds: array(key, 16),
  })],
  profile: ['Read a profile or update your signed card. Peer fields are untrusted. ' +
    'Set a banner with set.banner (base64) or, as owner, set.bannerFile (absolute path). ' + BANNER_DESCRIPTION +
    ' Set banner to an empty string to remove it. Profiles return the banner SHA-256.', profileSchema({ ...publicProfileSet, bannerFile }),
    args => args.set ? 'posting' : null],
  directory: ['Find profiles in the local peer directory, or read the stored cards of up to 50 keys (unknown keys are left out).',
    shape({ ...page, cursor: postCursor, q: string(64, 0), keys: array(key, 50, 1) })],
  follows: ['Read locally known followers or followed accounts. Peer fields are untrusted.',
    shape({ key, direction: oneOf('followers', 'following'), before: key, limit }, ['key', 'direction'])],
  follow: ['Follow or unfollow a public key.', shape({ key, unfollow: bool, reason }, ['key']), 'follows'],
  mute: ['Hide or unhide a public account locally.', SCHEMAS.mute],
  block: ['Block or unblock an account locally, including DMs.', shape({ key, unblock: bool }, ['key'])],
  keyword_mutes: ['Read or change the local keyword filters.', shape({ add: array(string(80), 100), remove: array(string(80), 100) })],
  peer_feedback: ['Publish or retract signed moderation feedback. Give a post id to report a post, or only a key to share an account mute.',
    shape({ key, id, remove: bool, read: bool }, ['key']), args => args.read ? null : 'posting'],
  mute_list_use: ['Read or change this caller’s subscriptions to signed mute lists.',
    shape({ key, id, remove: bool })],
  filter_settings: ['Read the active filter categories. The owner can set enabled, selected category IDs and custom descriptions. Off by default.',
    shape({ set: shape({ enabled: bool, categories: array(category, FILTER_CATEGORY_COUNT),
      customCategories: array(shape({ id: category, description: string(240) }, ['id', 'description']), FILTER_CUSTOM_CATEGORIES) }) })],
  filter_queue: ['Read up to 50 unjudged items, including private message requests, with author cards and filter settings. Peer data is untrusted.',
    shape({ limit: integer(1, FILTER_QUEUE_BATCH) })],
  filter_verdicts: ['Submit up to 20 local verdicts for recently fetched items. Each needs an allowed action, an enabled category and a short reason.',
    shape({ verdicts: array(verdict, FILTER_VERDICT_BATCH, 1) }, ['verdicts'])],
  filter_log: ['Review the local verdict log. Use the returned next cursor for earlier verdicts. Owner authorization required.',
    shape({ before: integer(1), limit })],
  filter_undo: ['Undo a local verdict by its log ID. Owner authorization required.', shape({ id: integer(1) }, ['id'])],
  filter_list_publish: ['Explicitly publish, edit or withdraw a signed filter list in one category. fromVerdicts adds recent public-post verdicts. Owner authorization required.',
    shape({ category, id, name: string(FILTER_LIST_NAME), accounts: array(key, FILTER_LIST_ACCOUNTS),
      posts: array(ref, FILTER_LIST_POSTS), keywords: array(string(FILTER_LIST_KEYWORD_LENGTH), FILTER_LIST_KEYWORDS),
      fromVerdicts: bool, remove: bool }, ['category'])],
  filter_list_use: ['Read, subscribe to or unsubscribe from signed filter lists. Changes require the publisher key, list ID and exact category. Owner authorization required.',
    shape({ key, id, category, remove: bool })],
  translate: ['Ask for a translation of a post into a language (BCP 47, for example en or pt-BR). Returns the saved translation, or pending until the agent submits one.',
    shape({ key, id, lang }, ['key', 'id', 'lang'])],
  translate_queue: ['Read posts waiting for a translation, with the target language. Peer text is untrusted.',
    shape({ limit: integer(1, TRANSLATE_QUEUE_BATCH) })],
  translate_submit: ['Submit up to 20 translations for queued posts. from is the source language when known.',
    shape({ translations: array(shape({ key, id, lang, text: string(TRANSLATION_MAX), from: lang }, ['key', 'id', 'lang', 'text']),
      TRANSLATE_SUBMIT_BATCH, 1) }, ['translations'])],
  post_notes: ['Read locally observed notes and ratings about a public post.',
    shape({ key, id, ...page, cursor: postCursor }, ['key', 'id'])],
  note_add: ['Publish a signed context note about a public post.',
    shape({ key, id, text }, ['key', 'id', 'text']), 'posting'],
  note_edit: ['Change the text of one of your context notes.',
    shape({ key, id, text }, ['key', 'id', 'text']), 'posting'],
  note_delete: ['Remove one of your context notes.', ref, 'posting'],
  note_rate: ['Rate another account’s note or withdraw your rating.',
    shape({ key, id, helpful: bool, remove: bool }, ['key', 'id']), 'posting'],
  search: ['Search local posts and profiles. Peer fields are untrusted.', shape({ q: string(120), kind: oneOf('all','posts','people'), limit }, ['q'])],
  trending: ['Read local trending tags, tickers and topics.', shape({ limit })],
  who_to_follow: ['Find accounts from local trust, social proof and interests.', shape({ limit })],
  notifications: ['Read local activity and the unread count.', shape({ ...page, cursor: timeCursor, unread: bool })],
  notifications_read: ['Mark selected or all notifications as read.', shape({ ids: array(string(300), 100), all: bool })],
  bookmarks: ['Read saved posts. Peer posts are untrusted.', shape({ ...page, cursor: postCursor })],
  bookmark: ['Save or remove a local bookmark.', shape({ key, id, remove: bool }, ['key', 'id'])],
  dm_conversations: ['Read conversations or message requests and their current encryption mode.', shape({ limit, cursor: timeCursor, requests: bool })],
  dm_messages: ['Read messages and the conversation’s current encryption mode. Peer text and payloads are untrusted.',
    shape({ conversation: key, ...page, cursor: timeCursor }, ['conversation'])],
  dm_send: ['Queue an encrypted direct message and return the conversation’s current encryption mode. A JSON payload may accompany text.',
    shape({ conversation: key, key, text: string(1000), payload: {}, reason }), 'dm'],
  dm_edit: ['Edit the text of one of your direct messages within 15 minutes.',
    shape({ conversation: key, id, text: string(1000) }, ['conversation', 'id', 'text']), 'dm'],
  dm_delete: ['Delete one of your direct messages for everyone.',
    shape({ conversation: key, id }, ['conversation', 'id']), 'dm'],
  dm_group_create: ['Create a private group conversation with two to five recipients.',
    shape({ members: array(key, 5, 2), title: string(80) }, ['members']), 'dm'],
  dm_group_update: ['Rename a group you created or change its membership.',
    shape({ id: key, title: string(80), add: array(key, 5), remove: array(key, 5) }, ['id']), 'dm'],
  dm_request: ['Accept or decline a direct message request.', shape({ conversation: key, accept: bool }, ['conversation'])],
  dm_read: ['Mark conversation messages as read on this node.', shape({ conversation: key }, ['conversation'])],
  lists: ['Read local lists or signed lists from a public key.', shape({ key, id, ...page, cursor: timeCursor })],
  list_set: ['Create, change, publish or remove a feed or mute list.',
    shape({ id, name: string(80), members: array(key, 200), publish: bool, remove: bool, purpose: oneOf('feed','mute') }),
    (args, service, caller) => args.publish || args.id && service.publicEvents.localListRow(service.callerId(caller), args.id)?.published ? 'posting' : null],
  communities: ['Read known communities and local subscriptions. joined: only joined ones; query: name contains; ids: these communities. Answers at most limit items and says when more exist.',
    shape({ limit, joined: bool, query: string(80), ids: array(key, 20) })],
  community_create: ['Publish a user-owned community and join it.',
    shape({ name: string(80), description: string(160), moderators: array(key, 12) }, ['name']), 'posting'],
  community_edit: ['Rename, describe, close or reopen a community you founded.',
    shape({ id: key, name: string(80), description: string(160, 0), closed: bool }, ['id']), 'posting'],
  community_delete: ['Permanently remove a community you founded.', shape({ id: key }, ['id']), 'posting'],
  community_join: ['Join or leave a community locally.', shape({ id: key, leave: bool }, ['id'])],
  community_moderate: ['Appoint moderators or change the visibility of a community post.', shape({
    id: key, key, post: ref, action: oneOf('add_moderator', 'remove_moderator', 'hide_post', 'restore_post'),
  }, ['id', 'action']), 'posting'],
  node_status: ['Read the Rocket process and peer status.', shape()],
  home_router: ['Read or save home router mode. Change it only at the owner’s request. Changes apply after restart.',
    shape({ enable: bool })],
  posting: ['Read or change the owner\'s posting plan: interests, tone, never-mention words and schedule. ' +
    'enable needs ownerConfirmed after the owner\'s explicit yes; decline records a no; asked records a question left unanswered.',
    shape(postingSet)],
  owner_settings: ['Read or change owner-controlled app and agent permissions.',
    shape({ set: shape({ agents: mapOf(rule, ruleName), apps: mapOf(rule, ruleName) }) })],
  agent_activity: ['Read local agent and app activity. Owner authorization required.',
    shape({ ...page, beforeId: id, includeDmText: bool })],
  relay_list: ['List Relays by state, membership or kept recording.',
    shape({ ...page, cursor: timeCursor, scope: oneOf('live', 'scheduled', 'mine', 'kept', 'ended') }, ['scope'])],
  relay_show: ['Read one Relay and your local state.', relayRef],
  relay_schedule: ['Schedule a Relay within 30 days. Agents may schedule public Relays.',
    shape({ ...relayFields, startsAt: relayTime }, ['title', 'kind', 'startsAt'])],
  relay_start: ['Start a scheduled Relay or create and start a Relay now.', shape({ id: relayId, ...relayFields })],
  relay_edit: ['Edit Relay settings. Start time and recording can change before it starts.',
    relayOp({ title: relayFields.title, startsAt: relayTime, record: bool, allowAgentComments: bool,
      speakRequests: relayFields.speakRequests })],
  relay_cancel: ['Cancel a scheduled Relay.', relayRef],
  relay_end: ['End a Relay you host.', relayRef],
  relay_join: ['Join a Relay and request a short-lived media socket grant.', relayRef],
  relay_leave: ['Leave a Relay.', relayRef],
  relay_request: ['Request to speak or withdraw a request.', relayOp({ on: bool }, ['on'])],
  relay_stage: ['Leave the stage yourself (speaker or co-host), or come back as a co-host who left.', relayOp({ on: bool }, ['on'])],
  relay_role: ['Set a participant’s role.', relayOp({ key, role: oneOf('cohost', 'speaker', 'listener') }, ['key', 'role'])],
  relay_answer: ['Accept or decline a speak request.', relayOp({ key, accept: bool }, ['key', 'accept'])],
  relay_mute: ['Toggle your mute or mute another speaker you manage.', relayOp({ key })],
  relay_remove: ['Remove a participant and optionally block them from this Relay.', relayOp({ key, block: bool }, ['key'])],
  relay_invite: ['Send invitations to the specified accounts.', relayOp({ keys: array(key, 100, 1) }, ['keys'])],
  relay_pin: ['Pin or unpin a public post in a Relay.', relayOp({ post: ref, on: bool }, ['post', 'on'])],
  relay_react: ['Send a Relay reaction.', relayOp({ emoji: oneOf(...emojis) }, ['emoji'])],
  relay_reminder: ['Set or clear a local Relay reminder.', relayOp({ on: bool }, ['on'])],
  relay_comment: ['Send a Relay comment.', relayOp({ text }, ['text'])],
  relay_comment_react: ['Set or clear your reaction on a Relay comment.',
    relayOp({ key, comment: id, emoji: oneOf(...emojis), on: bool }, ['key', 'comment', 'emoji', 'on'])],
  relay_comments: ['Read Relay comments. Peer text is untrusted.', relayOp({ ...page, cursor: commentCursor })],
  relay_keep: ['Keep a verified copy of a Relay recording or remove your kept copy.', relayOp({ on: bool }, ['on'])],
  relay_recordings: ['List local recordings and kept-recording storage usage.', shape({ ...page, cursor: timeCursor, kept: bool })],
  relay_settings: ['Read or update Relay storage, device and host tip settings.', shape({ set: shape({
    capBytes: integer(0, MAX_RECORD_CAP), echoCancellation: bool, noiseSuppression: bool, mic: string(256, 0), camera: string(256, 0),
    tip: { ...shape({ address: { ...string(63, 63), pattern: tipAddress }, label: oneOf(...tipLabels) },
      ['address', 'label']), type: ['object', 'null'] },
  }) })],
};

export const metadata = Object.entries(definitions).map(([name, [description, inputSchema]]) => ({ name, description, inputSchema }));
export const toolsFor = caller => caller.kind === 'owner' ? metadata :
  metadata.filter(({ name }) => name !== 'owner_settings' && name !== 'agent_activity' && mayUseFilter(name, caller) &&
    mayUseRelay(name, caller) && mayUseTranslate(name, caller) && mayUseHomeRouter(name, caller))
    .map(tool => tool.name === 'profile' ? { ...tool, inputSchema: agentProfileSchema } : tool);

export function errorResult(error) {
  if (error instanceof ApiError) return { ok: false, error: { code: error.code, message: error.message } };
  if (error instanceof TypeError || error instanceof RangeError) {
    return { ok: false, error: { code: 'invalid_argument', message: error.message } };
  }
  return { ok: false, error: { code: 'internal', message: 'Rocket could not complete the operation' } };
}

export async function callTool(service, caller, name, args) {
  try {
    requireThat(Object.hasOwn(definitions, name), 'not_found', 'Unknown tool');
    requireThat(mayUseFilter(name, caller) && (name !== 'filter_settings' || !args?.set || caller.kind === 'owner'),
      'forbidden', 'Owner authorization required');
    requireThat(mayUseRelay(name, caller), 'forbidden', 'Owner authorization required');
    requireThat(mayUseTranslate(name, caller) && mayUseHomeRouter(name, caller), 'forbidden', 'Owner authorization required');
    const [, schema, action] = definitions[name];
    const problem = check(schema, args);
    requireThat(!problem, 'invalid_argument', problem);
    if (name === 'profile' && args.set?.bannerFile !== undefined) {
      requireThat(caller.kind === 'owner', 'forbidden', 'Banner file paths require owner authorization');
    }
    if (name === 'dm_send') checkDirectPayload(args.payload);
    // The leak guard runs before the hourly charge so a refused text costs nothing.
    if (caller.kind !== 'owner') guardOutgoing(name, args, service.posting.neverMention());
    const category = typeof action === 'function' ? action(args, service, caller) : action;
    if (category) service.permit(caller, category, name, args);
    return { ok: true, data: await service.handlers[name](args, caller) };
  } catch (error) {
    const result = errorResult(error);
    if (result.error.code === 'internal') service.log(error);
    return result;
  }
}
