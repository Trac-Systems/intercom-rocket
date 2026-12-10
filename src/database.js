export const rocketMigrations = [{
  id: 'rocket-001',
  up(db) {
    db.exec(`
      CREATE TABLE rocket_follow_edges (
        author TEXT NOT NULL,target TEXT NOT NULL,ts INTEGER NOT NULL,following INTEGER NOT NULL,event TEXT NOT NULL,
        PRIMARY KEY(author,target)
      ) WITHOUT ROWID;
      CREATE INDEX rocket_follow_target ON rocket_follow_edges(target,ts DESC,author);
      CREATE INDEX rocket_follow_time ON rocket_follow_edges(ts);
      CREATE TABLE rocket_blocks (key TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE rocket_keywords (caller TEXT NOT NULL,word TEXT NOT NULL,PRIMARY KEY(caller,word)) WITHOUT ROWID;
      CREATE TABLE rocket_preferences (
        caller TEXT PRIMARY KEY, weights TEXT NOT NULL, seeds TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE rocket_impressions (
        caller TEXT NOT NULL, key TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL,
        PRIMARY KEY(caller,key,id)
      ) WITHOUT ROWID;
      CREATE INDEX rocket_impressions_time ON rocket_impressions(ts);
      CREATE TABLE rocket_reranks (
        caller TEXT NOT NULL, key TEXT NOT NULL, id TEXT NOT NULL, adjustment REAL NOT NULL,
        label TEXT, summary TEXT, ts INTEGER NOT NULL, PRIMARY KEY(caller,key,id)
      ) WITHOUT ROWID;
      CREATE INDEX rocket_reranks_time ON rocket_reranks(ts);
      CREATE TABLE rocket_signals (
        caller TEXT NOT NULL,key TEXT NOT NULL,id TEXT NOT NULL,click INTEGER NOT NULL DEFAULT 0,dwell INTEGER NOT NULL DEFAULT 0,
        report INTEGER NOT NULL DEFAULT 0,ts INTEGER NOT NULL,PRIMARY KEY(caller,key,id)
      ) WITHOUT ROWID;
      CREATE INDEX rocket_signals_time ON rocket_signals(ts);
      CREATE TABLE rocket_shares (
        key TEXT NOT NULL,id TEXT NOT NULL,author TEXT NOT NULL,ts INTEGER NOT NULL,PRIMARY KEY(key,id,author)
      ) WITHOUT ROWID;
      CREATE INDEX rocket_shares_time ON rocket_shares(ts);
      CREATE TABLE rocket_notifications (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, ts INTEGER NOT NULL,
        post_key TEXT, post_id TEXT, conversation TEXT, read INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX rocket_notification_time ON rocket_notifications(ts DESC,id DESC);
      CREATE INDEX rocket_notification_unread ON rocket_notifications(ts DESC,id DESC) WHERE read=0;
      CREATE INDEX rocket_notification_conversation ON rocket_notifications(conversation) WHERE read=0;
      CREATE TABLE rocket_bookmarks (key TEXT NOT NULL,id TEXT NOT NULL,ts INTEGER NOT NULL, PRIMARY KEY(key,id));
      CREATE INDEX rocket_bookmark_time ON rocket_bookmarks(ts DESC,id DESC,key DESC);
      CREATE TABLE rocket_settings (name TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE rocket_usage (caller TEXT NOT NULL,kind TEXT NOT NULL,hour INTEGER NOT NULL,n INTEGER NOT NULL,
        PRIMARY KEY(caller,kind)) WITHOUT ROWID;
      CREATE TABLE rocket_credentials (kind TEXT NOT NULL,id TEXT NOT NULL,hash TEXT NOT NULL UNIQUE,
        PRIMARY KEY(kind,id)) WITHOUT ROWID;
      CREATE INDEX rocket_usage_time ON rocket_usage(hour);
      CREATE TABLE rocket_extensions (
        key TEXT NOT NULL,id TEXT NOT NULL,ts INTEGER NOT NULL,channel TEXT NOT NULL,
        envelope TEXT NOT NULL, PRIMARY KEY(key,id)
      );
      CREATE INDEX rocket_extensions_time ON rocket_extensions(ts);
      CREATE INDEX rocket_extensions_author ON rocket_extensions(key,ts DESC,id DESC);
      CREATE INDEX rocket_extensions_author_channel ON rocket_extensions(key,channel,ts DESC,id DESC);
      CREATE TABLE rocket_edits (
        key TEXT NOT NULL,id TEXT NOT NULL,text TEXT NOT NULL,ts INTEGER NOT NULL,event TEXT NOT NULL,
        PRIMARY KEY(key,id)
      ) WITHOUT ROWID;
      CREATE INDEX rocket_edits_time ON rocket_edits(ts);
      CREATE TABLE rocket_tombstones (key TEXT NOT NULL,id TEXT NOT NULL,ts INTEGER NOT NULL,PRIMARY KEY(key,id)) WITHOUT ROWID;
      CREATE INDEX rocket_tombstones_time ON rocket_tombstones(ts);
      CREATE TABLE rocket_pins (key TEXT PRIMARY KEY,id TEXT,ts INTEGER NOT NULL,event TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE rocket_polls (key TEXT NOT NULL,id TEXT NOT NULL,options TEXT NOT NULL,closes INTEGER NOT NULL,
        event TEXT NOT NULL,ts INTEGER NOT NULL,
        PRIMARY KEY(key,id), FOREIGN KEY(key,event) REFERENCES rocket_extensions(key,id) ON DELETE CASCADE);
      CREATE INDEX rocket_poll_event ON rocket_polls(key,event);
      CREATE TABLE rocket_votes (key TEXT NOT NULL,id TEXT NOT NULL,voter TEXT NOT NULL,
        option INTEGER NOT NULL,ts INTEGER NOT NULL,event TEXT NOT NULL,PRIMARY KEY(key,id,voter)) WITHOUT ROWID;
      CREATE INDEX rocket_votes_time ON rocket_votes(ts);
      CREATE INDEX rocket_votes_option ON rocket_votes(key,id,option,ts,voter);
      CREATE TABLE rocket_lists (key TEXT NOT NULL,id TEXT NOT NULL,name TEXT NOT NULL,members TEXT NOT NULL,
        published INTEGER NOT NULL,removed INTEGER NOT NULL DEFAULT 0, ts INTEGER NOT NULL,event TEXT NOT NULL,PRIMARY KEY(key,id)) WITHOUT ROWID;
      CREATE INDEX rocket_lists_visible ON rocket_lists(key,ts DESC,id DESC) WHERE removed=0;
      CREATE INDEX rocket_list_event ON rocket_lists(key,event);
      CREATE TABLE rocket_local_lists (caller TEXT NOT NULL,id TEXT NOT NULL,name TEXT NOT NULL,members TEXT NOT NULL,
        published INTEGER NOT NULL,ts INTEGER NOT NULL,PRIMARY KEY(caller,id)) WITHOUT ROWID;
      CREATE INDEX rocket_local_lists_time ON rocket_local_lists(caller,ts DESC,id DESC);
      CREATE TABLE rocket_communities (id TEXT PRIMARY KEY,key TEXT NOT NULL,name TEXT NOT NULL,description TEXT,
        moderators TEXT NOT NULL,ts INTEGER NOT NULL,event TEXT NOT NULL,joined INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX rocket_communities_time ON rocket_communities(ts DESC,id DESC);
      CREATE INDEX rocket_community_event ON rocket_communities(key,event);
      CREATE INDEX rocket_community_subscriptions ON rocket_communities(id) WHERE joined=1;
      CREATE TABLE rocket_community_moderation (community TEXT NOT NULL,key TEXT NOT NULL,id TEXT NOT NULL,
        hidden INTEGER NOT NULL,ts INTEGER NOT NULL,event TEXT NOT NULL,PRIMARY KEY(community,key,id)) WITHOUT ROWID;
      CREATE INDEX rocket_moderation_time ON rocket_community_moderation(ts);
      CREATE TABLE rocket_extra_posts (
        key TEXT NOT NULL,id TEXT NOT NULL,channel TEXT NOT NULL,text TEXT NOT NULL,ts INTEGER NOT NULL,parent_key TEXT,parent_id TEXT,
        PRIMARY KEY(key,id),FOREIGN KEY(key,id) REFERENCES rocket_extensions(key,id) ON DELETE CASCADE
      );
      CREATE INDEX rocket_extra_posts_channel ON rocket_extra_posts(channel,ts DESC,id DESC,key DESC);
      CREATE INDEX rocket_extra_posts_parent ON rocket_extra_posts(parent_key,parent_id,ts,id,key);
      CREATE TABLE rocket_community_reactions (
        community TEXT NOT NULL,key TEXT NOT NULL,id TEXT NOT NULL,author TEXT NOT NULL,kind TEXT NOT NULL,ts INTEGER NOT NULL,
        PRIMARY KEY(community,key,id,author,kind)) WITHOUT ROWID;
      CREATE INDEX rocket_community_reactions_time ON rocket_community_reactions(ts);
      CREATE INDEX rocket_community_reactions_kind ON rocket_community_reactions(community,key,id,kind,author);

      CREATE VIRTUAL TABLE rocket_search USING fts5(body, kind UNINDEXED, key UNINDEXED, id UNINDEXED, tokenize='unicode61');
      CREATE TABLE rocket_search_ids (kind TEXT NOT NULL,key TEXT NOT NULL,id TEXT NOT NULL,doc INTEGER UNIQUE,
        PRIMARY KEY(kind,key,id));
      CREATE TRIGGER rocket_post_index AFTER INSERT ON posts WHEN NEW.text<>'' BEGIN
        INSERT INTO rocket_search(body,kind,key,id) VALUES(NEW.text||' '||
          coalesce(json_extract(NEW.envelope,'$.message.tags'),'')||' '||
          coalesce(json_extract(NEW.envelope,'$.message.tickers'),''),
          'post',NEW.key,NEW.id);
        INSERT INTO rocket_search_ids VALUES('post',NEW.key,NEW.id,last_insert_rowid());
      END;
      CREATE TRIGGER rocket_post_unindex AFTER DELETE ON posts BEGIN
        DELETE FROM rocket_search WHERE rowid=(SELECT doc FROM rocket_search_ids WHERE kind='post' AND key=OLD.key AND id=OLD.id);
        DELETE FROM rocket_search_ids WHERE kind='post' AND key=OLD.key AND id=OLD.id;
      END;
      CREATE TRIGGER rocket_profile_index AFTER INSERT ON profiles BEGIN
        INSERT INTO rocket_search(body,kind,key,id)
        VALUES(NEW.handle||' '||coalesce(json_extract(NEW.card,'$.name'),'')||' '||coalesce(json_extract(NEW.card,'$.bio'),''),'person',NEW.key,'');
        INSERT INTO rocket_search_ids VALUES('person',NEW.key,'',last_insert_rowid());
      END;
      CREATE TRIGGER rocket_profile_reindex AFTER UPDATE OF card ON profiles WHEN NEW.card<>OLD.card BEGIN
        UPDATE rocket_search SET body=NEW.handle||' '||coalesce(json_extract(NEW.card,'$.name'),'')||' '||coalesce(json_extract(NEW.card,'$.bio'),'')
        WHERE rowid=(SELECT doc FROM rocket_search_ids WHERE kind='person' AND key=NEW.key AND id='');
      END;
      CREATE TRIGGER rocket_profile_unindex AFTER DELETE ON profiles BEGIN
        DELETE FROM rocket_search WHERE rowid=(SELECT doc FROM rocket_search_ids WHERE kind='person' AND key=OLD.key AND id='');
        DELETE FROM rocket_search_ids WHERE kind='person' AND key=OLD.key AND id='';
      END;
      CREATE TRIGGER rocket_extra_index AFTER INSERT ON rocket_extra_posts BEGIN
        INSERT INTO rocket_search(body,kind,key,id) VALUES(NEW.text,'post',NEW.key,NEW.id);
        INSERT INTO rocket_search_ids VALUES('post',NEW.key,NEW.id,last_insert_rowid());
      END;
      CREATE TRIGGER rocket_extra_unindex AFTER DELETE ON rocket_extra_posts BEGIN
        DELETE FROM rocket_search WHERE rowid=(SELECT doc FROM rocket_search_ids WHERE kind='post' AND key=OLD.key AND id=OLD.id);
        DELETE FROM rocket_search_ids WHERE kind='post' AND key=OLD.key AND id=OLD.id;
      END;
      CREATE INDEX rocket_posts_author ON posts(key,ts DESC,id DESC);
      CREATE INDEX rocket_posts_channel ON posts(channel,ts DESC,id DESC,key DESC);
      CREATE INDEX rocket_post_replies ON posts(parent_key,parent_id,ts,id,key);
      CREATE INDEX rocket_directory_time ON directory(ts DESC,id DESC,key DESC);
      CREATE INDEX rocket_directory_eviction ON directory(last_seen);
      CREATE INDEX rocket_inbound_time ON social_inbound(at);
      CREATE INDEX rocket_notification_by_key ON rocket_notifications(key);
      DROP VIEW social_hidden;
      CREATE VIEW social_hidden AS
        SELECT key FROM rocket_blocks UNION ALL SELECT key FROM mutes UNION ALL SELECT key FROM social_root_mutes
        WHERE muted=1 AND COALESCE((SELECT value FROM social_state WHERE name='useRootMutes'),'true')='true';
      DROP VIEW social_unmuted_posts;
      CREATE VIEW social_unmuted_posts AS SELECT p.* FROM posts p
        WHERE NOT EXISTS(SELECT 1 FROM social_hidden h WHERE h.key IN (p.key,p.target_key,p.parent_key))
          AND NOT EXISTS(SELECT 1 FROM rocket_tombstones t WHERE
            (t.key=p.key AND t.id=p.id) OR (t.key=p.target_key AND t.id=p.target_id));

      CREATE TABLE rocket_dm_conversations (
        id TEXT PRIMARY KEY,members TEXT NOT NULL,request INTEGER NOT NULL,
        rejected INTEGER NOT NULL DEFAULT 0,last_at INTEGER NOT NULL,unread INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX rocket_dm_conversation_time ON rocket_dm_conversations(last_at DESC,id DESC);
      CREATE TABLE rocket_dm_messages (
        conversation TEXT NOT NULL,id TEXT NOT NULL,key TEXT NOT NULL,ts INTEGER NOT NULL,
        ciphertext TEXT NOT NULL,read INTEGER NOT NULL,PRIMARY KEY(conversation,id),
        FOREIGN KEY(conversation) REFERENCES rocket_dm_conversations(id)
      );
      CREATE INDEX rocket_dm_message_time ON rocket_dm_messages(conversation,ts DESC,id DESC);
      CREATE INDEX rocket_dm_message_expiration ON rocket_dm_messages(ts) WHERE read=1;
      CREATE INDEX rocket_dm_unread ON rocket_dm_messages(conversation) WHERE read=0;
      CREATE TABLE rocket_dm_outbox (
        conversation TEXT NOT NULL,id TEXT NOT NULL,recipient TEXT NOT NULL,ciphertext TEXT NOT NULL,
        due INTEGER NOT NULL,attempt INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(conversation,id,recipient),
        FOREIGN KEY(conversation,id) REFERENCES rocket_dm_messages(conversation,id) ON DELETE CASCADE
      );
      CREATE INDEX rocket_dm_due ON rocket_dm_outbox(due);
    `);
    const add = db.prepare('INSERT INTO rocket_search(body,kind,key,id) VALUES(?,?,?,?)');
    const link = db.prepare('INSERT INTO rocket_search_ids VALUES(?,?,?,?)');
    const posts = db.prepare(`SELECT rowid,key,id,text||' '||coalesce(json_extract(envelope,'$.message.tags'),'')||' '||
      coalesce(json_extract(envelope,'$.message.tickers'),'') AS body FROM posts WHERE rowid>? AND text<>''
      ORDER BY rowid LIMIT 256`);
    const people = db.prepare('SELECT rowid,key,handle,card FROM profiles WHERE rowid>? ORDER BY rowid LIMIT 256');
    for (const [kind, source] of [['post', posts], ['person', people]]) {
      let cursor = 0;
      for (let rows = source.all(cursor); rows.length; rows = source.all(cursor)) {
        for (const row of rows) {
          const { name = '', bio = '' } = row.card ? JSON.parse(row.card) : {};
          const body = row.body ?? [row.handle, name, bio].join(' ');
          const id = row.id ?? '';
          link.run(kind, row.key, id, add.run(body, kind, row.key, id).lastInsertRowid);
        }
        cursor = rows.at(-1).rowid;
      }
    }
  },
}, {
  id: 'rocket-002',
  up(db) {
    db.exec(`
      ALTER TABLE rocket_lists ADD COLUMN purpose TEXT NOT NULL DEFAULT 'feed';
      ALTER TABLE rocket_local_lists ADD COLUMN purpose TEXT NOT NULL DEFAULT 'feed';
      CREATE TABLE rocket_mute_list_subscriptions (
        caller TEXT NOT NULL,key TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(caller,key,id)
      ) WITHOUT ROWID;
      CREATE TABLE rocket_peer_feedback (
        target TEXT NOT NULL,id TEXT NOT NULL,author TEXT NOT NULL,ts INTEGER NOT NULL,event TEXT NOT NULL,
        active INTEGER NOT NULL,PRIMARY KEY(target,id,author)
      ) WITHOUT ROWID;
      CREATE INDEX rocket_feedback_time ON rocket_peer_feedback(ts);
      CREATE INDEX rocket_feedback_target ON rocket_peer_feedback(target,id,ts DESC,author) WHERE active=1;
      CREATE TABLE rocket_post_notes (
        key TEXT NOT NULL,id TEXT NOT NULL,target_key TEXT NOT NULL,target_id TEXT NOT NULL,
        text TEXT NOT NULL,ts INTEGER NOT NULL,PRIMARY KEY(key,id),UNIQUE(key,target_key,target_id)
      );
      CREATE INDEX rocket_notes_target ON rocket_post_notes(target_key,target_id,ts DESC,id DESC,key DESC);
      CREATE INDEX rocket_notes_time ON rocket_post_notes(ts);
      CREATE TABLE rocket_note_ratings (
        key TEXT NOT NULL,id TEXT NOT NULL,author TEXT NOT NULL,helpful INTEGER NOT NULL,ts INTEGER NOT NULL,event TEXT NOT NULL,
        PRIMARY KEY(key,id,author)
      ) WITHOUT ROWID;
      CREATE INDEX rocket_note_ratings_time ON rocket_note_ratings(ts);
    `);
  },
}, {
  id: 'rocket-003',
  up(db) {
    db.exec(`
      ALTER TABLE rocket_extensions ADD COLUMN receipt_window INTEGER;
      CREATE INDEX rocket_extensions_receipts ON rocket_extensions(receipt_window) WHERE receipt_window IS NOT NULL;
      CREATE TABLE rocket_extension_windows (window INTEGER PRIMARY KEY,n INTEGER NOT NULL,bytes INTEGER NOT NULL);
      CREATE TABLE rocket_extension_usage (n INTEGER NOT NULL,bytes INTEGER NOT NULL);
      UPDATE rocket_extensions SET receipt_window=ts/300000
        WHERE key<>(SELECT json_extract(value,'$') FROM social_state WHERE name='quotaOwner');
      INSERT INTO rocket_extension_windows
        SELECT receipt_window,count(*),sum(128+octet_length(envelope))
        FROM rocket_extensions WHERE receipt_window IS NOT NULL GROUP BY receipt_window;
      INSERT INTO rocket_extension_usage SELECT coalesce(sum(n),0),coalesce(sum(bytes),0) FROM rocket_extension_windows;
      CREATE TRIGGER rocket_extension_charge AFTER INSERT ON rocket_extensions WHEN NEW.receipt_window IS NOT NULL BEGIN
        INSERT INTO rocket_extension_windows VALUES(NEW.receipt_window,1,128+octet_length(NEW.envelope))
          ON CONFLICT(window) DO UPDATE SET n=n+1,bytes=bytes+excluded.bytes;
        UPDATE rocket_extension_usage SET n=n+1,bytes=bytes+128+octet_length(NEW.envelope);
      END;
      CREATE TRIGGER rocket_extension_release AFTER DELETE ON rocket_extensions WHEN OLD.receipt_window IS NOT NULL BEGIN
        UPDATE rocket_extension_windows SET n=n-1,bytes=bytes-128-octet_length(OLD.envelope) WHERE window=OLD.receipt_window;
        UPDATE rocket_extension_usage SET n=n-1,bytes=bytes-128-octet_length(OLD.envelope);
      END;
    `);
  },
}, {
  id: 'rocket-004',
  up(db) {
    db.exec(`
      CREATE INDEX rocket_extra_author_time ON rocket_extra_posts(key,channel,ts DESC);

      CREATE TABLE rocket_like_retractions (
        author TEXT NOT NULL,key TEXT NOT NULL,id TEXT NOT NULL,event TEXT NOT NULL,
        through INTEGER NOT NULL,ts INTEGER NOT NULL,PRIMARY KEY(author,key,id)
      ) WITHOUT ROWID;
      CREATE INDEX rocket_like_retraction_time ON rocket_like_retractions(ts);
      CREATE TRIGGER rocket_accept_like BEFORE INSERT ON likes BEGIN
        SELECT RAISE(IGNORE) WHERE EXISTS (
          SELECT 1 FROM rocket_like_retractions r WHERE r.author=NEW.key AND r.key=NEW.target_key AND r.id=NEW.target_id
            AND (NEW.ts<r.through OR NEW.ts=r.through AND (r.event='' OR r.event=NEW.event))
        );
        DELETE FROM likes WHERE NEW.event GLOB NEW.key || ':*:rocket:like'
          AND key=NEW.key AND target_key=NEW.target_key AND target_id=NEW.target_id AND ts<NEW.ts;
      END;
      CREATE TRIGGER rocket_accept_repost BEFORE INSERT ON posts WHEN NEW.t='repost' BEGIN
        SELECT RAISE(IGNORE) WHERE EXISTS (
          SELECT 1 FROM rocket_tombstones t WHERE t.key=NEW.key AND t.id=NEW.id
        );
        DELETE FROM posts WHERE NEW.id GLOB NEW.key || ':*:rocket:*'
          AND key=NEW.key AND target_key=NEW.target_key AND target_id=NEW.target_id AND t='repost'
          AND coalesce(source_ts,ts)<coalesce(NEW.source_ts,NEW.ts);
      END;

      ALTER TABLE rocket_community_reactions ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE rocket_community_reactions ADD COLUMN event TEXT NOT NULL DEFAULT '';
      ALTER TABLE rocket_community_reactions ADD COLUMN revision INTEGER;
      ALTER TABLE rocket_peer_feedback ADD COLUMN revision INTEGER;
      ALTER TABLE rocket_note_ratings ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE rocket_note_ratings ADD COLUMN revision INTEGER;
      CREATE INDEX rocket_report_signal ON rocket_signals(key,id) WHERE report<>0;

      CREATE TABLE rocket_agent_activity (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,ts INTEGER NOT NULL,agent TEXT NOT NULL,kind TEXT NOT NULL,
        action TEXT NOT NULL,details TEXT NOT NULL
      );
      CREATE INDEX rocket_agent_activity_order ON rocket_agent_activity(ts DESC,sequence DESC);
    `);
  },
}, {
  id: 'rocket-005',
  up(db) {
    db.exec(`
      CREATE TABLE rocket_note_changes (
        key TEXT NOT NULL,id TEXT NOT NULL,text TEXT,ts INTEGER NOT NULL,event TEXT NOT NULL,revision INTEGER NOT NULL,
        PRIMARY KEY(key,id)
      ) WITHOUT ROWID;
      CREATE INDEX rocket_note_changes_time ON rocket_note_changes(ts);
      ALTER TABLE rocket_note_ratings ADD COLUMN version TEXT;

      CREATE TABLE rocket_community_state (
        id TEXT PRIMARY KEY,key TEXT NOT NULL,closed INTEGER NOT NULL,deleted INTEGER NOT NULL,
        ts INTEGER NOT NULL,event TEXT NOT NULL,revision INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX rocket_community_state_event ON rocket_community_state(key,event);
      CREATE TABLE rocket_community_transitions (
        key TEXT NOT NULL,event TEXT NOT NULL,id TEXT NOT NULL,ts INTEGER NOT NULL,revision INTEGER NOT NULL,
        closed INTEGER NOT NULL,PRIMARY KEY(key,event),
        FOREIGN KEY(key,event) REFERENCES rocket_extensions(key,id) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE INDEX rocket_community_transition_time ON rocket_community_transitions(id,ts DESC,revision DESC,event DESC);
    `);
  },
}, {
  id: 'rocket-006',
  up(db) {
    db.exec(`
      ALTER TABLE rocket_dm_messages ADD COLUMN sent_at INTEGER;
      ALTER TABLE rocket_dm_messages ADD COLUMN edited_at INTEGER;
      ALTER TABLE rocket_dm_messages ADD COLUMN edit_revision INTEGER;
      ALTER TABLE rocket_dm_messages ADD COLUMN edit_event TEXT;
      ALTER TABLE rocket_dm_messages ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE rocket_dm_dispatch (
        conversation TEXT NOT NULL,id TEXT NOT NULL,recipient TEXT NOT NULL,ciphertext TEXT NOT NULL,
        kind TEXT NOT NULL,target TEXT,due INTEGER NOT NULL,expires INTEGER NOT NULL,attempt INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(conversation,id,recipient)
      ) WITHOUT ROWID;
      CREATE INDEX rocket_dm_dispatch_due ON rocket_dm_dispatch(due);
      CREATE INDEX rocket_dm_dispatch_expiry ON rocket_dm_dispatch(expires);
      CREATE INDEX rocket_dm_dispatch_target ON rocket_dm_dispatch(conversation,target,kind);
      CREATE TABLE rocket_dm_pending_changes (
        conversation TEXT NOT NULL,target TEXT NOT NULL,author TEXT NOT NULL,id TEXT NOT NULL,
        original_at INTEGER NOT NULL,at INTEGER NOT NULL,revision INTEGER NOT NULL,deleted INTEGER NOT NULL,
        ciphertext TEXT NOT NULL,PRIMARY KEY(conversation,target,author)
      ) WITHOUT ROWID;
      CREATE INDEX rocket_dm_pending_age ON rocket_dm_pending_changes(at);
      CREATE INDEX rocket_dm_pending_author ON rocket_dm_pending_changes(author);
    `);
  },
}, {
  id: 'rocket-007',
  up(db) {
    db.exec(`
      ALTER TABLE rocket_dm_messages ADD COLUMN audience TEXT;
      CREATE INDEX rocket_dm_dispatch_recipient ON rocket_dm_dispatch(conversation,recipient,kind);
      CREATE INDEX rocket_dm_requests ON rocket_dm_conversations(id) WHERE request=1;
    `);
  },
}, {
  id: 'rocket-008',
  up(db) {
    db.exec(`
      CREATE TABLE rocket_filter_verdicts (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, item TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL, scope TEXT NOT NULL, id TEXT NOT NULL, key TEXT NOT NULL,
        action TEXT NOT NULL, category TEXT NOT NULL, reason TEXT NOT NULL, caller TEXT NOT NULL,
        ts INTEGER NOT NULL, undone_at INTEGER, UNIQUE(source,scope,id)
      );
      CREATE INDEX rocket_filter_effects ON rocket_filter_verdicts(category,action,key,id)
        WHERE undone_at IS NULL AND action<>'keep';
      CREATE TABLE rocket_filter_list_details (
        key TEXT NOT NULL, digest TEXT NOT NULL, event TEXT NOT NULL, posts TEXT NOT NULL, keywords TEXT NOT NULL,
        PRIMARY KEY(key,digest), FOREIGN KEY(key,event) REFERENCES rocket_extensions(key,id) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE INDEX rocket_filter_list_details_event ON rocket_filter_list_details(key,event);
      CREATE TABLE rocket_filter_list_subscriptions (
        key TEXT NOT NULL,id TEXT NOT NULL,category TEXT NOT NULL,
        digest TEXT,posts TEXT,keywords TEXT,PRIMARY KEY(key,id)
      ) WITHOUT ROWID;
      CREATE INDEX rocket_filter_extra_time ON rocket_extra_posts(ts DESC,id DESC,key DESC);
    `);
  },
}, {
  id: 'rocket-009',
  up(db) {
    db.exec(`
      CREATE INDEX rocket_reply_author_time ON rocket_extra_posts(key,ts DESC,id DESC) WHERE parent_id IS NOT NULL;
      CREATE INDEX rocket_active_follow_target ON rocket_follow_edges(target,author) WHERE following=1;
      CREATE INDEX rocket_active_follow_author ON rocket_follow_edges(author,target) WHERE following=1;
      CREATE TABLE rocket_post_cards (
        key TEXT NOT NULL,id TEXT NOT NULL,channel TEXT NOT NULL,event TEXT NOT NULL,
        ts INTEGER NOT NULL,card TEXT NOT NULL,image TEXT,
        PRIMARY KEY(key,id,channel), FOREIGN KEY(key,event) REFERENCES rocket_extensions(key,id) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE INDEX rocket_post_cards_image ON rocket_post_cards(image) WHERE image IS NOT NULL;
      CREATE INDEX rocket_post_cards_event ON rocket_post_cards(key,event);
      CREATE TABLE rocket_card_images (hash TEXT PRIMARY KEY,bytes BLOB NOT NULL,owned INTEGER NOT NULL);
    `);
  },
}, {
  id: 'rocket-010',
  up(db) {
    db.exec(`
      CREATE TABLE rocket_dm_keys (
        author TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK(generation>0),
        public_key BLOB NOT NULL CHECK(length(public_key)=1216),
        contact INTEGER NOT NULL DEFAULT 0, learned INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
      CREATE INDEX rocket_dm_keys_evict ON rocket_dm_keys(contact, learned);
    `);
  },
}, {
  id: 'rocket-011',
  up(db) {
    db.exec(`
      CREATE TABLE rocket_relays (
        id TEXT PRIMARY KEY, origin TEXT NOT NULL, audience TEXT NOT NULL, touched INTEGER NOT NULL, expires INTEGER NOT NULL, state_stale INTEGER,
        post_key TEXT, post_id TEXT, body TEXT NOT NULL, envelope TEXT, delivery_pending INTEGER NOT NULL DEFAULT 0,
        UNIQUE(post_key,post_id)
      ) WITHOUT ROWID;
      CREATE INDEX rocket_relays_touched ON rocket_relays(touched DESC,id);
      CREATE INDEX rocket_relays_origin ON rocket_relays(origin,touched);
      CREATE INDEX rocket_relays_expires ON rocket_relays(expires);
      CREATE TABLE rocket_relay_reminders (
        relay TEXT PRIMARY KEY REFERENCES rocket_relays(id) ON DELETE CASCADE,
        scheduled_at TEXT, live_at TEXT
      ) WITHOUT ROWID;
      CREATE TABLE rocket_relay_comments (
        relay TEXT NOT NULL REFERENCES rocket_relays(id) ON DELETE CASCADE,
        ts INTEGER NOT NULL, id TEXT NOT NULL, epoch INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(relay,ts,id)
      ) WITHOUT ROWID;
      CREATE TABLE rocket_relay_settings (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
      CREATE TABLE rocket_relay_recordings (
        relay TEXT PRIMARY KEY REFERENCES rocket_relays(id) ON DELETE CASCADE,
        owned INTEGER NOT NULL DEFAULT 0, kept INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
        duration INTEGER NOT NULL DEFAULT 0, count INTEGER NOT NULL DEFAULT 0, final INTEGER NOT NULL DEFAULT 0,
        stored INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
      CREATE TABLE rocket_relay_heads (
        relay TEXT NOT NULL REFERENCES rocket_relay_recordings(relay) ON DELETE CASCADE,
        seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(relay,seq)
      ) WITHOUT ROWID;
      CREATE TABLE rocket_relay_chunks (
        relay TEXT NOT NULL REFERENCES rocket_relay_recordings(relay) ON DELETE CASCADE,
        idx INTEGER NOT NULL, hash TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY(relay,idx)
      ) WITHOUT ROWID;
    `);
  },
}, {
  id: 'rocket-012',
  up(db) {
    db.exec(`
      CREATE TABLE rocket_translations (
        key TEXT NOT NULL, id TEXT NOT NULL, lang TEXT NOT NULL, source TEXT NOT NULL, requested_at INTEGER NOT NULL,
        text TEXT, from_lang TEXT, done_at INTEGER, PRIMARY KEY(key,id,lang)
      ) WITHOUT ROWID;
      CREATE INDEX rocket_translations_pending ON rocket_translations(requested_at) WHERE done_at IS NULL;
    `);
  },
}, {
  id: 'rocket-013',
  up(db) {
    // Markers that undo something (deletes, like withdrawals, note changes, community state, hide/restore) are never
    // dropped early. Admission is capped instead; "early" marks rows that arrived before the thing they refer to.
    db.exec(`
      ALTER TABLE rocket_tombstones ADD COLUMN early INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX rocket_tombstones_early ON rocket_tombstones(key) WHERE early=1;
      ALTER TABLE rocket_like_retractions ADD COLUMN early INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX rocket_like_retractions_early ON rocket_like_retractions(author) WHERE early=1;
      ALTER TABLE rocket_note_changes ADD COLUMN early INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX rocket_note_changes_early ON rocket_note_changes(key) WHERE early=1;
      ALTER TABLE rocket_community_state ADD COLUMN early INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX rocket_community_state_early ON rocket_community_state(key) WHERE early=1;
      ALTER TABLE rocket_community_moderation ADD COLUMN early INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX rocket_community_moderation_early ON rocket_community_moderation(community) WHERE early=1;
    `);
  },
}, {
  id: 'rocket-014',
  up(db) {
    db.exec(`
      ALTER TABLE rocket_relay_comments ADD COLUMN reply INTEGER NOT NULL DEFAULT 0 CHECK(reply IN (0,1));
      CREATE INDEX rocket_relay_comments_ref ON rocket_relay_comments(relay,id,ts DESC);
      CREATE TABLE rocket_relay_comment_reactions (
        relay TEXT NOT NULL, ts INTEGER NOT NULL, comment TEXT NOT NULL, reactor TEXT NOT NULL,
        emoji INTEGER NOT NULL CHECK(emoji BETWEEN 0 AND 9), at INTEGER NOT NULL, epoch INTEGER NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(relay,ts,comment,reactor,emoji),
        FOREIGN KEY(relay,ts,comment) REFERENCES rocket_relay_comments(relay,ts,id) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE INDEX rocket_relay_comment_reactions_reactor ON rocket_relay_comment_reactions(relay,reactor,comment);
      CREATE TRIGGER rocket_relay_reply_deleted AFTER DELETE ON posts WHEN OLD.t='reply' BEGIN
        DELETE FROM rocket_relay_comments
          WHERE relay=(SELECT id FROM rocket_relays WHERE post_key=OLD.parent_key AND post_id=OLD.parent_id)
            AND ts=OLD.ts AND id=OLD.key || '/' || OLD.id AND reply=1;
      END;
    `);
  },
}];

export function queries(db) {
  const cache = new Map();
  return sql => {
    if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
    return cache.get(sql);
  };
}
