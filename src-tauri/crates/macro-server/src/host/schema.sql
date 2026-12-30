CREATE TABLE host_machine (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    machine_id TEXT NOT NULL CHECK (length(machine_id) = 36),
    public_key TEXT NOT NULL,
    guest_authorization TEXT NOT NULL DEFAULT 'absent'
        CHECK (guest_authorization IN ('absent', 'active', 'withdrawn'))
);
CREATE TABLE host_spaces (
    space_id TEXT PRIMARY KEY NOT NULL
        CHECK (length(space_id) = 26 AND space_id NOT GLOB '*[^a-z2-7]*'),
    kind TEXT NOT NULL CHECK (kind IN ('owner', 'guest')),
    state TEXT NOT NULL DEFAULT 'provisioning' CHECK (state IN
        ('provisioning', 'associating', 'active', 'suspended', 'retiring', 'retired', 'purged')),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    uid INTEGER NOT NULL UNIQUE CHECK (uid > 0),
    relay_origin TEXT,
    account_id TEXT,
    instance_id TEXT,
    created_at_ms INTEGER NOT NULL,
    purge_after_ms INTEGER,
    CHECK ((relay_origin IS NULL) = (account_id IS NULL)),
    CHECK (instance_id IS NULL OR account_id IS NOT NULL OR state = 'purged'),
    CHECK (kind = 'owner' OR account_id IS NOT NULL OR state = 'purged'),
    CHECK (state NOT IN ('active', 'suspended') OR instance_id IS NOT NULL),
    CHECK (state <> 'retired' OR purge_after_ms IS NOT NULL)
);
CREATE UNIQUE INDEX host_one_owner ON host_spaces(kind)
    WHERE kind = 'owner' AND state NOT IN ('retired', 'purged');
CREATE UNIQUE INDEX host_one_space_per_account ON host_spaces(relay_origin, account_id)
    WHERE state NOT IN ('retired', 'purged');
CREATE UNIQUE INDEX host_one_space_per_instance ON host_spaces(relay_origin, instance_id)
    WHERE instance_id IS NOT NULL;
CREATE TRIGGER host_space_identity BEFORE UPDATE ON host_spaces
WHEN NEW.space_id <> OLD.space_id OR NEW.kind <> OLD.kind OR NEW.uid <> OLD.uid
  OR (OLD.account_id IS NOT NULL AND NEW.state <> 'purged' AND
      (NEW.account_id IS NOT OLD.account_id OR NEW.relay_origin IS NOT OLD.relay_origin))
BEGIN SELECT RAISE(ABORT, 'immutable_space_identity'); END;
CREATE TRIGGER host_space_transition BEFORE UPDATE OF state ON host_spaces
WHEN NEW.state <> OLD.state AND (OLD.state || '>' || NEW.state) NOT IN (
    'provisioning>associating', 'provisioning>retiring',
    'associating>active', 'associating>retiring',
    'active>suspended', 'active>retiring',
    'suspended>active', 'suspended>retiring',
    'retiring>retired', 'retired>purged')
BEGIN SELECT RAISE(ABORT, 'invalid_space_transition'); END;
CREATE TRIGGER host_space_initial BEFORE INSERT ON host_spaces
WHEN NEW.state <> 'provisioning'
BEGIN SELECT RAISE(ABORT, 'invalid_space_transition'); END;
CREATE TRIGGER host_space_retained BEFORE DELETE ON host_spaces
BEGIN SELECT RAISE(ABORT, 'retained_space_identity'); END;
CREATE TABLE host_invitations (
    invitation_id TEXT PRIMARY KEY NOT NULL,
    relay_origin TEXT NOT NULL,
    account_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'cancelled')),
    expires_at_ms INTEGER NOT NULL,
    space_id TEXT UNIQUE REFERENCES host_spaces(space_id),
    CHECK ((state = 'accepted') = (space_id IS NOT NULL))
);
CREATE TRIGGER host_invitation_final BEFORE UPDATE ON host_invitations
WHEN OLD.state <> 'pending'
BEGIN SELECT RAISE(ABORT, 'invitation_already_resolved'); END;
