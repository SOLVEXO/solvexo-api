import { alertNewSignIn, deviceKey } from './login-device.util';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64) Chrome/141.0.1 Safari/537.36';
const account = { _id: 'a1', email: 'a@b.c', name: 'Ali <x>' };
const modelReturning = (before: any) => ({ findOneAndUpdate: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve(before) }) })) });

describe('new sign-in alert', () => {
  it('a browser update is the same device, another browser is not', () => {
    expect(deviceKey(UA)).toBe(deviceKey(UA.replace('141.0.1', '142.3.0')));
    expect(deviceKey(UA)).not.toBe(deviceKey(UA.replace('Chrome', 'Firefox')));
  });
  it('mails for a new device, with the name escaped', async () => {
    const send = jest.fn().mockResolvedValue(true);
    await alertNewSignIn(modelReturning({ knownDevices: ['old'] }), account, send, UA, '1.2.3.4');
    expect(send).toHaveBeenCalledWith('a@b.c', 'New sign-in to your account', expect.stringContaining('Ali &lt;x&gt;'));
  });
  it('stays quiet for a known device and for the very first one', async () => {
    const send = jest.fn();
    await alertNewSignIn(modelReturning(null), account, send, UA);
    await alertNewSignIn(modelReturning({ knownDevices: [] }), account, send, UA);
    expect(send).not.toHaveBeenCalled();
  });
  it('a failing database never fails the sign-in', async () => {
    const model = { findOneAndUpdate: () => { throw new Error('down'); } };
    await expect(alertNewSignIn(model, account, jest.fn(), UA)).resolves.toBeUndefined();
  });
});
