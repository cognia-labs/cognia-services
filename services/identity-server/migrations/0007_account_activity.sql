-- Login history is private to this user. Never copy token, address or agent fields.
CREATE TABLE account_activity (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  occurred INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX account_activity_user ON account_activity(user_id, id);
CREATE INDEX account_activity_time ON account_activity(occurred);

CREATE TRIGGER account_signed_in AFTER INSERT ON session BEGIN
  INSERT INTO account_activity(user_id, kind) VALUES (NEW.userId, 'signedIn');
END;
CREATE TRIGGER recovery_enrolled AFTER INSERT ON passkey BEGIN
  INSERT INTO account_activity(user_id, kind) VALUES (NEW.userId, 'passkeyAdded');
END;
CREATE TRIGGER recovery_used AFTER UPDATE OF counter ON passkey BEGIN
  INSERT INTO account_activity(user_id, kind) VALUES (NEW.userId, 'passkeyUsed');
END;
CREATE TRIGGER recovery_removed AFTER DELETE ON passkey
WHEN EXISTS (SELECT 1 FROM user WHERE id = OLD.userId) BEGIN
  INSERT INTO account_activity(user_id, kind) VALUES (OLD.userId, 'passkeyRemoved');
END;
