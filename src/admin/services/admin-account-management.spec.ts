import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { sign } from 'jsonwebtoken';
import request = require('supertest');
import {
  DataSource,
  FindOneOptions,
  FindOperator,
  QueryFailedError,
  Repository,
} from 'typeorm';
import { UserRole } from '../../common/enums/user-role.enum';
import { ResponseInterceptor } from '../../common/interceptors/response.interceptor';
import { AdminAccountsController } from '../controllers/admin-accounts.controller';
import { AdminAccountStatement } from '../entities/admin-account-statement.entity';
import { AdminAccount } from '../entities/admin-account.entity';
import { AdminAccountsService } from './admin-accounts.service';

describe('Admin account management API', () => {
  const secret = 'isolated-admin-bank-ledger-test';
  const token = (role: UserRole) => sign({ role, userId: 'test-user' }, secret);
  const adminToken = token(UserRole.ADMIN);
  const path = '/admin/accounts';
  const accounts = new Map<string, AdminAccount>();
  let statements: AdminAccountStatement[] = [];
  let app: INestApplication;

  const findAccount = ({ where }: FindOneOptions<AdminAccount>) => {
    const conditions = Array.isArray(where) ? where : [where];
    return (
      [...accounts.values()].find((account) =>
        conditions.some((condition) => {
          if (!condition) return false;
          if (
            condition.id instanceof FindOperator &&
            account.id === condition.id.value
          )
            return false;
          if (typeof condition.id === 'string')
            return account.id === condition.id;
          if (
            condition.provider_type instanceof FindOperator &&
            !condition.provider_type.value.includes(account.provider_type)
          )
            return false;
          const number = condition.account_number;
          if (number instanceof FindOperator) {
            const variants = number.objectLiteralParameters
              ?.walletNumbers as string[];
            return variants.includes(
              account.account_number.replace(/[^0-9]/g, ''),
            );
          }
          return account.account_number === number;
        }),
      ) ?? null
    );
  };
  const findOne = jest.fn(async (options: FindOneOptions<AdminAccount>) =>
    findAccount(options),
  );
  const managerSave = jest.fn(
    (
      entity: typeof AdminAccount | typeof AdminAccountStatement,
      record: object,
    ): Promise<AdminAccount | AdminAccountStatement> => {
      const stored = { id: randomUUID(), ...record };
      if (entity === AdminAccountStatement) {
        const statement = stored as AdminAccountStatement;
        statements.push(statement);
        return Promise.resolve(statement);
      }
      const account = { is_active: true, ...stored } as AdminAccount;
      accounts.set(account.id, account);
      return Promise.resolve(account);
    },
  );
  const rollback = jest.fn();
  const commit = jest.fn();

  beforeAll(async () => {
    const service = new AdminAccountsService(
      {
        findOne,
        find: () => [...accounts.values()],
        update: (id: string, changes: Partial<AdminAccount>) =>
          Object.assign(accounts.get(id)!, changes),
      } as unknown as Repository<AdminAccount>,
      {
        findAndCount: ({ where }: { where: { account_id: string } }) => {
          const matches = statements.filter(
            (row) => row.account_id === where.account_id,
          );
          return [matches, matches.length];
        },
      } as unknown as Repository<AdminAccountStatement>,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        createQueryRunner: () => ({
          connect: jest.fn(),
          startTransaction: jest.fn(),
          commitTransaction: commit,
          rollbackTransaction: rollback,
          release: jest.fn(),
          manager: {
            create: (_: unknown, value: object) => value,
            findOne: (_: unknown, options: FindOneOptions<AdminAccount>) =>
              findAccount(options),
            save: managerSave,
          },
        }),
      } as unknown as DataSource,
    );
    const module = await Test.createTestingModule({
      controllers: [AdminAccountsController],
      providers: [
        { provide: AdminAccountsService, useValue: service },
        { provide: ConfigService, useValue: { get: () => secret } },
      ],
    }).compile();

    app = module.createNestApplication();
    app.useGlobalInterceptors(new ResponseInterceptor());
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
  });

  beforeEach(() => {
    accounts.clear();
    statements = [];
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await app?.close();
  });

  const post = (route: string, body: object, authorization = adminToken) =>
    request(app.getHttpServer())
      .post(path + route)
      .auth(authorization, { type: 'bearer' })
      .send(body);

  const get = (route: string) =>
    request(app.getHttpServer())
      .get(path + route)
      .auth(adminToken, { type: 'bearer' });

  const cash = (account_name: string, opening_balance = 0) => ({
    provider_type: 'CASH',
    account_name,
    opening_balance,
  });

  const wallet = (
    account_number: string,
    provider_type = 'BKASH',
    opening_balance = 0,
  ) => ({
    provider_type,
    account_name: provider_type === 'NAGAD' ? 'Nagad' : 'bKash',
    account_number,
    account_holder_name: 'Fixture Holder',
    opening_balance,
  });

  it('creates two Cash accounts with separate references and an opening credit only for the funded account', async () => {
    const office = (await post('', cash(' Office Cash ', 120.5)).expect(201))
      .body.data as AdminAccount;
    const hub = (await post('', cash('Hub Cash')).expect(201)).body
      .data as AdminAccount;
    expect(office).toMatchObject({
      account_name: 'Office Cash',
      account_holder_name: '',
      current_balance: 120.5,
    });
    expect(office.account_number).toMatch(/^CASH-[a-f0-9-]+$/);
    expect(hub.account_number).toMatch(/^CASH-[a-f0-9-]+$/);
    expect(hub.id).not.toBe(office.id);
    expect(hub.account_number).not.toBe(office.account_number);
    expect(statements).toMatchObject([
      {
        account_id: office.id,
        reference_type: 'OPENING_BALANCE',
        credit_amount: 120.5,
      },
    ]);
    expect(
      (await get('/' + hub.id + '/statements').expect(200)).body.data.items,
    ).toEqual([]);
    expect(commit).toHaveBeenCalledTimes(2);
  });

  it('creates two same-provider wallets and rejects equivalent and cross-provider duplicates', async () => {
    const first = (await post('', wallet('+880 1700-000001')).expect(201)).body
      .data as AdminAccount;
    const second = (await post('', wallet('01700000002')).expect(201)).body
      .data as AdminAccount;
    expect(first.account_number).toBe('01700000001');
    expect(second.id).not.toBe(first.id);
    await post('', wallet('008801700000001')).expect(409);
    await post('', wallet('01700000001', 'NAGAD')).expect(409);
    accounts.set(first.id, { ...first, account_number: '+880 (1700) 000001' });
    await post('', wallet('01700000001')).expect(409);
    expect(accounts.size).toBe(2);
    expect(statements).toEqual([]);
  });

  it('validates the account type, required details, wallet number and money scale', async () => {
    await post('', { ...cash('Invalid'), provider_type: 'ROCKET' }).expect(400);
    await post('', cash('No negative balance', -1)).expect(400);
    await post('', cash('Too precise', 1.001)).expect(400);
    await post('', wallet('1234')).expect(400);
    await post('', {
      ...wallet('01700000003'),
      account_holder_name: '',
    }).expect(400);
    await post('', {
      ...cash('Missing bank details'),
      provider_type: 'BANK',
    }).expect(400);
    await post('', cash('No writes'), token(UserRole.HUB_MANAGER)).expect(403);
    expect(accounts.size).toBe(0);
  });

  it('returns a conflict and rolls back when the unique index rejects a concurrent create', async () => {
    managerSave.mockRejectedValueOnce(
      new QueryFailedError(
        'INSERT',
        [],
        Object.assign(new Error('duplicate'), { code: '23505' }),
      ),
    );
    await post('', wallet('01700000001', 'BKASH', 18)).expect(409);
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
    expect(statements).toEqual([]);
  });

  it('keeps the opening credit atomic with account creation', async () => {
    managerSave
      .mockResolvedValueOnce({ id: 'new-account' } as AdminAccount)
      .mockRejectedValueOnce(new Error('statement write failed'));
    await post('', cash('Opening credit failure', 25)).expect(500);
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
  });

  it('uses account UUIDs for transfers and contains each statement to its own account', async () => {
    const bank = (
      await post('', {
        provider_type: 'BANK',
        account_name: 'Fixture Bank',
        account_holder_name: 'Holder',
        account_number: '0001234',
        opening_balance: 100,
      }).expect(201)
    ).body.data as AdminAccount;
    const cashAccount = (await post('', cash('Office Cash')).expect(201)).body
      .data as AdminAccount;
    const first = (
      await post('', wallet('01700000001', 'BKASH', 80)).expect(201)
    ).body.data as AdminAccount;
    const second = (await post('', wallet('01700000002')).expect(201)).body
      .data as AdminAccount;
    const move = (from: AdminAccount, to: AdminAccount, amount: number) =>
      post('/transfer', {
        from_account_id: from.id,
        to_account_id: to.id,
        amount,
      });

    expect(bank.account_number).toBe('0001234');
    const result = await move(bank, cashAccount, 20).expect(200);
    await move(first, second, 30).expect(200);
    expect(accounts.get(bank.id)?.current_balance).toBe(80);
    expect(accounts.get(cashAccount.id)?.current_balance).toBe(20);
    expect(accounts.get(first.id)?.current_balance).toBe(50);
    expect(accounts.get(second.id)?.current_balance).toBe(30);
    expect(
      statements.filter(
        (row) => row.reference_id === result.body.data.transaction_id,
      ),
    ).toMatchObject([
      { account_id: bank.id, debit_amount: 20 },
      { account_id: cashAccount.id, credit_amount: 20 },
    ]);
    expect(
      (await get('/' + second.id + '/statements').expect(200)).body.data.items,
    ).toMatchObject([
      { account_id: second.id, credit_amount: 30, balance_after: 30 },
    ]);

    await request(app.getHttpServer())
      .patch(path + '/' + second.id)
      .auth(adminToken, { type: 'bearer' })
      .send({ is_active: false, opening_balance: 9000 })
      .expect(200);
    await move(first, second, 10).expect(400);
    await move(first, first, 10).expect(400);
    expect(accounts.get(second.id)?.current_balance).toBe(30);
    expect(accounts.get(first.id)?.current_balance).toBe(50);
  });
});
