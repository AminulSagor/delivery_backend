import { ParcelStatus } from './entities/parcel.entity';
import { PARCEL_STATUS_OPTIONS } from './parcel-status-options';
import { ParcelsService } from './parcels.service';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DeliveryOutcomeQueryDto, ParcelHistoryQueryDto } from '../hubs/dto/delivery-outcome-query.dto';

describe('PARCEL_STATUS_OPTIONS', () => {
  it('contains every parcel status exactly once', () => {
    const values = PARCEL_STATUS_OPTIONS.map((option) => option.value);

    expect(values).toEqual(Object.values(ParcelStatus));
    expect(new Set(values).size).toBe(values.length);
  });

  it('provides frontend-friendly labels', () => {
    expect(PARCEL_STATUS_OPTIONS).toContainEqual({
      value: ParcelStatus.ASSIGNED_TO_THIRD_PARTY,
      label: 'Assigned To Third Party',
    });
    expect(PARCEL_STATUS_OPTIONS).toContainEqual({
      value: ParcelStatus.RETURN_TO_MERCHANT,
      label: 'Return To Merchant',
    });
  });
});

describe('Status options in parcel history and unprocessed queues', () => {
  function setUp(optionStatuses: ParcelStatus[]) {
    const options = {
      select: jest.fn().mockReturnThis(),
      distinct: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue(optionStatuses.map((status) => ({ status }))),
    };
    const page = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getCount: jest.fn().mockResolvedValue(2),
      getMany: jest.fn().mockResolvedValue([{ id: 'page-two' }]),
      clone: jest.fn().mockReturnValue(options),
    };
    const collectable = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ total: 0 }),
    };
    const service = Object.assign(Object.create(ParcelsService.prototype), {
      parcelRepository: {
        createQueryBuilder: jest.fn().mockReturnValueOnce(page).mockReturnValue(collectable),
      },
      getMerchantStoresMap: jest.fn().mockResolvedValue(new Map()),
      toDeliveryOutcomeItem: jest.fn((parcel: { id: string }) => parcel),
    }) as ParcelsService;

    return { service, page, options };
  }

  it.each(['hub-1', null])('uses search and queue scope before status and page for unprocessed parcels (%s)', async (hubId) => {
    const { service, page, options } = setUp([ParcelStatus.PAID_RETURN, ParcelStatus.RETURNED]);
    const result = await service.getDeliveryOutcomes(hubId, {
      page: 2,
      limit: 1,
      search: ' order-123 ',
      merchantId: 'merchant-1',
      status: ParcelStatus.RETURNED,
      includeStatusOptions: true,
    });

    expect(page.where).toHaveBeenCalledWith(...(hubId
      ? ['parcel.current_hub_id = :hubId', { hubId }]
      : ['1=1']));
    expect(page.andWhere).toHaveBeenCalledWith('parcel.cod_cleared_at IS NOT NULL');
    expect(page.andWhere).toHaveBeenCalledWith(expect.stringContaining('processedReturn'));
    expect(page.andWhere).toHaveBeenCalledWith(expect.stringContaining('parcel.merchant_order_id'), { keyword: '%order-123%' });
    expect(page.andWhere).toHaveBeenCalledWith('parcel.status = :status', { status: ParcelStatus.RETURNED });
    const callsBeforeOptions = page.andWhere.mock.calls.filter((_, index) =>
      page.andWhere.mock.invocationCallOrder[index] < page.clone.mock.invocationCallOrder[0]);
    expect(callsBeforeOptions).toContainEqual(['parcel.merchant_id = :merchantId', { merchantId: 'merchant-1' }]);
    expect(callsBeforeOptions).toContainEqual([expect.stringContaining('parcel.merchant_order_id'), { keyword: '%order-123%' }]);
    expect(callsBeforeOptions).not.toContainEqual(['parcel.status = :status', expect.anything()]);
    expect(options.distinct).toHaveBeenCalledWith(true);
    expect(page.clone.mock.invocationCallOrder[0]).toBeLessThan(page.skip.mock.invocationCallOrder[0]);
    expect(page.skip).toHaveBeenCalledWith(1);
    expect(page.take).toHaveBeenCalledWith(1);
    expect(result).toMatchObject({
      available_statuses: [ParcelStatus.PAID_RETURN, ParcelStatus.RETURNED],
      parcels: [{ id: 'page-two' }],
      pagination: { page: 2, limit: 1, total: 2, totalPages: 2 },
    });
  });

  it('returns Admin history options even when the selected status has no matching rows', async () => {
    const { service, page } = setUp([ParcelStatus.DELIVERED]);
    page.getCount.mockResolvedValue(0);
    page.getMany.mockResolvedValue([]);

    const result = await service.getParcelHistory(
      null, 1, 10, 'parcel-id', 'updated_at', 'DESC', ParcelStatus.RETURNED,
      undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, true,
    );

    expect(page.where).toHaveBeenCalledWith('parcel.status IN (:...deliveredStatuses)', expect.anything());
    expect(page.andWhere).toHaveBeenNthCalledWith(1, expect.stringContaining('parcel.parcel_tx_id'), { keyword: '%parcel-id%' });
    expect(page.andWhere).toHaveBeenNthCalledWith(2, 'parcel.status = :status', { status: ParcelStatus.RETURNED });
    expect(page.clone.mock.invocationCallOrder[0]).toBeLessThan(page.andWhere.mock.invocationCallOrder[1]);
    expect(result).toEqual({
      available_statuses: [ParcelStatus.DELIVERED],
      parcels: [],
      pagination: { page: 1, limit: 10, total: 0, totalPages: 0 },
    });
  });

  it('allows Delivered for history and preserves the unprocessed queue validation', async () => {
    const query = { status: ParcelStatus.DELIVERED, includeStatusOptions: 'true' };
    await expect(validate(plainToInstance(ParcelHistoryQueryDto, query))).resolves.toEqual([]);
    await expect(validate(plainToInstance(DeliveryOutcomeQueryDto, query))).resolves.toEqual([
      expect.objectContaining({ property: 'status' }),
    ]);
  });
});
