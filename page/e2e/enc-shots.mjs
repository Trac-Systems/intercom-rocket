// Screenshots of the encryption note in the message header: node e2e/enc-shots.mjs <dir>
import { mkdir } from 'node:fs/promises';
import { setup, open, R, DESKTOP, PHONE } from './lib.mjs';

const out = process.argv[2] || 'shots-enc';
await mkdir(out, { recursive: true });
const env = await setup({ port: 7485 });
try {
  for (const [name, device] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    for (const [what, route] of [['dm', R.dm('mara')], ['group', R.group]]) {
      const pg = await open(env.browser, env.base, env.server, { device, route });
      await pg.waitForSelector('.chead .enc');
      await pg.screenshot({ path: `${out}/enc-${what}-${name}.png` });
      if (pg.errors.length) throw new Error(pg.errors.join('\n'));
      await pg.context().close();
    }
  }
} finally { await env.close(); }
console.log('shots in ' + out);
