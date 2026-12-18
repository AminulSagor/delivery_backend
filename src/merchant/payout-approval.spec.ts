import { ConflictException } from '@nestjs/common';
import { PayoutMethodStatus } from '../common/enums/payout-method-status.enum';
import { PayoutMethodType } from '../common/enums/payout-method-type.enum';
import { UserRole } from '../common/enums/user-role.enum';
import { Merchant } from './entities/merchant.entity';
import { MerchantController } from './merchant.controller';
import { MerchantService } from './merchant.service';

function setup() {
  const date = new Date('2026-12-14T00:00:00Z');
  const method = {
    id: 'payout-1',
    merchant_id: 'merchant-1',
    merchant: {
      user: {
        full_name: 'Fixture Merchant',
        phone: '01700000000',
        password_hash: 'fixture',
      },
    },
    status: PayoutMethodStatus.PENDING,
    method_type: PayoutMethodType.BKASH,
    bkash_number: '01700000001',
    bkash_account_holder_name: 'Fixture account holder',
    account_number: 'wrong-method-type',
    updated_at: date,
    created_at: date,
    is_default: false,
  };
  const otherMethod = {
    ...method,
    id: 'payout-2',
    merchant_id: 'merchant-2',
    status: PayoutMethodStatus.VERIFIED,
  };
  const merchants = { findOne: jest.fn(async () => ({ id: 'merchant-1' })) };
  const repository = {
    findAndCount: jest.fn(async ({ where, skip, take }) => {
      const rows = [method, otherMethod].filter(
        (row) => row.status === where.status,
      );
      return [rows.slice(skip, skip + take), rows.length];
    }),
    find: jest.fn(async ({ where }) =>
      [method, otherMethod].filter(
        (row) => row.merchant_id === where.merchant_id,
      ),
    ),
    findOneBy: jest.fn(async () => method),
    findOne: jest.fn(async ({ where }) =>
      'is_default' in where ? null : method,
    ),
    update: jest.fn(async () => ({ affected: 0 })),
    save: jest.fn(async (row) => row),
    manager: {
      transaction: async (work) =>
        work({
          getRepository: (entity) =>
            entity === Merchant ? merchants : repository,
        }),
    },
  };
  const service = Object.create(MerchantService.prototype) as MerchantService;
  Object.assign(service, { payoutMethodRepository: repository });
  const controller = new MerchantController(service, {} as never);
  return { controller, repository, method, otherMethod, date };
}

describe('Merchant payout approval', () => {
  it('restricts the queue and verification routes to Admin', () => {
    for (const handler of [
      MerchantController.prototype.getPendingPayoutMethods,
      MerchantController.prototype.verifyPayoutMethod,
    ]) {
      expect(Reflect.getMetadata('roles', handler)).toEqual([UserRole.ADMIN]);
    }
  });

  it('lists pending methods and reflects verification in the Merchant response', async () => {
    const { controller, method, otherMethod, date, repository } = setup();
    const merchant = { merchantId: method.merchant_id };
    const queue = await controller.getPendingPayoutMethods({
      page: 1,
      limit: 10,
    });
    expect(queue.data.items).toEqual([
      expect.objectContaining({
        id: method.id,
        account_number: method.bkash_number,
      }),
    ]);
    expect(queue.data.items[0]).not.toHaveProperty('merchant.user');
    expect(queue.data.pagination).toEqual({
      page: 1,
      limit: 10,
      total: 1,
      totalPages: 1,
    });
    expect(repository.findAndCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: PayoutMethodStatus.PENDING },
        skip: 0,
        take: 10,
      }),
    );
    expect(
      (await controller.getMyPayoutMethods(merchant)).data.current_methods[0]
        .status,
    ).toBe(PayoutMethodStatus.PENDING);

    await controller.verifyPayoutMethod(
      method.id,
      { userId: 'admin-1' },
      { expected_updated_at: date.toISOString() },
    );

    const after = await controller.getMyPayoutMethods(merchant);
    expect(after.data.current_methods).toEqual([
      expect.objectContaining({
        id: method.id,
        status: PayoutMethodStatus.VERIFIED,
        verified_by: 'admin-1',
      }),
    ]);
    expect(after.data.current_methods).not.toContain(otherMethod);
    expect((await controller.getPendingPayoutMethods({})).data.items).toEqual(
      [],
    );
  });

  it('rejects a stale review and prevents a merchant edit after approval', async () => {
    const { controller, method, repository, date } = setup();
    const admin = { userId: 'admin-1' };
    const merchant = { merchantId: method.merchant_id };
    await expect(
      controller.verifyPayoutMethod(method.id, admin, {
        expected_updated_at: new Date(0).toISOString(),
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(repository.save).not.toHaveBeenCalled();

    await controller.verifyPayoutMethod(method.id, admin, {
      expected_updated_at: date.toISOString(),
    });
    await expect(
      controller.updatePayoutMethod(merchant, method.id, {
        bkash_number: '01700000002',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(repository.update).not.toHaveBeenCalled();
  });
});
