import { NotFoundException } from '@nestjs/common';
import { PricingZone } from '../common/enums/pricing-zone.enum';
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

describe('PricingService weight charge', () => {
  const { INSIDE_DHAKA, SUB_DHAKA, OUTSIDE_DHAKA } = PricingZone;
  let service: PricingService;

  beforeEach(() => {
    service = new PricingService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    jest.spyOn(service, 'getPricingDefaults').mockResolvedValue({
      delivery_charges: {
        [INSIDE_DHAKA]: { weight_step_kg: 0.5 },
        [SUB_DHAKA]: { weight_step_kg: 1 },
        [OUTSIDE_DHAKA]: { weight_step_kg: 1 },
      },
    } as any);
  });

  it.each([
    [INSIDE_DHAKA, 0.5, 0],
    [INSIDE_DHAKA, 1, 10],
    [INSIDE_DHAKA, 1.1, 20],
    [SUB_DHAKA, 0.5, 0],
    [SUB_DHAKA, 1, 0],
    [SUB_DHAKA, 1.1, 20],
    [SUB_DHAKA, 2, 20],
    [SUB_DHAKA, 2.1, 40],
    [OUTSIDE_DHAKA, 1, 0],
    [OUTSIDE_DHAKA, 2, 20],
    [OUTSIDE_DHAKA, 3, 40],
  ])('%s: %s kg costs %s BDT', async (zone, weight, expected) => {
    const result = await service.calculateWeightCharge(null, zone, weight);
    expect(result.weight_charge).toBe(expected);
  });

  it.each([
    [INSIDE_DHAKA, 0.5],
    [SUB_DHAKA, 1],
    [OUTSIDE_DHAKA, 1],
  ])('%s default free weight is %s kg', (zone, expected) => {
    expect(service.getDefaultPricingValues(zone).free_weight_kg).toBe(expected);
  });
});
