import { model } from 'mongoose';
import { NotificationPreferenceSchema } from './schemas/notification-preference.schema';

describe('NotificationPreference role', () => {
  const Pref = model('NotificationPreferenceRoleSpec', NotificationPreferenceSchema);

  it('accepts a store staff member, so their Settings page loads', () => {
    expect(new Pref({ userId: 'u1', role: 'staff', storeId: 's1' }).validateSync()).toBeUndefined();
  });

  it('still refuses a role that does not exist', () => {
    expect(new Pref({ userId: 'u1', role: 'ghost' }).validateSync()?.errors.role).toBeDefined();
  });
});
