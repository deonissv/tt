import { subject } from '@casl/ability';
import type { Game, Room } from '@prisma/client';
import { permissions } from '../../prisma/permissions';
import { authMockAdmin } from '../../test/authMock';
import { PermissionsService } from '../permissions.service';
import type { UserWithPermissions } from './casl-ability.factory';
import { CaslAbilityFactory } from './casl-ability.factory';
import { PrismaService } from '../prisma/prisma.service';

const permissionsServiceMock = new PermissionsService(new PrismaService());

const userFactory = (roleId: number): UserWithPermissions => {
  return {
    ...authMockAdmin,
    Role: {
      Permissions: permissions.filter(p => p.roleId === roleId),
    },
  };
};

describe('CaslAbilityFactory', () => {
  const admin = userFactory(1);
  const user = userFactory(2);
  const guest = userFactory(3);

  describe('createForRequestUser', () => {
    it('loads the request user permissions and builds the ability from them', async () => {
      const permissionsService = new PermissionsService(new PrismaService());
      const getUserWithPermissions = vi.spyOn(permissionsService, 'getUserWithPermissions').mockResolvedValue(guest);
      const factory = new CaslAbilityFactory(permissionsService);

      const ability = await factory.createForRequestUser(guest);

      expect(getUserWithPermissions).toHaveBeenCalledWith(guest);
      expect(ability.can('read', 'Game')).toBe(true);
      expect(ability.can('manage', 'Game')).toBe(false);
    });
  });

  const abilityFor = (requestUser: UserWithPermissions) =>
    new CaslAbilityFactory(permissionsServiceMock).createForUser(requestUser);

  const gameBy = (authorId: number) =>
    subject('Game', {
      gameId: 1,
      code: 'code',
      name: 'name',
      description: 'description',
      bannerUrl: 'bannerUrl',
      authorId,
      createdAt: new Date(),
      deletedAt: new Date(),
    } satisfies Game);

  const roomBy = (authorId: number) =>
    subject('Room', {
      roomId: 1,
      code: 'code',
      authorId,
      savingDelay: 1,
      stateTickDelay: 1,
      type: 1,
    } satisfies Room);

  describe.each(['Game', 'User', 'Room'] as const)('%s resource', resource => {
    it('should let an admin manage, a user create and read, and a guest read', () => {
      expect(abilityFor(admin).can('manage', resource)).toBe(true);
      expect(abilityFor(user).can('create', resource)).toBe(true);
      expect(abilityFor(user).can('read', resource)).toBe(true);
      expect(abilityFor(guest).can('read', resource)).toBe(true);
    });
  });

  it.each(['update', 'delete'] as const)('should let a user %s only their own Game', action => {
    expect(abilityFor(user).can(action, gameBy(user.userId))).toBe(true);
    expect(abilityFor(user).can(action, gameBy(user.userId + 1))).toBe(false);
  });

  it.each(['update', 'delete'] as const)('should let a user %s themselves', action => {
    expect(abilityFor(user).can(action, subject('User', { ...user }))).toBe(true);
  });

  it('should let a user delete only their own Room', () => {
    expect(abilityFor(user).can('delete', roomBy(user.userId))).toBe(true);
    expect(abilityFor(user).can('delete', roomBy(user.userId + 1))).toBe(false);
  });
});
