import { ConflictException } from '@nestjs/common';
import { DeliveryType } from '../common/enums/delivery-type.enum';
import { toParcelDetail } from '../common/interfaces/responses.interface';
import { CreateParcelDto } from './dto/create-parcel.dto';
import { Parcel } from './entities/parcel.entity';
import { ParcelsService } from './parcels.service';

describe('Merchant parcel confirmation retries', () => {
  const input: CreateParcelDto = {
    idempotency_key: 'ca19b0dc-29eb-4142-9100-2ad30ff6045a',
    customer_name: 'Bulk order fixture',
    customer_phone: '01400000089',
    customer_address: 'Fixture address',
    delivery_area: 'Dhaka',
    product_price: 100.25,
    product_weight: 0.75,
    quantity: 3,
  };

  function setup() {
    const records = new Map<string, Parcel>();
    const save = jest.fn(async (parcel: Parcel) => {
      const key = `${parcel.merchant_id}/${parcel.creation_request_key}`;
      if (records.has(key)) throw Object.assign(new Error('Unique violation'), { code: '23505' });
      records.set(key, parcel);
      return parcel;
    });
    const generateParcelTxId = jest.fn().mockImplementation(async () => `PID-${generateParcelTxId.mock.calls.length}`);
    const service = Object.assign(Object.create(ParcelsService.prototype), {
      userRepository: { findOne: jest.fn().mockResolvedValue({ full_name: 'Test merchant' }) },
      parcelRepository: {
        createQueryBuilder: () => ({
          addSelect: () => ({
            where: (criteria: Pick<Parcel, 'merchant_id' | 'creation_request_key'>) => ({
              getOne: async () => records.get(`${criteria.merchant_id}/${criteria.creation_request_key}`) ?? null,
            }),
          }),
        }),
        create: (data: Parcel) => data,
        save,
      },
      customerService: { findOrCreateFromParcelPayload: jest.fn().mockResolvedValue({ customer: { id: 'test-customer' } }) },
      calculateCharges: jest.fn().mockResolvedValue({ total_charge: 0, receivable_amount: 100.25 }),
      generateTrackingNumber: jest.fn().mockResolvedValue('TRACKING-FIXTURE'),
      getParcelIdPrefix: jest.fn().mockReturnValue('MF'),
      generateParcelTxId,
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    }) as ParcelsService;
    return { service, save, records };
  }

  it('returns the saved parcel after a lost response and retains its item count', async () => {
    const { service, save } = setup();
    const first = await service.create(input, 'user', 'merchant');
    const retry = await service.create({ ...input, delivery_type: DeliveryType.NORMAL }, 'user', 'merchant');

    expect(retry).toMatchObject({ parcel_tx_id: first.parcel_tx_id, quantity: 3 });
    expect(toParcelDetail(retry).quantity).toBe(3);
    expect(toParcelDetail({ ...retry, quantity: undefined }).quantity).toBe(1);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('recovers the winning parcel when identical confirmations race', async () => {
    const { service, records, save } = setup();
    const [first, second] = await Promise.all([
      service.create(input, 'user', 'merchant'),
      service.create(input, 'user', 'merchant'),
    ]);

    expect(records.size).toBe(1);
    expect(save).toHaveBeenCalledTimes(2);
    expect(second.parcel_tx_id).toBe(first.parcel_tx_id);
  });

  it('rejects a changed request and scopes the key to the authenticated merchant', async () => {
    const { service, records } = setup();
    await service.create(input, 'user', 'merchant');

    await expect(service.create({ ...input, quantity: 4 }, 'user', 'merchant'))
      .rejects.toBeInstanceOf(ConflictException);
    await expect(service.create(input, 'other-user', 'other-merchant'))
      .resolves.toMatchObject({ merchant_id: 'other-merchant', quantity: 3 });
    expect(records.size).toBe(2);
  });
});
