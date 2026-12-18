import { PricingController } from './pricing.controller';
import { UserRole } from '../common/enums/user-role.enum';

describe('PricingController merchant store access', () => {
  const pricingService = {
    assertMerchantOwnsStore: jest.fn(),
    findAllForStore: jest.fn(),
    getReturnChargesForStore: jest.fn(),
  };
  let controller: PricingController;

  beforeEach(() => {
    jest.clearAllMocks();
    pricingService.assertMerchantOwnsStore.mockResolvedValue(undefined);
    pricingService.findAllForStore.mockResolvedValue({});
    pricingService.getReturnChargesForStore.mockResolvedValue({});
    controller = new PricingController(pricingService as any);
  });

  it('checks merchant ownership before returning delivery pricing', async () => {
    await controller.findAllForStore('store-a', {
      user: { role: UserRole.MERCHANT, merchantId: 'merchant-a' },
    } as any);

    expect(pricingService.assertMerchantOwnsStore).toHaveBeenCalledWith(
      'merchant-a',
      'store-a',
    );
    expect(pricingService.findAllForStore).toHaveBeenCalledWith('store-a');
  });

  it('checks merchant ownership before returning store return charges', async () => {
    await controller.getReturnChargesForStore('store-a', {
      user: { role: UserRole.MERCHANT, merchantId: 'merchant-a' },
    } as any);

    expect(pricingService.assertMerchantOwnsStore).toHaveBeenCalledWith(
      'merchant-a',
      'store-a',
    );
    expect(pricingService.getReturnChargesForStore).toHaveBeenCalledWith(
      'store-a',
    );
  });

  it('keeps admin pricing reads independent of merchant ownership checks', async () => {
    await controller.findAllForStore('store-a', {
      user: { role: UserRole.ADMIN, merchantId: null },
    } as any);

    expect(pricingService.assertMerchantOwnsStore).not.toHaveBeenCalled();
    expect(pricingService.findAllForStore).toHaveBeenCalledWith('store-a');
  });
});
