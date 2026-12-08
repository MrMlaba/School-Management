// Applications used to be linked to their school by NAME (applications.school
// = schools.name). That broke two ways, both found in end-to-end testing:
//   1. Renaming a school (even fixing a typo) hid all of its applications from
//      its own admin, along with its pending enrolments.
//   2. School names weren't unique, so a second school created with the same
//      name — or given an old name after a rename — saw the first school's
//      applicants, could open their ID documents and change their status.
//
// From now on applications.school_id is the link. applications.school stays as
// a display copy of the name, kept in step on rename (systemRoutes.js PATCH).
//
// Backfill: each existing application is linked to the school whose name it
// carries exactly — the same match the old code used, so every school admin
// keeps seeing exactly the applications they saw before. Applications whose
// name matches no school (e.g. hidden by an earlier rename) or more than one
// school (ambiguous) are left unlinked and listed in the deploy log, to be
// linked by hand:  UPDATE applications SET school_id = <id> WHERE school = '<name>';
//
// Unique names: enforced with a case-insensitive unique index — unless the
// data already contains duplicates, in which case the index is skipped (and
// the duplicates logged) rather than failing the deploy. The API refuses new
// duplicates either way (schoolNameTaken in systemRoutes.js).

/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = async (pgm) => {
  // SET NULL rather than CASCADE: deleting a school shouldn't silently delete
  // applicants' records (they can still look up their application).
  await pgm.db.query(`
    ALTER TABLE applications
      ADD COLUMN IF NOT EXISTS school_id INTEGER REFERENCES schools(id) ON DELETE SET NULL
  `);

  const { rowCount: linked } = await pgm.db.query(`
    UPDATE applications a SET school_id = s.id
    FROM schools s
    WHERE a.school_id IS NULL
      AND s.name = a.school
      AND (SELECT COUNT(*) FROM schools s2 WHERE s2.name = a.school) = 1
  `);
  console.log(`Migration note: linked ${linked} application(s) to their school by id.`);

  const { rows: unlinked } = await pgm.db.query(`
    SELECT school AS name, COUNT(*)::int AS applications,
           (SELECT COUNT(*)::int FROM schools s WHERE s.name = a.school) AS schools_with_this_name
    FROM applications a
    WHERE school_id IS NULL
    GROUP BY school
    ORDER BY school
  `);
  if (unlinked.length) {
    console.warn('Migration note: applications NOT linked to a school (0 = no school has this name, 2+ = ambiguous):', JSON.stringify(unlinked));
  }

  await pgm.db.query(`CREATE INDEX IF NOT EXISTS applications_school_id_idx ON applications (school_id)`);

  const { rows: duplicates } = await pgm.db.query(`
    SELECT lower(btrim(name)) AS name, array_agg(id ORDER BY id) AS school_ids
    FROM schools
    GROUP BY lower(btrim(name))
    HAVING COUNT(*) > 1
  `);
  if (duplicates.length) {
    console.warn('Migration note: duplicate school names found, so the unique-name index was NOT created. Rename these, then run: CREATE UNIQUE INDEX schools_name_unique_idx ON schools (lower(btrim(name)));', JSON.stringify(duplicates));
  } else {
    await pgm.db.query(`CREATE UNIQUE INDEX IF NOT EXISTS schools_name_unique_idx ON schools (lower(btrim(name)))`);
  }
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = async (pgm) => {
  await pgm.db.query(`DROP INDEX IF EXISTS schools_name_unique_idx`);
  await pgm.db.query(`DROP INDEX IF EXISTS applications_school_id_idx`);
  await pgm.db.query(`ALTER TABLE applications DROP COLUMN IF EXISTS school_id`);
};
