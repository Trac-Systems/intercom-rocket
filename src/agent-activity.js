import { DAY, UNTRUSTED, iso, requireThat } from './shared.js';

const MAX_AGE = 30 * DAY;
const MAX_ENTRIES = 2000;

export class AgentActivity {
  constructor({ sql, transaction, now, direct }) {
    Object.assign(this, { sql, transaction, now, direct });
  }

  record(caller, entries) {
    if (caller.kind === 'owner' || !entries.length) return;
    const ts = this.now();
    this.transaction(() => {
      const insert = this.sql('INSERT INTO rocket_agent_activity(ts,agent,kind,action,details) VALUES(?,?,?,?,?)');
      let sequence;
      for (const { action, ...details } of entries) {
        sequence = insert.run(ts, caller.id, caller.kind, action, JSON.stringify(details)).lastInsertRowid;
      }
      this.sql('DELETE FROM rocket_agent_activity WHERE sequence<=?').run(sequence - MAX_ENTRIES);
    });
  }

  read({ before = Number.MAX_SAFE_INTEGER, beforeId, limit = 20, includeDmText = false }, caller) {
    requireThat(caller.kind === 'owner', 'forbidden', 'Owner authorization required');
    const sequence = beforeId === undefined ? 0 : Number(beforeId);
    requireThat(beforeId === undefined || before !== Number.MAX_SAFE_INTEGER &&
      /^[1-9][0-9]*$/u.test(beforeId) && Number.isSafeInteger(sequence), 'invalid_argument', 'Invalid activity cursor');
    const rows = this.sql(`SELECT * FROM rocket_agent_activity WHERE ts>=? AND (ts,sequence)<(?,?)
      ORDER BY ts DESC,sequence DESC LIMIT ?`).all(this.now() - MAX_AGE, before, sequence, limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    const last = rows.at(-1);
    const items = rows.map(row => {
      const details = JSON.parse(row.details);
      const dm = row.action === 'dm' ? this.direct.activityDetails(details.conversation, details.messageId, includeDmText) : {};
      return { id: String(row.sequence), at: iso(row.ts), agent: row.agent, credentialKind: row.kind,
        action: row.action, ...details, ...dm };
    });
    return { notice: UNTRUSTED, items, ...(more && { next: { before: last.ts, beforeId: String(last.sequence) } }) };
  }

  expire(now) {
    this.sql('DELETE FROM rocket_agent_activity WHERE ts<?').run(now - MAX_AGE);
  }
}
