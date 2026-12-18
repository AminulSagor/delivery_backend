import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ParcelsService } from './parcels.service';
import { ParcelStatus } from './entities/parcel.entity';
import { UserRole } from '../common/enums/user-role.enum';

describe('parcel intake permissions', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const actor = (role: UserRole) => ({ role, merchantId: 'merchant', hubId: 'hub' });
  function fixture(status: ParcelStatus) {
    const parcel = { id, status, merchant_id: 'merchant', store_id: 'store', current_hub_id: 'hub' };
    const service = Object.create(ParcelsService.prototype) as any;
    service.parcelRepository = { findOne: jest.fn().mockResolvedValue(parcel), save: jest.fn(async (p) => p), remove: jest.fn() };
    service.storeRepository = { findOne: jest.fn().mockResolvedValue({ hub_id: 'hub' }) };
    service.logger = { log: jest.fn(), error: jest.fn() };
    return { service, parcel };
  }

  for (const role of [UserRole.MERCHANT, UserRole.HUB_MANAGER, UserRole.ADMIN]) {
    for (const status of [ParcelStatus.DELIVERED, ParcelStatus.EXCHANGE, ParcelStatus.PAID_RETURN, ParcelStatus.PARTIAL_DELIVERY]) {
      it(`blocks ${role} edit and delete for ${status}`, async () => {
        const { service } = fixture(status);
        await expect(service.update(id, { customer_name: 'Changed' }, actor(role))).rejects.toBeInstanceOf(BadRequestException);
        await expect(service.remove(id, actor(role))).rejects.toBeInstanceOf(BadRequestException);
        expect(service.parcelRepository.save).not.toHaveBeenCalled();
        expect(service.parcelRepository.remove).not.toHaveBeenCalled();
      });
    }
  }

  it('blocks Merchant changes after receipt', async () => {
    const { service } = fixture(ParcelStatus.IN_HUB);
    await expect(service.update(id, { customer_name: 'Changed' }, actor(UserRole.MERCHANT))).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.remove(id, actor(UserRole.MERCHANT))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('blocks another Merchant and another Hub from deleting a parcel', async () => {
    const { service } = fixture(ParcelStatus.PENDING);
    await expect(service.remove(id, { role: UserRole.MERCHANT, merchantId: 'other' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.remove(id, { role: UserRole.HUB_MANAGER, hubId: 'other' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(service.parcelRepository.remove).not.toHaveBeenCalled();
  });

  it('blocks Hub financial changes before completion', async () => {
    const { service } = fixture(ParcelStatus.IN_HUB);
    await expect(service.update(id, { product_price: 100 }, actor(UserRole.HUB_MANAGER))).rejects.toBeInstanceOf(BadRequestException);
    expect(service.parcelRepository.save).not.toHaveBeenCalled();
  });

  it('allows an owning Merchant to delete a Pending parcel', async () => {
    const { service, parcel } = fixture(ParcelStatus.PENDING);
    await service.remove(id, actor(UserRole.MERCHANT));
    expect(service.parcelRepository.remove).toHaveBeenCalledWith(parcel);
  });
});
