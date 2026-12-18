import { NotFoundException } from '@nestjs/common';
import { MerchantController } from './merchant.controller';
import { UserRole } from '../common/enums/user-role.enum';
import { MerchantStatus } from '../common/enums/merchant-status.enum';

describe('MerchantController.findAll', () => {
  it('returns the six-digit ID alongside the UUID for approval rows', async () => {
    const merchantId = 'c1e1b23d-b028-4263-a455-3c84ca9e6c4e';
    const findAll = jest.fn().mockResolvedValue({
      data: [
        {
          id: merchantId,
          merchant_user_id: 100001,
          status: MerchantStatus.PENDING,
        },
        {
          id: 'merchant-without-a-hub',
          merchant_user_id: 100002,
          status: MerchantStatus.PENDING,
        },
      ],
      hubNames: new Map([[merchantId, 'Dhanmondi Hub']]),
      total: 2,
      page: 1,
      limit: 10,
    });
    const controller = new MerchantController({ findAll } as any, {} as any);

    const result = await controller.findAll(
      MerchantStatus.PENDING,
      undefined,
      undefined,
      '1',
      '10',
    );

    expect(result.merchants).toEqual([
      expect.objectContaining({
        id: merchantId,
        merchant_user_id: 100001,
        status: MerchantStatus.PENDING,
        hub_name: 'Dhanmondi Hub',
      }),
      expect.objectContaining({
        id: 'merchant-without-a-hub',
        hub_name: null,
      }),
    ]);
    expect(result.pagination).toEqual({ total: 2, page: 1, limit: 10 });
  });
});

describe('MerchantController.update ownership', () => {
  const merchantService = {
    update: jest.fn(),
  };
  let controller: MerchantController;

  beforeEach(() => {
    jest.clearAllMocks();
    controller = new MerchantController(merchantService as any, {} as any);
  });

  it('does not allow a merchant to update another merchant', async () => {
    await expect(
      controller.update(
        'merchant-b',
        {} as any,
        { user: { role: UserRole.MERCHANT, merchantId: 'merchant-a' } } as any,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(merchantService.update).not.toHaveBeenCalled();
  });

  it('allows a merchant to update their own record', async () => {
    merchantService.update.mockResolvedValue({ id: 'merchant-a' });

    await expect(
      controller.update(
        'merchant-a',
        {} as any,
        { user: { role: UserRole.MERCHANT, merchantId: 'merchant-a' } } as any,
      ),
    ).resolves.toEqual({
      id: 'merchant-a',
      message: 'Merchant updated successfully',
    });

    expect(merchantService.update).toHaveBeenCalledTimes(1);
  });

  it('allows an admin to update a merchant record', async () => {
    merchantService.update.mockResolvedValue({ id: 'merchant-b' });

    await controller.update(
      'merchant-b',
      {} as any,
      { user: { role: UserRole.ADMIN, merchantId: null } } as any,
    );

    expect(merchantService.update).toHaveBeenCalledWith('merchant-b', {});
  });
});
