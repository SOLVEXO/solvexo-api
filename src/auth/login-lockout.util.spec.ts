import { assertNotLocked, recordLoginFailure, clearLoginFailures, MAX_LOGIN_FAILURES } from './login-lockout.util';

function fakeModel(doc: any) {
  return {
    findByIdAndUpdate: async (_id: any, u: any) => { doc.failedLoginCount = (doc.failedLoginCount ?? 0) + u.$inc.failedLoginCount; return doc; },
    updateOne: async (_q: any, u: any) => { Object.assign(doc, u.$set); },
  };
}

describe('login lockout', () => {
  it('locks only after the limit and unlocks on success', async () => {
    const doc: any = { _id: '1' };
    for (let i = 0; i < MAX_LOGIN_FAILURES - 1; i++) await recordLoginFailure(fakeModel(doc), doc);
    expect(() => assertNotLocked(doc)).not.toThrow();
    await recordLoginFailure(fakeModel(doc), doc);
    expect(() => assertNotLocked(doc)).toThrow('Too many wrong passwords');
    await clearLoginFailures(fakeModel(doc), doc);
    expect(() => assertNotLocked(doc)).not.toThrow();
  });
  it('ignores an expired lock', () => {
    expect(() => assertNotLocked({ lockedUntil: new Date(Date.now() - 1000) })).not.toThrow();
  });
});
