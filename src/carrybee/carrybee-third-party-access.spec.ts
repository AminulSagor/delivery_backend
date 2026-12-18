import { UserRole } from '../common/enums/user-role.enum';
import { Hub } from '../hubs/entities/hub.entity';
import { HubsController } from '../hubs/hubs.controller';
import { HubsService } from '../hubs/hubs.service';
import { CarrybeeController } from './carrybee.controller';
import { CarrybeeService } from './carrybee.service';

describe('Hub third-party switch and manual Carrybee assignments', () => {
  const hubId = 'hub-1';
  const parcelId = 'parcel-1';
  const singleDto = { provider_id: 'provider-1' };
  const bulkDto = { parcel_ids: [parcelId], ...singleDto };
  const hubUser = { role: UserRole.HUB_MANAGER, hubId };
  const admin = { role: UserRole.ADMIN };

  function setup() {
    const hub = {
      id: hubId,
      hub_code: 'TEST',
      third_party_enabled: false,
    } as Hub;
    let stored = { ...hub };
    const repository = {
      findOne: jest.fn(async () => ({ ...stored })),
      save: jest.fn(async (next: Hub) => {
        stored = { ...next };
        return stored;
      }),
    };
    const hubsService = Object.create(HubsService.prototype) as HubsService;
    Object.assign(hubsService, {
      hubRepository: repository,
      logger: { log: jest.fn() },
    });
    jest
      .spyOn(hubsService, 'findOne')
      .mockImplementation(() => repository.findOne());
    const hubController = new HubsController(
      hubsService,
      {} as never,
      {} as never,
    );

    const assignSingle = jest.fn().mockResolvedValue({ parcel_id: parcelId });
    const assignBulk = jest
      .fn()
      .mockResolvedValue({ success: [parcelId], failed: [] });
    const carrybeeService = Object.create(CarrybeeService.prototype) as CarrybeeService;
    Object.assign(carrybeeService, {
      hubRepository: repository,
      assignParcelToCarrybee: assignSingle,
      assignParcelsToCarrybee: assignBulk,
    });
    const controller = new CarrybeeController(carrybeeService, {} as never);
    return { controller, hubController, repository, assignSingle, assignBulk };
  }

  it('reads the saved switch for both assignment routes through OFF, ON and OFF again', async () => {
    const { controller, hubController, repository, assignSingle, assignBulk } =
      setup();
    const expectAssignmentsDenied = async () => {
      await expect(
        controller.assignParcelToCarrybee(parcelId, singleDto, hubUser),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        controller.assignParcelsToCarrybee(bulkDto, hubUser),
      ).rejects.toMatchObject({ status: 403 });
    };
    await expectAssignmentsDenied();
    expect(assignSingle).not.toHaveBeenCalled();
    expect(assignBulk).not.toHaveBeenCalled();

    await expect(
      hubController.toggleThirdParty(hubId, { enabled: true }),
    ).resolves.toMatchObject({
      success: true,
      data: { third_party_enabled: true },
    });
    await controller.assignParcelToCarrybee(parcelId, singleDto, hubUser);
    await controller.assignParcelsToCarrybee(bulkDto, hubUser);
    expect(assignSingle).toHaveBeenCalledWith(
      parcelId,
      singleDto,
      hubId,
      false,
    );
    expect(assignBulk).toHaveBeenCalledWith(bulkDto, hubId, false);
    expect(repository.findOne).toHaveBeenCalledWith({
      where: { id: hubId },
      select: { third_party_enabled: true },
    });

    await expect(
      hubController.toggleThirdParty(hubId, { enabled: false }),
    ).resolves.toMatchObject({
      success: true,
      data: { third_party_enabled: false },
    });
    await expectAssignmentsDenied();
    expect(assignSingle).toHaveBeenCalledTimes(1);
    expect(assignBulk).toHaveBeenCalledTimes(1);
  });

  it('denies a Hub Manager without a hub and preserves manual Admin assignment', async () => {
    const { controller, repository, assignSingle, assignBulk } = setup();
    await expect(
      controller.assignParcelToCarrybee(parcelId, singleDto, {
        role: UserRole.HUB_MANAGER,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await controller.assignParcelToCarrybee(parcelId, singleDto, admin);
    await controller.assignParcelsToCarrybee(bulkDto, admin);
    expect(assignSingle).toHaveBeenCalledWith(
      parcelId,
      singleDto,
      undefined,
      true,
    );
    expect(assignBulk).toHaveBeenCalledWith(bulkDto, undefined, true);
    expect(repository.findOne).not.toHaveBeenCalled();
  });
});
