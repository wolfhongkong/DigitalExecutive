import { COMPANY_FIELDS, INTERVIEW_QUESTION_LIMIT, interviewCompany } from '../lib/company-profile.js';

export function companyRoutes(app) {
  const { store, companyWiki } = app;
  return [
    { method: 'GET', path: '/api/company', access: 'admin', handler: () => ({ ...store.companyProfile(), fields: COMPANY_FIELDS,
      interview: { enabled: app.aiReady(), questionLimit: INTERVIEW_QUESTION_LIMIT }, wiki: companyWiki.status() }) },
    ...['PATCH', 'DELETE'].map(method => ({ method, path: '/api/company', access: 'admin', handler({ input }) {
      const before = store.companyProfile().profile.website;
      const saved = store.saveCompanyProfile(input.profileId, method === 'PATCH' ? input.profile : {});
      const wikiError = app.syncCompanyWiki(before, saved.profile.website);
      return { ...saved, wiki: { ...companyWiki.status(), ...(wikiError ? { state: 'error', message: wikiError } : {}) } };
    } })),
    { method: 'GET', path: '/api/company/wiki', access: 'admin', handler: () => ({ status: companyWiki.status(), ...companyWiki.files() }) },
    { method: 'POST', path: '/api/company/wiki', access: 'admin',
      handler: ({ input }) => companyWiki.start({ website: store.companyProfile().profile.website, reset: input.reset === true }) },
    { method: 'POST', path: '/api/company/interview', access: 'admin', handler({ input }) {
      store.requireProfile(input.profileId);
      return interviewCompany({ messages: input.messages, draftNow: input.draftNow === true,
        current: store.companyProfile().profile, ...app.ai });
    } },
  ];
}
