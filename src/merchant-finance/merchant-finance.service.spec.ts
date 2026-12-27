import { MerchantFinanceService } from './merchant-finance.service';
import { MerchantFinance } from './entities/merchant-finance.entity';

describe('MerchantFinanceService.getAvailableBalance', () => {
  const balanceFor = (
    collected: string,
    finance: { current_balance: string; hold_amount: string },
  ) => {
    const query: Record<string, jest.Mock> = {};
    for (const method of ['where', 'andWhere', 'select']) {
      query[method] = jest.fn(() => query);
    }
    query.getRawOne = jest.fn().mockResolvedValue({ total: collected });
    const service = Object.create(
      MerchantFinanceService.prototype,
    ) as MerchantFinanceService;
    Object.assign(service, {
      getOrCreateFinance: jest.fn().mockResolvedValue(finance),
      merchantRepository: {
        findOne: jest.fn().mockResolvedValue({ id: 'profile-1' }),
      },
      parcelRepository: { createQueryBuilder: jest.fn(() => query) },
    });
    return service.getAvailableBalance('merchant-user-1');
  };

  it('subtracts held funds and returns a money-rounded value', async () => {
    await expect(
      balanceFor('0', { current_balance: '1000.556', hold_amount: '125.111' }),
    ).resolves.toBe(875.45);
  });

  it('adds collected parcel money and subtracts advances and held funds', async () => {
    await expect(
      balanceFor('1930.00', { current_balance: '-500.00', hold_amount: '100.00' }),
    ).resolves.toBe(1330);
  });

  it('returns zero when advances and held funds exceed the balance', async () => {
    await expect(
      balanceFor('50.00', { current_balance: '-100.00', hold_amount: '75.00' }),
    ).resolves.toBe(0);
  });
});

describe('MerchantFinanceService.syncInvoiceBalances', () => {
  it('rebuilds balance buckets from invoice and parcel records under the correct IDs', async () => {
    const invoiceQuery = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      setParameters: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ invoiced: '82.75', processing: '12.50' }),
    };
    const parcelQuery = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ total: '21.40' }),
    };
    const insert = {
      insert: jest.fn().mockReturnThis(),
      into: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      orIgnore: jest.fn().mockReturnThis(),
      execute: jest.fn(),
    };
    const manager = {
      createQueryBuilder: jest.fn().mockReturnValueOnce(insert).mockReturnValueOnce(invoiceQuery),
      getRepository: () => ({ createQueryBuilder: () => parcelQuery }),
      findOneOrFail: jest.fn().mockResolvedValue({ pending_balance: '0.00', current_balance: '-50.00' }),
      save: jest.fn(async (_entity, row) => row),
    };
    const service = Object.create(MerchantFinanceService.prototype) as MerchantFinanceService;

    await expect(service.syncInvoiceBalances('merchant-profile', 'merchant-user', manager as never))
      .resolves.toMatchObject({
        pending_balance: 21.4, invoiced_balance: 82.75, processing_balance: 12.5, current_balance: '-50.00',
      });
    expect(manager.findOneOrFail).toHaveBeenCalledWith(MerchantFinance, {
      where: { merchant_id: 'merchant-user' }, lock: { mode: 'pessimistic_write' },
    });
    expect(invoiceQuery.where).toHaveBeenCalledWith('invoice.merchant_id = :merchantId', { merchantId: 'merchant-profile' });
    expect(parcelQuery.andWhere).toHaveBeenCalledWith('parcel.invoice_id IS NULL');
  });
});

describe('MerchantFinanceService.getMerchantFinancialStatement', () => {
  const setup = (merchant: { id: string } | null) => {
    const query: Record<string, jest.Mock> = {};
    for (const method of ['where', 'andWhere', 'select', 'addSelect', 'setParameters']) {
      query[method] = jest.fn(() => query);
    }
    query.getRawOne = jest.fn().mockResolvedValue({
      lifetime: '2930.00',
      pending: '1930.00',
      this_month: '1930.00',
      total: '1930.00',
    });
    const invoiceRepository = {
      findOne: jest.fn().mockResolvedValue({
        payable_amount: '1000.00',
        paid_at: new Date('2026-11-05T00:00:00.000Z'),
      }),
    };
    const service = Object.create(
      MerchantFinanceService.prototype,
    ) as MerchantFinanceService;
    Object.assign(service, {
      getOrCreateFinance: jest
        .fn()
        .mockResolvedValue({ current_balance: '0.00', hold_amount: '0.00' }),
      merchantRepository: { findOne: jest.fn().mockResolvedValue(merchant) },
      parcelRepository: { createQueryBuilder: jest.fn(() => query) },
      invoiceRepository,
    });
    return { service, query, invoiceRepository };
  };

  it('totals the parcels and invoices stored under the merchant profile ID', async () => {
    const { service, query, invoiceRepository } = setup({ id: 'profile-1' });

    const statement = await service.getMerchantFinancialStatement('user-1');

    expect(query.andWhere).toHaveBeenCalledWith(
      'parcel.merchant_id = :merchantProfileId',
      { merchantProfileId: 'profile-1' },
    );
    expect(invoiceRepository.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ merchant_id: 'profile-1' }),
      }),
    );
    expect(statement.merchant_available_balance.total).toBe(1930);
    expect(statement.pending_payment.total).toBe(1930);
    expect(statement.earning_this_month.total).toBe(1930);
    expect(statement.lifetime_earning.total).toBe(2930);
    expect(statement.last_payout.total).toBe(1000);
  });

  it('returns zero totals when the user has no merchant profile', async () => {
    const { service, query, invoiceRepository } = setup(null);

    const statement = await service.getMerchantFinancialStatement('user-1');

    expect(statement.pending_payment.total).toBe(0);
    expect(statement.lifetime_earning.total).toBe(0);
    expect(statement.last_payout).toEqual({ total: 0, last_payout: null });
    expect(query.getRawOne).not.toHaveBeenCalled();
    expect(invoiceRepository.findOne).not.toHaveBeenCalled();
  });

  it('totals paid invoices by payment date', async () => {
    const query: any = {};
    for (const method of ['select', 'where', 'andWhere'])
      query[method] = jest.fn(() => query);
    query.getRawOne = jest.fn().mockResolvedValue({ total: '2430.50' });
    const service = Object.create(
      MerchantFinanceService.prototype,
    ) as MerchantFinanceService;
    Object.assign(service, {
      invoiceRepository: { createQueryBuilder: () => query },
    });
    const start = new Date('2026-11-01');
    const end = new Date('2026-11-30');

    await expect(service.getTotalPaidToMerchants(start, end)).resolves.toBe(
      2430.5,
    );
    expect(query.where).toHaveBeenCalledWith(
      'invoice.invoice_status = :status',
      { status: 'PAID' },
    );
    expect(query.andWhere).toHaveBeenCalledWith(
      'invoice.paid_at BETWEEN :start AND :end',
      { start, end },
    );
  });
});
