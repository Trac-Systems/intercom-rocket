// Apply the saved or requested theme before first paint (a file, not inline, so the CSP can stay strict).
try {
  var q = new URLSearchParams(location.search).get('theme');
  var t = q === 'dark' || q === 'light' ? q : localStorage.getItem('rocket.theme');
  if (t === 'dark' || t === 'light') document.documentElement.setAttribute('data-theme', t);
} catch (e) { /* storage off */ }
// Inside AgentHub (or any frame) the hub shows the app icon and name, so the page hides its own logo.
try { if (window.top !== window.self) document.documentElement.classList.add('embedded'); } catch (e) { document.documentElement.classList.add('embedded'); }
