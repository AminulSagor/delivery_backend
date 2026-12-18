import { getMetadataArgsStorage, QueryRunner } from 'typeorm';
import { MerchantStatus } from '../common/enums/merchant-status.enum';
import { DefaultMerchantAdvancePaymentOff1797206400000 } from '../migrations/1797206400000-DefaultMerchantAdvancePaymentOff';
import { Merchant } from './entities/merchant.entity';
import { MerchantController } from './merchant.controller';
import { MerchantService } from './merchant.service';

function createService(overrides: Partial<Record<string, unknown>> = {}) {
  const service = Object.create(MerchantService.prototype) as MerchantService;
  Object.assign(service, overrides);
  return service;
}

describe('Advance payment default for new merchants', () => {
  it.each([
    ['self-service signup', MerchantStatus.PENDING],
    ['Admin creation', MerchantStatus.APPROVED],
  ])('persists OFF for %s', async (_path, status) => {
    let persisted: Merchant | undefined;
    const save = jest.fn(async (merchant: Merchant) => {
      merchant.id = 'new-merchant';
      persisted = { ...merchant };
      return merchant;
    });
    const service = createService({
      merchantRepository: { save, findOne: jest.fn(async () => persisted) },
      usersService: {
        findByPhone: jest.fn().mockResolvedValue(null),
        hashPassword: jest.fn().mockResolvedValue('fixture-hash'),
        create: jest.fn().mockResolvedValue({
          id: 'fixture-user',
          full_name: 'Fixture Merchant',
          phone: '01700000000',
        }),
      },
    });
    const dto = {
      full_name: 'Fixture Merchant',
      phone: '01700000000',
      password: 'fixture-password',
      district: 'Dhaka',
      thana: 'Mirpur',
      business_name: 'Fixture Store',
      business_address: 'Fixture Address',
    };
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const merchant =
        status === MerchantStatus.PENDING
          ? await service.signup(dto)
          : await service.adminCreateMerchant(dto, 'fixture-admin');

      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ status, is_advance_payment_disabled: true }),
      );
      expect(merchant.is_advance_payment_disabled).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it('changes only the database column default in either migration direction', async () => {
    const column = getMetadataArgsStorage().columns.find(
      (entry) =>
        entry.target === Merchant &&
        entry.propertyName === 'is_advance_payment_disabled',
    );
    expect(column?.options.default).toBe(true);

    const query = jest.fn();
    const runner = { query } as unknown as QueryRunner;
    const migration = new DefaultMerchantAdvancePaymentOff1797206400000();
    await migration.up(runner);
    await migration.down(runner);

    expect(query.mock.calls).toEqual([
      [
        'ALTER TABLE "merchants" ALTER COLUMN "is_advance_payment_disabled" SET DEFAULT TRUE',
      ],
      [
        'ALTER TABLE "merchants" ALTER COLUMN "is_advance_payment_disabled" SET DEFAULT FALSE',
      ],
    ]);
  });

  it('leaves the stored flag untouched when approving an existing merchant', async () => {
    const rows = [false, true];
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const disabled of rows) {
        const existing = {
          id: 'existing-merchant',
          status: MerchantStatus.PENDING,
          user_id: 'existing-user',
          user: { full_name: 'Fixture merchant' },
          is_advance_payment_disabled: disabled,
        };
        const save = jest.fn(async (row) => row);
        const service = createService({
          merchantRepository: {
            findOne: jest.fn().mockResolvedValue(existing),
            save,
          },
          usersService: {
            findById: jest.fn().mockResolvedValue({ id: 'fixture-admin' }),
            update: jest.fn().mockResolvedValue(undefined),
          },
        });
        await service.approveMerchant(existing.id, 'fixture-admin');
        expect(save).toHaveBeenCalledWith(
          expect.objectContaining({
            status: MerchantStatus.APPROVED,
            is_advance_payment_disabled: disabled,
          }),
        );
      }
    } finally {
      log.mockRestore();
    }
  });
});

describe('Admin merchant list', () => {
  it.each(['river traders', '01700000000'])(
    'filters by %s before applying pagination and returns saved flags',
    async (search) => {
      const merchants = [
        { id: 'existing-on', is_advance_payment_disabled: false },
        { id: 'existing-off', is_advance_payment_disabled: true },
      ];
      const query = {
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        clone: jest.fn().mockReturnValue({
          getMany: jest.fn().mockResolvedValue(merchants),
        }),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([merchants, 12]),
      };
      const parcels = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        setParameters: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      };
      const service = createService({
        merchantRepository: {
          createQueryBuilder: jest.fn().mockReturnValue(query),
        },
        storeRepo: {
          createQueryBuilder: jest.fn().mockReturnValue({
            leftJoin: jest.fn().mockReturnThis(),
            select: jest.fn().mockReturnThis(),
            addSelect: jest.fn().mockReturnThis(),
            distinctOn: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            orderBy: jest.fn().mockReturnThis(),
            addOrderBy: jest.fn().mockReturnThis(),
            getRawMany: jest.fn().mockResolvedValue([]),
          }),
        },
        parcelRepo: { createQueryBuilder: jest.fn().mockReturnValue(parcels) },
      });
      const controller = new MerchantController(service, {} as never);
      const result = await controller.findAll(
        MerchantStatus.APPROVED,
        undefined,
        search,
        '2',
        '10',
      );

      expect(query.andWhere).toHaveBeenCalledWith(
        expect.stringContaining(
          'user.full_name ILIKE :search OR user.phone ILIKE :search',
        ),
        { search: `%${search}%` },
      );
      expect(query.andWhere.mock.invocationCallOrder[1]).toBeLessThan(
        query.skip.mock.invocationCallOrder[0],
      );
      expect(query.skip).toHaveBeenCalledWith(10);
      expect(result.pagination).toEqual({ total: 12, page: 2, limit: 10 });
      expect(
        result.merchants.map((row) => row.is_advance_payment_disabled),
      ).toEqual([false, true]);
    },
  );
});
