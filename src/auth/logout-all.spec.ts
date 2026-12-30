import { AuthService } from './auth.service';

describe('log out of all devices', () => {
  const make = () => {
    const model = () => ({ updateOne: jest.fn().mockResolvedValue({}) });
    const repos = { sellerModel: model(), staffMemberModel: model(), userModel: model() };
    const redis = { del: jest.fn() };
    const svc = new AuthService({ repositories: repos } as any, {} as any, redis as any, {} as any, {} as any);
    const revoke = jest.spyOn(svc, 'revokeFamiliesForUser').mockResolvedValue(undefined);
    return { svc, repos, redis, revoke };
  };

  it.each([['seller', 'sellerModel'], ['staff', 'staffMemberModel'], ['user', 'userModel']] as const)('%s: ends every session of that account only', async (role, name) => {
    const { svc, repos, redis, revoke } = make();
    await svc.logoutAll({ userId: 'u1', role }, 'tok');
    expect(repos[name].updateOne).toHaveBeenCalledWith({ _id: 'u1' }, { $inc: { tokenVersion: 1 } });
    expect(revoke).toHaveBeenCalledWith('u1', 'logout_all');
    expect(redis.del).toHaveBeenCalledWith('tok');
  });

  it('refuses a view-as session and other roles', async () => {
    const { svc, repos } = make();
    await expect(svc.logoutAll({ userId: 'u1', role: 'staff', viewAs: 'admin1' })).rejects.toThrow();
    await expect(svc.logoutAll({ userId: 'u1', role: 'admin' })).rejects.toThrow();
    expect(repos.staffMemberModel.updateOne).not.toHaveBeenCalled();
  });
});
