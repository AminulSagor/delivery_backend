import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UserRole } from '../common/enums/user-role.enum';
import { ParcelQueryDto } from './dto/parcel-query.dto';
import { ParcelStatus } from './entities/parcel.entity';
import { ParcelsController } from './parcels.controller';
import { ParcelsService } from './parcels.service';

describe('Merchant Active Parcel list', () => {
  const user = { role: UserRole.MERCHANT, merchantId: 'merchant-fixture' };

  function setUp() {
    const query = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[], 4]),
    };
    const service = Object.assign(Object.create(ParcelsService.prototype), {
      parcelRepository: {
        createQueryBuilder: jest.fn().mockReturnValue(query),
      },
      logger: { log: jest.fn() },
    }) as ParcelsService;

    return {
      query,
      controller: new ParcelsController(service, {} as never, {} as never),
    };
  }

  it('limits the Merchant Active count and page to ongoing forward parcels', async () => {
    const { controller, query } = setUp();
    const result = await controller.findAll(user, {
      status: 'ACTIVE',
      page: 2,
      limit: 2,
    });

    expect(query.where).toHaveBeenCalledWith(
      'parcel.merchant_id = :merchantId',
      {
        merchantId: user.merchantId,
      },
    );
    expect(query.andWhere.mock.calls).toEqual([
      [
        'parcel.status IN (:...activeStatuses)',
        {
          activeStatuses: [
            ParcelStatus.ASSIGNED_TO_RIDER,
            ParcelStatus.IN_HUB,
            ParcelStatus.IN_TRANSIT,
            ParcelStatus.DELIVERY_RESCHEDULED,
          ],
        },
      ],
      ['parcel.is_return_parcel IS NOT TRUE'],
    ]);
    expect(query.skip).toHaveBeenCalledWith(2);
    expect(query.take).toHaveBeenCalledWith(2);
    expect(query.andWhere.mock.invocationCallOrder[1]).toBeLessThan(
      query.getManyAndCount.mock.invocationCallOrder[0],
    );
    expect(result.pagination).toMatchObject({ total: 4, totalPages: 2 });
  });

  it('narrows a selected status within the same Active scope', async () => {
    const { controller, query } = setUp();
    await controller.findAll(user, {
      status: 'ACTIVE',
      activeStatus: ParcelStatus.IN_TRANSIT,
    });

    expect(query.andWhere).toHaveBeenCalledWith(
      'parcel.is_return_parcel IS NOT TRUE',
    );
    expect(query.andWhere).toHaveBeenCalledWith(
      'parcel.status = :activeStatus',
      { activeStatus: ParcelStatus.IN_TRANSIT },
    );
  });

  it('continues to support Pending queries outside the Active scope', async () => {
    const { controller, query } = setUp();
    await controller.findAll(user, { status: ParcelStatus.PENDING });

    expect(query.andWhere.mock.calls).toEqual([
      ['parcel.status = :status', { status: ParcelStatus.PENDING }],
    ]);
  });

  it('rejects returned parcels as an Active dropdown status', async () => {
    const dto = plainToInstance(ParcelQueryDto, {
      status: 'ACTIVE',
      activeStatus: ParcelStatus.RETURNED,
    });

    await expect(validate(dto)).resolves.toEqual([
      expect.objectContaining({ property: 'activeStatus' }),
    ]);
  });
});
