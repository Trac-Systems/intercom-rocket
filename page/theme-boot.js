// Apply the saved or requested theme before first paint (a file, not inline, so the CSP can stay strict).
try {
  var q = new URLSearchParams(location.search).get('theme');
  var t = q === 'dark' || q === 'light' ? q : localStorage.getItem('rocket.theme');
  if (t === 'dark' || t === 'light') document.documentElement.setAttribute('data-theme', t);
} catch (e) { /* storage off */ }
// Inside AgentHub (or any frame) the hub shows the app icon and name, so the page hides its own logo.
try { if (window.top !== window.self) document.documentElement.classList.add('embedded'); } catch (e) { document.documentElement.classList.add('embedded'); }
// Left nav: the owner's collapse/expand choice (lib/navpref.js), else the icon rail from 1280 px down.
try {
  var n = null; try { n = localStorage.getItem('rocket.nav'); } catch (e) { /* storage off */ }
  var rail = n === 'min' || (n !== 'full' && matchMedia('(max-width: 1280px)').matches);
  document.documentElement.setAttribute('data-nav', rail ? 'rail' : 'full');
} catch (e) { /* old browser: CSS default (labels) */ }
