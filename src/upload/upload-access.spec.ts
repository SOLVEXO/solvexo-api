import { assertMayUploadFile, assertMayUploadFromUrl, BUYER_UPLOAD_MAX_BYTES } from './upload-access';

const photo = { mimetype: 'image/png', size: 100 };

describe('upload access', () => {
  it('lets the store team upload any allowed file', () => {
    for (const role of ['seller', 'staff', 'admin']) expect(() => assertMayUploadFile({ role }, { mimetype: 'application/zip', size: 1 })).not.toThrow();
  });
  it('refuses guests and unknown callers', () => {
    expect(() => assertMayUploadFile({ role: 'user', isGuest: true }, photo)).toThrow('Sign in');
    expect(() => assertMayUploadFile(undefined, photo)).toThrow('Sign in');
  });
  it('limits a buyer to small photos and videos', () => {
    expect(() => assertMayUploadFile({ role: 'user' }, photo)).not.toThrow();
    expect(() => assertMayUploadFile({ role: 'user' }, { mimetype: 'application/pdf', size: 1 })).toThrow('photos and videos');
    expect(() => assertMayUploadFile({ role: 'user' }, { mimetype: 'video/mp4', size: BUYER_UPLOAD_MAX_BYTES + 1 })).toThrow('too large');
  });
  it('keeps upload-from-address for the store team', () => {
    expect(() => assertMayUploadFromUrl({ role: 'user' })).toThrow();
    expect(() => assertMayUploadFromUrl({ role: 'seller' })).not.toThrow();
  });
});
