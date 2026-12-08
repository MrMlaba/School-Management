// assignment_files holds the worksheets/instructions a teacher attaches to an
// assignment. It was only ever created lazily, by ensureSupportTables() in
// routes/teacherRoutes.js, the first time a teacher attached a file. GET
// /api/documents/:filename now looks filenames up in it (so students and staff
// can open those worksheets), which means it has to exist from the start — on
// a fresh database, before any teacher has uploaded anything. Same definition
// as ensureSupportTables (which stays, as a harmless no-op), plus an index for
// that filename lookup.

/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = async (pgm) => {
  await pgm.db.query(`
    CREATE TABLE IF NOT EXISTS assignment_files (
      id            SERIAL PRIMARY KEY,
      assignment_id INTEGER REFERENCES assignments(id) ON DELETE CASCADE,
      filename      TEXT,
      originalname  TEXT,
      mimetype      TEXT,
      uploaded_at   TIMESTAMP DEFAULT NOW(),
      uploader_id   INTEGER
    )
  `);
  await pgm.db.query(`CREATE INDEX IF NOT EXISTS assignment_files_filename_idx ON assignment_files (filename)`);
};

/**
 * Only the index is removed: dropping the table would delete teachers'
 * attached worksheets.
 */
export const down = async (pgm) => {
  await pgm.db.query(`DROP INDEX IF EXISTS assignment_files_filename_idx`);
};
