import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ParcelsService } from './parcels.service';
import { ParcelStatus } from './entities/parcel.entity';

describe('Hub transfer custody and receipt', () => {
  function fixture(currentHub: string | null = 'source') {
    const parcel = { id: 'parcel', current_hub_id: currentHub, store: { hub_id: 'source' }, status: ParcelStatus.IN_HUB, origin_hub_id: 'source', received_at_destination_hub: new Date(), assigned_rider_id: null } as any;
    const service = Object.create(ParcelsService.prototype) as any;
    service.parcelRepository = { findOne: jest.fn().mockResolvedValue(parcel), find: jest.fn().mockResolvedValue([parcel]), save: jest.fn(async (value) => value) };
    service.hubRepository = { findOne: jest.fn().mockResolvedValue({ id: 'destination', is_active: true }) };
    service.logger = { log: jest.fn() };
    return { service, parcel };
  }

  it('rejects store-owner transfer when custody is at another Hub', async () => {
    const { service } = fixture('another');
    await expect(service.transferParcelToHub('parcel', { destination_hub_id: 'destination' }, 'source')).rejects.toBeInstanceOf(ForbiddenException);
    const result = await service.transferParcelsBulk({ parcel_ids: ['parcel'], destination_hub_id: 'destination' }, 'source');
    expect(result.transferred_count).toBe(0);
    expect(service.parcelRepository.save).not.toHaveBeenCalled();
  });

  it('permits legacy null-custody parcels only through the owning store Hub', async () => {
    const { service, parcel } = fixture(null);
    await service.transferParcelToHub('parcel', { destination_hub_id: 'destination' }, 'source');
    expect(parcel).toMatchObject({ status: ParcelStatus.IN_TRANSIT, current_hub_id: null, destination_hub_id: 'destination', received_at_destination_hub: null });
  });

  it('rejects inactive destinations for both transfer paths', async () => {
    const { service } = fixture();
    service.hubRepository.findOne.mockResolvedValue({ is_active: false });
    await expect(service.transferParcelToHub('parcel', { destination_hub_id: 'destination' }, 'source')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.transferParcelsBulk({ parcel_ids: ['parcel'], destination_hub_id: 'destination' }, 'source')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('transfers duplicate input IDs only once and requires explicit destination receipt', async () => {
    const { service, parcel } = fixture();
    parcel.is_return_parcel = true;
    parcel.original_parcel_id = 'original';
    const result = await service.transferParcelsBulk({ parcel_ids: ['parcel', 'parcel'], destination_hub_id: 'destination' }, 'source');
    expect(result.transferred_count).toBe(1);
    expect(service.parcelRepository.save).toHaveBeenCalledTimes(1);
    expect(service.parcelRepository.save).toHaveBeenCalledWith(expect.objectContaining({
      id: 'parcel', original_parcel_id: 'original', status: ParcelStatus.IN_TRANSIT,
    }));
    await expect(service.acceptIncomingParcel('parcel', 'wrong')).rejects.toBeInstanceOf(ForbiddenException);
    await service.acceptIncomingParcel('parcel', 'destination');
    expect(parcel).toMatchObject({ status: ParcelStatus.IN_HUB, current_hub_id: 'destination', destination_hub_id: null, received_at_destination_hub: expect.any(Date) });
    await expect(service.acceptIncomingParcel('parcel', 'destination')).rejects.toBeDefined();
  });

  it('scopes the outgoing return queue to the sender of the active leg', async () => {
    const { service } = fixture();
    const departure = {
      select: jest.fn().mockReturnThis(),
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getQuery: jest.fn().mockReturnValue('(SELECT departure.from_hub_id)'),
    };
    const query = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      subQuery: jest.fn().mockReturnValue(departure),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
    };
    service.parcelRepository.createQueryBuilder = jest.fn().mockReturnValue(query);

    await service.getOutgoingParcels(
      'second-hub', 1, 20, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, true,
    );

    expect(departure.andWhere).toHaveBeenCalledWith('departure.to_hub_id = parcel.destination_hub_id');
    expect(query.andWhere).toHaveBeenCalledWith('parcel.is_return_parcel = true');
    expect(query.andWhere).toHaveBeenCalledWith('parcel.original_parcel_id IS NOT NULL');
    expect(query.andWhere).toHaveBeenCalledWith(
      'COALESCE((SELECT departure.from_hub_id), parcel.origin_hub_id) = :hubId',
      { hubId: 'second-hub', departureType: 'HUB_TRANSFER_STARTED' },
    );

    query.andWhere.mockClear();
    await service.getOutgoingParcels(
      'second-hub', 1, 20, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, false,
    );
    expect(query.andWhere).toHaveBeenCalledWith('parcel.origin_hub_id = :hubId', { hubId: 'second-hub' });
    expect(query.andWhere).toHaveBeenCalledWith('parcel.is_return_parcel IS NOT TRUE');

    query.andWhere.mockClear();
    await service.getOutgoingParcels('second-hub');
    expect(query.andWhere).not.toHaveBeenCalledWith('parcel.is_return_parcel IS NOT TRUE');
  });

  it('filters the incoming return queue by destination, transit status and return link before pagination', async () => {
    const { service } = fixture();
    const query = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
    };
    service.parcelRepository.createQueryBuilder = jest.fn().mockReturnValue(query);

    await service.getIncomingParcels(
      'destination', 2, 10, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, true,
    );

    expect(query.where).toHaveBeenCalledWith('parcel.destination_hub_id = :hubId', { hubId: 'destination' });
    expect(query.andWhere).toHaveBeenCalledWith('parcel.status = :status', { status: ParcelStatus.IN_TRANSIT });
    expect(query.andWhere).toHaveBeenCalledWith('parcel.received_at_destination_hub IS NULL');
    expect(query.andWhere).toHaveBeenCalledWith('parcel.is_inter_hub_transfer = true');
    expect(query.andWhere).toHaveBeenCalledWith('parcel.is_return_parcel = true');
    expect(query.andWhere).toHaveBeenCalledWith('parcel.original_parcel_id IS NOT NULL');
    expect(query.skip).toHaveBeenCalledWith(10);
  });

  it('bulk receives the linked return into the destination Hub once', async () => {
    const { service, parcel } = fixture(null);
    Object.assign(parcel, {
      status: ParcelStatus.IN_TRANSIT,
      destination_hub_id: 'destination',
      received_at_destination_hub: null,
      is_return_parcel: true,
      original_parcel_id: 'original',
    });
    const request = { parcel_ids: ['parcel', 'parcel'] };

    await expect(service.acceptIncomingParcelsBulk(request, 'source')).resolves.toMatchObject({ accepted_count: 0 });
    await expect(service.acceptIncomingParcelsBulk(request, 'destination')).resolves.toEqual({ accepted_count: 1, errors: [] });
    expect(parcel).toMatchObject({
      original_parcel_id: 'original', status: ParcelStatus.IN_HUB, current_hub_id: 'destination',
      destination_hub_id: null, received_at_destination_hub: expect.any(Date),
    });
    await expect(service.acceptIncomingParcelsBulk(request, 'destination')).resolves.toMatchObject({ accepted_count: 0 });
    expect(service.parcelRepository.save).toHaveBeenCalledTimes(1);
  });

  it('rejects rider handoff from a different physical Hub even when the store belongs to the caller', async () => {
    const { service, parcel } = fixture('another');
    parcel.status = ParcelStatus.ASSIGNED_TO_RIDER;
    parcel.assigned_rider_id = 'old-rider';
    service.riderRepository = { findOne: jest.fn().mockResolvedValue({ id: 'new-rider', hub_id: 'source', is_active: true }) };
    const runner = {
      connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(),
      manager: { findOne: jest.fn().mockResolvedValue(parcel), save: jest.fn() },
    };
    service.dataSource = { createQueryRunner: () => runner };
    const result = await service.transferSelectedParcels({ target_rider_id: 'new-rider', parcel_ids: ['parcel'] }, 'source');
    expect(result).toMatchObject({ transferred: 0, failed: 1 });
    expect(runner.manager.save).not.toHaveBeenCalled();
    expect(parcel.assigned_rider_id).toBe('old-rider');
  });

  it('hands an eligible parcel to the new rider while reporting an invalid parcel separately', async () => {
    const { service, parcel } = fixture();
    parcel.status = ParcelStatus.ASSIGNED_TO_RIDER;
    parcel.assigned_rider_id = 'old-rider';
    const target = { id: 'new-rider', hub_id: 'source', is_active: true };
    service.riderRepository = { findOne: jest.fn().mockResolvedValue(target) };
    service.sendAssignForRiderSms = jest.fn().mockResolvedValue(undefined);
    const runner = {
      connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(),
      manager: {
        findOne: jest.fn(async (_entity, query) => query.where.id === 'parcel' ? parcel : null),
        save: jest.fn(async (_entity, entity) => entity),
      },
    };
    service.dataSource = { createQueryRunner: () => runner };
    const result = await service.transferSelectedParcels({ target_rider_id: target.id, parcel_ids: ['parcel', 'missing'] }, 'source');
    expect(result).toMatchObject({ total: 2, transferred: 1, failed: 1 });
    expect(parcel).toMatchObject({ assigned_rider_id: target.id, assignedRider: target, status: ParcelStatus.ASSIGNED_TO_RIDER, assigned_at: expect.any(Date) });
    expect(runner.manager.save).toHaveBeenCalledTimes(1);
    expect(runner.commitTransaction).toHaveBeenCalledTimes(1);
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('rechecks a bulk candidate after acquiring the parcel lock', async () => {
    const { service, parcel } = fixture();
    Object.assign(parcel, {
      assigned_rider_id: 'old-rider',
      status: ParcelStatus.ASSIGNED_TO_RIDER,
    });
    const target = { id: 'new-rider', hub_id: 'source', is_active: true };
    service.riderRepository = {
      findOne: jest.fn().mockResolvedValue(target),
      find: jest.fn().mockResolvedValue([{ id: 'old-rider', hub_id: 'source' }]),
    };
    const runner = {
      connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(), release: jest.fn(),
      manager: {
        findOne: jest.fn().mockResolvedValue({ ...parcel, status: ParcelStatus.DELIVERED }),
        save: jest.fn(),
      },
    };
    service.dataSource = { createQueryRunner: () => runner };
    await expect(service.bulkTransferFromRiders(
      { target_rider_id: target.id, source_rider_ids: ['old-rider'] },
      'source',
    )).resolves.toMatchObject({ transferred: 0, failed: 1 });
    expect(runner.manager.findOne).toHaveBeenCalledWith(expect.anything(), {
      where: { id: parcel.id },
      lock: { mode: 'pessimistic_write' },
    });
    expect(runner.manager.save).not.toHaveBeenCalled();
  });
});
