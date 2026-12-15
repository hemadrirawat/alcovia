/** The "needs attention" list. One row per problem; a repeat reopens the row instead of adding another. */
export function openIssue({ db, clock }, { key, studentId = null, severity = 'warning', kind, title, detail = '' }) {
  db.run(`INSERT INTO issues (key, student_id, severity, kind, title, detail, created_at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET severity = excluded.severity, title = excluded.title, detail = excluded.detail,
      created_at = CASE WHEN resolved_at IS NULL THEN created_at ELSE excluded.created_at END,
      resolved_at = NULL, resolution = NULL`,
  key, studentId, severity, kind, title, detail, clock.now());
}

export function resolveIssues({ db, clock }, studentId, kinds, resolution) {
  for (const kind of kinds) {
    db.run('UPDATE issues SET resolved_at = ?, resolution = ? WHERE student_id = ? AND kind = ? AND resolved_at IS NULL',
      clock.now(), resolution, studentId, kind);
  }
}
