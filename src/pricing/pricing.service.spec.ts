import { NotFoundException } from '@nestjs/common';
import { PricingService } from './pricing.service';

describe('PricingService.assertMerchantOwnsStore', () => {
  const storeRepository = {
    findOne: jest.fn(),
  };
  let service: PricingService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new PricingService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      storeRepository as any,
    );
  });

  it('allows access when the store belongs to the merchant', async () => {
    storeRepository.findOne.mockResolvedValue({ id: 'store-a' });

    await expect(
      service.assertMerchantOwnsStore('merchant-a', 'store-a'),
    ).resolves.toBeUndefined();
    expect(storeRepository.findOne).toHaveBeenCalledWith({
      where: { id: 'store-a', merchant_id: 'merchant-a' },
      select: { id: true },
    });
  });

  it('hides missing and foreign stores behind the same not-found result', async () => {
    storeRepository.findOne.mockResolvedValue(null);

    await expect(
      service.assertMerchantOwnsStore('merchant-a', 'store-b'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects a merchant token without a merchant identity', async () => {
    await expect(
      service.assertMerchantOwnsStore(null, 'store-a'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(storeRepository.findOne).not.toHaveBeenCalled();
  });
});
