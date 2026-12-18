import { ValidationPipe } from '@nestjs/common';
import { CollectCodDto } from './dto/collect-cod.dto';
import { HubsService } from './hubs.service';
import { HubManager } from './entities/hub-manager.entity';
import { HubManagerFinance } from './entities/hub-manager-finance.entity';
import { RiderSettlement } from './entities/rider-settlement.entity';
import { Rider } from '../riders/entities/rider.entity';
import {
  CodStatus,
  HubConfirmationStatus,
  Parcel,
  ParcelStatus,
} from '../parcels/entities/parcel.entity';
import {
  canConfirmRiderCash,
  expectedRiderCash,
} from '../parcels/rider-cash-confirmation';

const parcelId = '1939fd64-57b8-497d-a125-5fc8d3d9cc5e';

describe('Rider cash amount validation', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
  });
  const transform = (counted_amount: unknown, parcel_ids = [parcelId]) =>
    pipe.transform(
      { counted_amount, parcel_ids },
      { type: 'body', metatype: CollectCodDto },
    );

  it.each([0, '0', 400.25, '400.25'])(
    'accepts the explicit amount %p',
    async (value) => {
      expect(await transform(value)).toMatchObject({
        counted_amount: Number(value),
      });
    },
  );

  it.each(['', ' ', true, false, null, '1e2', -1, 1.001, '1.001', 100000000])(
    'rejects the amount %p before cash recording',
    async (value) => {
      await expect(transform(value)).rejects.toMatchObject({ status: 400 });
    },
  );

  it('requires unique selected parcel IDs', async () => {
    await expect(transform(0, [])).rejects.toMatchObject({ status: 400 });
    await expect(transform(0, [parcelId, parcelId])).rejects.toMatchObject({
      status: 400,
    });
  });
});

function attemptedParcel(
  id: string,
  status: ParcelStatus,
  cash: number,
): Parcel {
  return Object.assign(new Parcel(), {
    id,
    assigned_rider_id: 'rider',
    rider_action_rider_id: 'rider',
    current_hub_id: 'hub',
    hub_confirmation_status: HubConfirmationStatus.PENDING,
    rider_action_status: status,
    status,
    cod_status: CodStatus.PENDING,
    cod_collected_amount: cash,
  });
}

