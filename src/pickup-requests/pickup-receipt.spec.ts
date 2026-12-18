import { PickupRequestsService } from './pickup-requests.service';
import { PickupRequest } from './entities/pickup-request.entity';
import { PickupRequestStatus } from '../common/enums/pickup-request-status.enum';
import { Parcel, ParcelStatus } from '../parcels/entities/parcel.entity';
import { In } from 'typeorm';

describe('direct receipt reconciliation', () => {
  function fixture(status = PickupRequestStatus.PENDING, estimate = 3) {
    const request = {
      id: 'request', status, estimated_parcels: estimate, actual_parcels: 3,
      assigned_rider_id: 'rider', picked_up_count: 0, hub_id: 'hub',
    };
    const requests = {
      findOne: jest.fn().mockResolvedValue(request),
      save: jest.fn(async (value) => value),
      create: jest.fn((value) => ({ ...value, id: 'completed' })),
    };
    const parcels = { find: jest.fn().mockResolvedValue([
      { id: 'received', status: ParcelStatus.IN_HUB },
      { id: 'pending', status: ParcelStatus.PENDING },
      { id: 'assigned', status: ParcelStatus.OUT_FOR_PICKUP },
    ]), update: jest.fn(), findOne: jest.fn(), save: jest.fn() };
    const manager = { getRepository: (entity: unknown) => entity === PickupRequest ? requests : parcels };
    const service = Object.create(PickupRequestsService.prototype) as PickupRequestsService;
    (service as any).pickupRequestRepository = { manager: { transaction: (action: (manager: unknown) => unknown) => action(manager) } };
    return { service, request, requests, parcels };
  }

  it('removes a directly received parcel from an unfinished task and reduces its counts', async () => {
    const { service, request, parcels } = fixture();
    await service.reconcileReceivedParcels('request');
    expect(request).toMatchObject({ estimated_parcels: 2, actual_parcels: 2 });
    expect(parcels.update).toHaveBeenCalledWith(expect.anything(), { pickup_request_id: null });
  });

  it('preserves completed pickup history', async () => {
    const { service, requests, parcels } = fixture(PickupRequestStatus.PICKED_UP);
    await service.reconcileReceivedParcels('request');
    expect(parcels.update).not.toHaveBeenCalled();
    expect(requests.save).not.toHaveBeenCalled();
  });

  it('retains manually estimated parcels that have not been entered yet', async () => {
    const { service, request } = fixture(PickupRequestStatus.PENDING, 5);
    await service.reconcileReceivedParcels('request');
    expect(request).toMatchObject({ estimated_parcels: 4, actual_parcels: 2 });
  });

  it('releases an empty active task without recording a rider pickup', async () => {
    const { service, request, parcels } = fixture(PickupRequestStatus.CONFIRMED, 1);
    parcels.find.mockResolvedValue([{ id: 'received', status: ParcelStatus.IN_HUB }]);
    await service.reconcileReceivedParcels('request');
    expect(request).toMatchObject({ estimated_parcels: 0, actual_parcels: 0, status: PickupRequestStatus.CANCELLED, assigned_rider_id: null });
  });

  it('stores a quantity report without choosing parcel IDs and handles a retry', async () => {
    const { service, request, requests, parcels } = fixture(PickupRequestStatus.CONFIRMED, 5);
    const report = () => service.riderCompletePickup('request', 'rider', 2, undefined, undefined, true);
    await expect(report()).resolves.toMatchObject({ pickedUp: 2, remaining: 3, awaitingReceipt: true });
    await expect(report()).resolves.toMatchObject({ pickedUp: 2, awaitingReceipt: true });
    await expect(service.riderCompletePickup('request', 'rider', 3, undefined, undefined, true))
      .rejects.toThrow('already been reported');
    expect(request).toMatchObject({ status: PickupRequestStatus.CONFIRMED, picked_up_count: 2 });
    expect(requests.save).toHaveBeenCalledTimes(1);
    expect(parcels.save).not.toHaveBeenCalled();
    expect(parcels.update).not.toHaveBeenCalled();
  });

  it('reopens a zero-quantity report immediately', async () => {
    const { service, request, requests, parcels } = fixture(PickupRequestStatus.CONFIRMED);
    await expect(service.riderCompletePickup('request', 'rider', 0, undefined, undefined, true))
      .resolves.toMatchObject({ pickedUp: 0, remaining: 3 });
    expect(request).toMatchObject({ status: PickupRequestStatus.PENDING, assigned_rider_id: null });
    expect(requests.create).not.toHaveBeenCalled();
    expect(parcels.save).toHaveBeenCalledWith(expect.objectContaining({ id: 'assigned', status: ParcelStatus.PENDING }));
  });

  it('links only the IDs physically received and releases remaining parcels after the reported count is met', async () => {
    const { service, request, requests, parcels } = fixture(PickupRequestStatus.CONFIRMED, 5);
    request.picked_up_count = 2;
    (service as any).generateRequestCode = jest.fn().mockResolvedValue('REQ-2099');
    const rows = ['a', 'b', 'c', 'd', 'e'].map((id) => ({
      id, pickup_request_id: 'request', status: ParcelStatus.OUT_FOR_PICKUP, received_at: null as Date | null,
    }));
    parcels.find.mockImplementation(async () => rows.filter((row) => row.pickup_request_id === 'request'));
    parcels.findOne.mockImplementation(async ({ where }) => rows.find((row) => row.id === where.id));
    parcels.save.mockImplementation(async (parcel) => {
      Object.assign(rows.find((row) => row.id === parcel.id)!, parcel);
      return parcel;
    });
    parcels.update.mockImplementation(async ({ id }, values) => {
      for (const row of rows.filter((item) => id.value.includes(item.id))) Object.assign(row, values);
    });
    const receive = (id: string, date: string) => service.saveLinkedParcelReceipt({
      id, pickup_request_id: 'request', status: ParcelStatus.IN_HUB, received_at: new Date(date),
    } as Parcel);

    await receive('d', '2026-12-02T01:00:00Z');
    await expect(receive('d', '2026-12-02T01:01:00Z')).rejects.toThrow('Parcel changed');
    expect(request.status).toBe(PickupRequestStatus.CONFIRMED);
    expect(requests.create).not.toHaveBeenCalled();
    await receive('b', '2026-12-02T01:02:00Z');

    expect(parcels.update).toHaveBeenCalledWith({ id: In(['d', 'b']) }, { pickup_request_id: 'completed' });
    expect(requests.create).toHaveBeenCalledWith(expect.objectContaining({
      status: PickupRequestStatus.PICKED_UP, picked_up_count: 2, completed_by_rider_id: 'rider',
    }));
    expect(request).toMatchObject({
      status: PickupRequestStatus.PENDING, picked_up_count: 0,
      actual_parcels: 3, estimated_parcels: 3, assigned_rider_id: null,
    });
    expect(rows.filter((parcel) => parcel.status === ParcelStatus.IN_HUB).map((parcel) => parcel.id)).toEqual(['b', 'd']);
    expect(rows.filter((parcel) => parcel.status === ParcelStatus.PENDING).map((parcel) => parcel.id)).toEqual(['a', 'c', 'e']);
  });

  it('completes the original request when all reported parcels are received', async () => {
    const { service, request, requests, parcels } = fixture(PickupRequestStatus.CONFIRMED, 1);
    request.picked_up_count = 1;
    parcels.find.mockResolvedValue([{ id: 'a', status: ParcelStatus.IN_HUB, received_at: new Date() }]);
    await service.reconcileReceivedParcels('request');
    expect(request).toMatchObject({
      status: PickupRequestStatus.PICKED_UP, picked_up_count: 1, completed_by_rider_id: 'rider',
    });
    expect(requests.create).not.toHaveBeenCalled();
    expect(parcels.update).not.toHaveBeenCalled();
  });
});
