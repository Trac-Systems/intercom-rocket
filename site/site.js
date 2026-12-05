// The link page: reads the fragment, validates it strictly and points "Open in my Rocket" at the visitor's own Rocket.
// Nothing from the fragment is ever inserted as HTML; it never leaves the browser (no requests at all).
import { parseRoute, localUrl, KINDS, LOCAL } from './share-link.js';

const TITLES = {
  post: 'Open this post in your Rocket',
  profile: 'Open this profile in your Rocket',
  community: 'Open this community in your Rocket',
  list: 'Open this list in your Rocket',
  relay: 'Open this Relay in your Rocket',
  replay: 'Play this moment in your Rocket',
};

function show() {
  const item = parseRoute(location.hash);
  const url = item && localUrl(item);
  const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
  $('kind').textContent = url ? KINDS[item.kind] : 'Rocket';
  $('title').textContent = url ? TITLES[item.kind] : 'Open Rocket';
  /** @type {HTMLAnchorElement} */ ($('open')).href = url || LOCAL;
  document.title = url ? KINDS[item.kind] : 'Open in Rocket';
  document.documentElement.dataset.kind = url ? item.kind : 'none';
}

show();
addEventListener('hashchange', show);
