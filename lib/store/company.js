import { normalizeCompanyProfile } from '../company-profile.js';

export function createCompanyStore(ctx) {
  const { db, store, profile } = ctx;
  return {
    // One profile shared by every executive; visible to everyone using the sandbox.
    companyProfile() {
      const row = db.prepare(`SELECT data, updated_at AS updatedAt, profiles.name AS updatedByName, updated_by AS updatedBy
        FROM company_profile LEFT JOIN profiles ON profiles.id = updated_by WHERE company_profile.id = 1`).get();
      return row ? { profile: JSON.parse(row.data), updatedAt: row.updatedAt, updatedBy: row.updatedBy, updatedByName: row.updatedByName }
        : { profile: {}, updatedAt: null, updatedBy: null, updatedByName: null };
    },
    saveCompanyProfile(profileId, input) {
      profile(profileId);
      const data = normalizeCompanyProfile(input);
      if (!Object.keys(data).length) {
        db.prepare('DELETE FROM company_profile WHERE id = 1').run();
      } else {
        db.prepare(`INSERT INTO company_profile VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
          data = excluded.data, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
          .run(JSON.stringify(data), new Date().toISOString(), profileId);
      }
      return store.companyProfile();
    },
  };
}
