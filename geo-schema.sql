-- geo-schema.sql — GP-office geofence attendance (ADDITIVE, safe to re-run)
-- New tables + new nullable columns on `attendance`. Nothing existing is dropped or rewritten,
-- so historical attendance rows are untouched (they get attendance_source = 'legacy').
-- Run:  npm run migrate:geo     (or paste into psql)

BEGIN;

-- ══ Administrative hierarchy: State → District → Mandal → Gram Panchayat → Panchayat Office ══
-- `code` = the official LGD (Local Government Directory) code. Codes are unique per level.
CREATE TABLE IF NOT EXISTS states (
    id         SERIAL       PRIMARY KEY,
    code       VARCHAR(20)  NOT NULL UNIQUE,
    name       VARCHAR(100) NOT NULL,
    is_active  BOOLEAN      DEFAULT true,
    created_at TIMESTAMPTZ  DEFAULT NOW(),
    updated_at TIMESTAMPTZ  DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS districts (
    id         SERIAL       PRIMARY KEY,
    state_id   INTEGER      NOT NULL REFERENCES states(id) ON DELETE RESTRICT,
    code       VARCHAR(20)  NOT NULL UNIQUE,
    name       VARCHAR(100) NOT NULL,
    is_active  BOOLEAN      DEFAULT true,
    created_at TIMESTAMPTZ  DEFAULT NOW(),
    updated_at TIMESTAMPTZ  DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mandals (
    id          SERIAL       PRIMARY KEY,
    district_id INTEGER      NOT NULL REFERENCES districts(id) ON DELETE RESTRICT,
    code        VARCHAR(20)  NOT NULL UNIQUE,
    name        VARCHAR(100) NOT NULL,
    is_active   BOOLEAN      DEFAULT true,
    created_at  TIMESTAMPTZ  DEFAULT NOW(),
    updated_at  TIMESTAMPTZ  DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS gram_panchayats (
    id         SERIAL       PRIMARY KEY,
    mandal_id  INTEGER      NOT NULL REFERENCES mandals(id) ON DELETE RESTRICT,
    code       VARCHAR(20)  NOT NULL UNIQUE,
    name       VARCHAR(150) NOT NULL,
    is_active  BOOLEAN      DEFAULT true,
    created_at TIMESTAMPTZ  DEFAULT NOW(),
    updated_at TIMESTAMPTZ  DEFAULT NOW()
);

-- Actual Panchayat Office / GP Bhavan locations. Attendance is only allowed against an office that is
-- active AND coord_status = 'verified'. Missing/unverified coordinates are never silently accepted.
CREATE TABLE IF NOT EXISTS panchayat_offices (
    id                 SERIAL        PRIMARY KEY,
    gram_panchayat_id  INTEGER       NOT NULL REFERENCES gram_panchayats(id) ON DELETE RESTRICT,
    code               VARCHAR(40)   NOT NULL UNIQUE,
    name               VARCHAR(200)  NOT NULL,
    address            TEXT          DEFAULT '',
    latitude           NUMERIC(10,7),
    longitude          NUMERIC(10,7),
    coord_status       VARCHAR(12)   NOT NULL DEFAULT 'unverified' CHECK (coord_status IN ('unverified','verified')),
    coord_source       VARCHAR(200),
    coord_verified_at  TIMESTAMPTZ,
    coord_verified_by  VARCHAR(50)   REFERENCES employees(employee_id) ON DELETE SET NULL,
    geofence_radius_m  INTEGER       NOT NULL DEFAULT 500 CHECK (geofence_radius_m BETWEEN 10 AND 5000),
    is_active          BOOLEAN       DEFAULT true,
    created_by         VARCHAR(50)   REFERENCES employees(employee_id) ON DELETE SET NULL,
    updated_by         VARCHAR(50)   REFERENCES employees(employee_id) ON DELETE SET NULL,
    created_at         TIMESTAMPTZ   DEFAULT NOW(),
    updated_at         TIMESTAMPTZ   DEFAULT NOW(),
    CHECK (latitude  IS NULL OR latitude  BETWEEN -90  AND 90),
    CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180),
    CHECK ((latitude IS NULL) = (longitude IS NULL)),
    CHECK (coord_status <> 'verified' OR (latitude IS NOT NULL AND longitude IS NOT NULL))
);

-- Every change to coordinates / radius / verification / active flag (audit trail).
CREATE TABLE IF NOT EXISTS panchayat_office_history (
    id          SERIAL       PRIMARY KEY,
    office_id   INTEGER      NOT NULL REFERENCES panchayat_offices(id) ON DELETE CASCADE,
    changed_by  VARCHAR(50)  REFERENCES employees(employee_id) ON DELETE SET NULL,
    change_type VARCHAR(30)  NOT NULL,           -- created | coordinates | radius | verification | active | import
    old_value   JSONB,
    new_value   JSONB,
    created_at  TIMESTAMPTZ  DEFAULT NOW()
);

-- Where each imported master came from, and when (source + last verification date).
CREATE TABLE IF NOT EXISTS location_import_log (
    id            SERIAL       PRIMARY KEY,
    kind          VARCHAR(20)  NOT NULL CHECK (kind IN ('hierarchy','offices')),
    file_name     VARCHAR(255),
    source        VARCHAR(255),
    source_date   DATE,
    imported_by   VARCHAR(50)  REFERENCES employees(employee_id) ON DELETE SET NULL,
    total_rows    INTEGER      DEFAULT 0,
    created_rows  INTEGER      DEFAULT 0,
    updated_rows  INTEGER      DEFAULT 0,
    rejected_rows INTEGER      DEFAULT 0,
    errors        JSONB        DEFAULT '[]'::jsonb,
    created_at    TIMESTAMPTZ  DEFAULT NOW()
);

-- ══ One row per geofenced attendance attempt (successful OR rejected). The id is the single-use,
-- short-lived verification token that ties location + face + submit into ONE transaction. ══
CREATE TABLE IF NOT EXISTS attendance_attempts (
    id                 VARCHAR(40)  PRIMARY KEY,
    employee_id        VARCHAR(50)  NOT NULL REFERENCES employees(employee_id) ON DELETE CASCADE,
    office_id          INTEGER      REFERENCES panchayat_offices(id) ON DELETE SET NULL,
    state              VARCHAR(20)  NOT NULL
                         CHECK (state IN ('location_rejected','location_verified','face_rejected','face_verified','submitted','expired')),
    reject_reason      VARCHAR(60),
    emp_lat            NUMERIC(10,7),
    emp_lng            NUMERIC(10,7),
    accuracy_m         INTEGER,
    gps_captured_at    TIMESTAMPTZ,
    office_lat         NUMERIC(10,7),
    office_lng         NUMERIC(10,7),
    distance_m         NUMERIC(9,1),
    radius_m           INTEGER,
    liveness_challenge VARCHAR(20),
    liveness_passed    BOOLEAN,
    face_score         NUMERIC(5,2),
    face_tries         INTEGER      NOT NULL DEFAULT 0,
    device_info        JSONB,
    risk_flags         JSONB        NOT NULL DEFAULT '[]'::jsonb,
    expires_at         TIMESTAMPTZ  NOT NULL,
    attendance_id      INTEGER,
    created_at         TIMESTAMPTZ  DEFAULT NOW(),
    updated_at         TIMESTAMPTZ  DEFAULT NOW()
);

-- ══ attendance: new nullable columns only (existing rows keep working; district stays the EMPLOYEE's
-- assigned district — the actual attendance location is stored separately in loc_* / office_*). ══
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS attendance_source   VARCHAR(12) DEFAULT 'legacy';
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS office_id           INTEGER REFERENCES panchayat_offices(id) ON DELETE SET NULL;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS office_name         VARCHAR(200);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS loc_state           VARCHAR(100);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS loc_district        VARCHAR(100);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS loc_mandal          VARCHAR(100);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS loc_gram_panchayat  VARCHAR(150);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS office_lat          NUMERIC(10,7);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS office_lng          NUMERIC(10,7);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS distance_m          NUMERIC(9,1);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS radius_m            INTEGER;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS location_verified   BOOLEAN;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS liveness_passed     BOOLEAN;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS verification_id     VARCHAR(40);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS device_info         JSONB;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS risk_flags          JSONB;
CREATE UNIQUE INDEX IF NOT EXISTS idx_att_verification ON attendance(verification_id) WHERE verification_id IS NOT NULL;

-- ══ Face samples: extra templates per employee (beard / haircut / glasses / lighting). The primary template stays in
-- face_descriptors (unchanged); at verification the server compares against the BEST match across primary + samples. ══
CREATE TABLE IF NOT EXISTS face_samples (
    id          SERIAL       PRIMARY KEY,
    employee_id VARCHAR(50)  NOT NULL REFERENCES employees(employee_id) ON DELETE CASCADE,
    descriptor  JSONB        NOT NULL,
    label       VARCHAR(60),
    created_by  VARCHAR(50)  REFERENCES employees(employee_id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ  DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_face_samples_emp ON face_samples(employee_id);

-- ══ Liveness could not be confirmed but the FACE matched: allowed only as a separately-identified, justified exception
-- for supervisor review (never silently treated as a normal verified attendance). ══
ALTER TABLE attendance_attempts ADD COLUMN IF NOT EXISTS liveness_failures         INTEGER NOT NULL DEFAULT 0;
ALTER TABLE attendance_attempts ADD COLUMN IF NOT EXISTS liveness_exception_reason VARCHAR(300);
ALTER TABLE attendance          ADD COLUMN IF NOT EXISTS liveness_exception_reason VARCHAR(300);

-- ══ Indexes ══
CREATE INDEX IF NOT EXISTS idx_districts_state   ON districts(state_id);
CREATE INDEX IF NOT EXISTS idx_mandals_district  ON mandals(district_id);
CREATE INDEX IF NOT EXISTS idx_gp_mandal         ON gram_panchayats(mandal_id);
CREATE INDEX IF NOT EXISTS idx_office_gp         ON panchayat_offices(gram_panchayat_id);
CREATE INDEX IF NOT EXISTS idx_office_eligible   ON panchayat_offices(latitude, longitude) WHERE is_active AND coord_status = 'verified';
CREATE INDEX IF NOT EXISTS idx_office_hist       ON panchayat_office_history(office_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_attempt_emp       ON attendance_attempts(employee_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_attempt_state     ON attendance_attempts(state, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_att_office        ON attendance(office_id) WHERE office_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_att_source        ON attendance(attendance_source);

-- ══ Permissions for the new "locations" module (admin manages, hr can view). Same matrix the
-- Roles & Permissions screen edits. ══
INSERT INTO role_permissions (role, module, can_view, can_create, can_edit, can_delete, can_approve, can_reject, can_export) VALUES
    ('admin',    'locations', true,  true,  true,  true,  false, false, true),
    ('hr',       'locations', true,  false, false, false, false, false, true),
    ('manager',  'locations', false, false, false, false, false, false, false),
    ('employee', 'locations', false, false, false, false, false, false, false)
ON CONFLICT (role, module) DO NOTHING;

COMMIT;
