import { BadRequestException } from '@nestjs/common';
import { PickupRequestStatus } from '../common/enums/pickup-request-status.enum';
import { ParcelStatus } from '../parcels/entities/parcel.entity';
import { StoreStatus } from '../stores/entities/store.entity';
import { PickupRequestsService } from './pickup-requests.service';

describe('PickupRequestsService store availability', () => {
  function createService() {
    const service = Object.create(
      PickupRequestsService.prototype,
    ) as PickupRequestsService;
    (service as any).storeRepository = {
      findOne: jest.fn().mockResolvedValue({
        id: 'store-id',
        merchant_id: 'merchant-id',
        business_name: 'Test Store',
        hub_id: 'hub-id',
        status: StoreStatus.DISABLED,
      }),
    };
    (service as any).pickupRequestRepository = {
      findOne: jest.fn(),
    };
    (service as any).logger = { log: jest.fn() };
    return service;
  }

  it('rejects a manual pickup request for an inactive store', async () => {
    const service = createService();

    await expect(
      service.create('merchant-id', {
        store_id: 'store-id',
        estimated_parcels: 1,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(
      (service as any).pickupRequestRepository.findOne,
    ).not.toHaveBeenCalled();
  });

  it('does not increment an existing pickup request for an inactive store', async () => {
    const service = createService();

    await expect(
      service.findOrCreateActiveForStore('merchant-id', 'store-id'),
    ).rejects.toThrow(
      'Pickup requests are unavailable because this store is not active',
    );
    expect(
      (service as any).pickupRequestRepository.findOne,
    ).not.toHaveBeenCalled();
  });
});

describe('PickupRequestsService rider pickup tabs', () => {
  const report = {
    id: 'reported',
    status: PickupRequestStatus.CONFIRMED,
    assigned_rider_id: 'rider',
    picked_up_count: 2,
  };

  function fixture() {
    const query = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      orWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([report]),
    };
    const repository = {
      createQueryBuilder: jest.fn().mockReturnValue(query),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(report),
    };
    const service = Object.create(PickupRequestsService.prototype) as PickupRequestsService;
    (service as any).pickupRequestRepository = repository;
    return { service, query, repository };
  }

  it('lists count reports under Completed and keeps earlier pickups only while a parcel still needs to be received', async () => {
    const { service, query } = fixture();
    await expect(service.getRiderPickups('rider', undefined, 'completed')).resolves.toEqual([report]);
    expect(query.orWhere).toHaveBeenCalledWith(
      expect.stringContaining('pickup.picked_up_count > 0'),
      { confirmed: PickupRequestStatus.CONFIRMED },
    );
    expect(query.leftJoin).toHaveBeenCalledWith(
      'pickup.parcels', 'parcel', 'parcel.status = :parcelStatus AND parcel.received_at IS NULL',
      { parcelStatus: ParcelStatus.PICKED_UP },
    );
    expect(query.where).toHaveBeenCalledWith(
      expect.stringContaining('parcel.id IS NOT NULL'),
      { pickedUp: PickupRequestStatus.PICKED_UP, riderId: 'rider' },
    );
  });

  it('excludes already reported pickups from Pending', async () => {
    const { service, repository } = fixture();
    await service.getRiderPickups('rider', undefined, 'pending');
    expect(repository.find).toHaveBeenCalledWith(expect.objectContaining({
      where: { assigned_rider_id: 'rider', status: PickupRequestStatus.CONFIRMED, picked_up_count: 0 },
    }));
  });

  it('opens a count report from Completed for the reporting rider only', async () => {
    const { service } = fixture();
    await expect(service.getRiderPickupDetail('reported', 'rider', 'completed')).resolves.toEqual(report);
    await expect(service.getRiderPickupDetail('reported', 'rider', 'pending')).rejects.toThrow();
    await expect(service.getRiderPickupDetail('reported', 'another-rider', 'completed')).rejects.toThrow();
  });
});

describe('PickupRequestsService hub search', () => {
  const pickup = {
    id: 'pickup-1',
    request_code: 'REQ-2001',
    store_id: 'store-1',
    estimated_parcels: 2,
    status: 'PENDING',
    assigned_rider_id: null,
    comment: 'Fragile',
    created_at: new Date('2026-09-12T08:00:00.000Z'),
    picked_up_at: new Date('2026-09-12T09:00:00.000Z'),
    store: {
      business_name: 'Test Store',
      phone_number: '01710000000',
      business_address: 'Uttara, Dhaka',
    },
    assignedRider: null,
    completedByRider: null,
  };

  function createQueryBuilder() {
    return {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[pickup], 1]),
      getMany: jest.fn().mockResolvedValue([pickup]),
    };
  }

  function createSearchService(
    queryBuilder: ReturnType<typeof createQueryBuilder>,
  ) {
    const service = Object.create(
      PickupRequestsService.prototype,
    ) as PickupRequestsService;
    (service as any).pickupRequestRepository = {
      createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
    };
    (service as any).logger = {
      log: jest.fn(),
      error: jest.fn(),
    };
    return service;
  }

  it('applies server-side search to the pending request list', async () => {
    const queryBuilder = createQueryBuilder();
    const service = createSearchService(queryBuilder);

    const result = await service.findAllForHub(
      'hub-1',
      1,
      20,
      undefined,
      'created_at',
      'DESC',
      'Test Store',
    );

    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('pickup.request_code'),
      { search: '%test store%' },
    );
    expect(result.pagination.total).toBe(1);
    expect(result.items[0].request_code).toBe('REQ-2001');
  });

  it('applies search to assigned and completed pickup tabs', async () => {
    const assignedBuilder = createQueryBuilder();
    const assignedService = createSearchService(assignedBuilder);
    await assignedService.getAcceptedPickupsForHub('hub-1', 1, 20, '01710');

    const completedBuilder = createQueryBuilder();
    const completedService = createSearchService(completedBuilder);
    await completedService.getConfirmedPickupsForHub('hub-1', 1, 20, 'Uttara');

    expect(assignedBuilder.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('riderUser.full_name'),
      { search: '%01710%' },
    );
    expect(completedBuilder.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('completedRiderUser.full_name'),
      { search: '%uttara%' },
    );
  });

  it('moves a reported pickup from assigned to completed before the hub receives it', async () => {
    const assignedBuilder = createQueryBuilder();
    await createSearchService(assignedBuilder).getAcceptedPickupsForHub('hub-1');
    expect(assignedBuilder.andWhere).toHaveBeenCalledWith(
      'pickup.picked_up_count = 0',
    );

    const completedBuilder = createQueryBuilder();
    completedBuilder.getMany.mockResolvedValue([
      {
        id: 'reported',
        store_id: 'store-1',
        request_code: 'REQ-2001',
        status: PickupRequestStatus.CONFIRMED,
        estimated_parcels: 2,
        picked_up_count: 1,
        picked_up_at: new Date('2026-12-18T06:00:00Z'),
        created_at: new Date('2026-12-18T05:00:00Z'),
        assignedRider: {
          id: 'rider-1',
          user: { full_name: 'Test Rider', phone: '01700000000' },
        },
        completedByRider: null,
      },
    ]);
    const { items } = await createSearchService(
      completedBuilder,
    ).getConfirmedPickupsForHub('hub-1');

    expect(items).toEqual([
      expect.objectContaining({
        id: 'reported',
        status: PickupRequestStatus.PICKED_UP,
        pickup_count: 1,
        rider: { id: 'rider-1', name: 'Test Rider', phone: '01700000000' },
      }),
    ]);
  });
});