describe('Rider cash confirmation', () => {
  function setup(parcels: Parcel[], previousDue = 0) {
    const query = {
      setLock: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      setParameters: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue(parcels),
    };
    const save = jest.fn(async (entity, value) =>
      entity === RiderSettlement ? { ...value, id: 'settlement' } : value,
    );
    const findOne = jest.fn(async (entity) => {
      if (entity === HubManager) return { hub_id: 'hub' };
      if (entity === Rider)
        return { id: 'rider', created_at: new Date('2026-04-01') };
      if (entity === RiderSettlement && previousDue) {
        return {
          new_due_amount: String(previousDue),
          settled_at: new Date('2026-04-07'),
        };
      }
      if (entity === HubManagerFinance)
        return {
          current_balance: '35.20',
          total_collected_from_riders: '70.00',
        };
      return null;
    });
    const manager = {
      create: jest.fn((_, value) => value),
      createQueryBuilder: jest.fn(() => query),
      findOne,
      save,
    };
    const transaction = jest.fn((callback) => callback(manager));
    const service = Object.create(HubsService.prototype) as HubsService;
    Object.assign(service, { dataSource: { transaction } });
    const confirm = (
      counted_amount: number,
      parcel_ids = parcels.map((parcel) => parcel.id),
    ) =>
      service.collectCashFromRider('manager', 'rider', {
        counted_amount,
        parcel_ids,
      });
    return { confirm, findOne, query, save, service, transaction };
  }

  it('books actual cash and shortfall together using a selected legacy row', async () => {
    const parcel = attemptedParcel('a', ParcelStatus.DELIVERED, 500);
    parcel.hub_confirmation_status = null;
    parcel.rider_action_status = null;
    const { confirm, findOne, query, save, transaction } = setup([parcel]);
    const result = await confirm(400);
    expect(result).toMatchObject({
      parcel_ids: ['a'],
      total_expected_amount: 500,
      counted_amount: 400,
      previous_due_amount: 0,
      new_due_amount: 100,
      current_balance: 435.2,
      settlement_status: 'PARTIAL',
    });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(query.setLock).toHaveBeenCalledWith('pessimistic_write');
    expect(findOne).toHaveBeenCalledWith(Rider, {
      where: { id: 'rider', hub_id: 'hub' },
      lock: { mode: 'pessimistic_write' },
    });
    expect(save).toHaveBeenCalledWith(
      HubManagerFinance,
      expect.objectContaining({
        current_balance: 435.2,
        total_collected_from_riders: 470,
      }),
    );
    expect(save).toHaveBeenCalledWith(
      RiderSettlement,
      expect.objectContaining({
        cash_received: 400,
        discrepancy_amount: -100,
        delivered_count: 1,
      }),
    );
    expect(parcel.hub_confirmation_status).toBe(
      HubConfirmationStatus.CONFIRMED,
    );
  });

  it('includes opening due and closes it on the next selected collection', async () => {
    const { confirm } = setup(
      [attemptedParcel('b', ParcelStatus.PARTIAL_DELIVERY, 200)],
      100,
    );
    await expect(confirm(300)).resolves.toMatchObject({
      total_expected_amount: 200,
      previous_due_amount: 100,
      new_due_amount: 0,
      settlement_status: 'COMPLETED',
    });
  });

  it('confirms zero-cash outcomes and puts a reschedule back into the Hub queue', async () => {
    const returned = attemptedParcel('returned', ParcelStatus.RETURNED, 0);
    const rescheduled = attemptedParcel(
      'rescheduled',
      ParcelStatus.DELIVERY_RESCHEDULED,
      0,
    );
    rescheduled.reschedule_count = 2;
    const { confirm } = setup([returned, rescheduled]);
    await expect(confirm(0)).resolves.toMatchObject({
      counted_amount: 0,
      new_due_amount: 0,
      current_balance: 35.2,
      action_counts: { returned: 1, delivery_rescheduled: 1 },
    });
    expect(returned.cod_cleared_at).toBeInstanceOf(Date);
    expect(rescheduled).toMatchObject({
      status: ParcelStatus.DELIVERY_RESCHEDULED,
      assigned_rider_id: null,
      rider_action_rider_id: 'rider',
      rider_action_status: ParcelStatus.DELIVERY_RESCHEDULED,
      reschedule_count: 3,
    });
  });

  it('rejects a mixed or stale selection and excess cash before saving', async () => {
    const parcel = attemptedParcel('valid', ParcelStatus.DELIVERED, 50);
    const { confirm, save } = setup([parcel]);
    await expect(confirm(50, ['valid', 'missing'])).rejects.toMatchObject({
      status: 400,
    });
    await expect(confirm(50.01)).rejects.toMatchObject({ status: 400 });
    expect(save).not.toHaveBeenCalled();
    expect(parcel.hub_confirmation_status).toBe(HubConfirmationStatus.PENDING);
  });

  it('rejects a Rider outside the Hub and a refund in the cash flow', async () => {
    const parcel = attemptedParcel('valid', ParcelStatus.PAID_RETURN, 50);
    const { confirm, findOne, save, service } = setup([parcel]);
    findOne
      .mockResolvedValueOnce({ hub_id: 'hub' })
      .mockResolvedValueOnce(null);
    await expect(confirm(50)).rejects.toMatchObject({ status: 404 });
    await expect(
      service.collectCashFromRider('manager', 'rider', {
        counted_amount: 0,
        parcel_ids: ['valid'],
        corrections: [
          {
            parcel_id: 'valid',
            action_status: ParcelStatus.PAID_RETURN,
            cod_status: CodStatus.REFUNDED,
          },
        ],
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(save).not.toHaveBeenCalled();
  });

  it('propagates failed writes so the transaction can roll back', async () => {
    const { confirm, save, transaction } = setup([
      attemptedParcel('valid', ParcelStatus.EXCHANGE, 55),
    ]);
    save
      .mockImplementationOnce(async (_, value) => value)
      .mockRejectedValueOnce(new Error('Finance update failed'));
    await expect(confirm(55)).rejects.toThrow('Finance update failed');
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalledWith(RiderSettlement, expect.anything());
  });

  it('distinguishes exchange cash, zero-cash outcomes, and rows ineligible for confirmation', () => {
    const exchange = attemptedParcel('a', ParcelStatus.EXCHANGE, 80);
    expect(expectedRiderCash(exchange)).toBe(80);
    expect(canConfirmRiderCash(exchange)).toBe(true);
    exchange.cod_cleared_at = new Date();
    expect(canConfirmRiderCash(exchange)).toBe(false);
    const returned = attemptedParcel('b', ParcelStatus.RETURNED, 0);
    expect(expectedRiderCash(returned)).toBe(0);
    expect(canConfirmRiderCash(returned)).toBe(true);
    returned.rider_action_rider_id = 'previous-rider';
    expect(canConfirmRiderCash(returned)).toBe(false);
    expect(
      canConfirmRiderCash(
        attemptedParcel('c', ParcelStatus.ASSIGNED_TO_RIDER, 0),
      ),
    ).toBe(false);
  });
});
