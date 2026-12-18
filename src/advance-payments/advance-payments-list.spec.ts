import { Repository } from 'typeorm';
import { MerchantFinanceService } from '../merchant-finance/merchant-finance.service';
import { Store } from '../stores/entities/store.entity';
import { AdvancePaymentsService } from './advance-payments.service';
import { GetAdvancePaymentsQueryDto } from './dto/get-advance-payments.dto';
import {
  AdvancePayment,
  AdvancePaymentStatus,
} from './entities/advance-payment.entity';

function setupInvoiceList() {
  const subQuery = {
    select: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getQuery: jest.fn().mockReturnValue('(SELECT 1 FROM stores WHERE ...)'),
  };
  const invoice = {
    id: 'payment-1',
    invoice_id: 'ADV-001',
    merchant: { user: { full_name: 'River Traders', phone: '01700000001' } },
    total_parcels: 7,
    net_amount_paid: '1250.50',
    status: AdvancePaymentStatus.PAID,
    is_paid: true,
  };
  const query = {
    leftJoinAndSelect: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    subQuery: jest.fn().mockReturnValue(subQuery),
    orderBy: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getManyAndCount: jest.fn().mockResolvedValue([[invoice], 15]),
  };
  const service = new AdvancePaymentsService(
    {
      createQueryBuilder: () => query,
    } as unknown as Repository<AdvancePayment>,
    {} as never,
    {} as never,
    {} as never,
    {} as MerchantFinanceService,
  );
  return { query, subQuery, service };
}

describe('Advance payment invoice list search', () => {
  it('adds grouped Admin merchant and invoice filters before paginating and returns persisted values', async () => {
    const { query, subQuery, service } = setupInvoiceList();
    const result = await service.findAll({
      search: ' River ',
      page: 2,
      limit: 10,
    });

    expect(query.andWhere).toHaveBeenCalledWith(
      '(ap.invoice_id ILIKE :search OR user.full_name ILIKE :search OR user.phone ILIKE :search OR EXISTS (SELECT 1 FROM stores WHERE ...))',
      { search: '%River%' },
    );
    expect(subQuery.from).toHaveBeenCalledWith(Store, 'search_store');
    expect(subQuery.where).toHaveBeenCalledWith(
      'search_store.merchant_id = ap.merchant_id',
    );
    expect(subQuery.andWhere).toHaveBeenCalledWith(
      'search_store.business_name ILIKE :search',
    );
    expect(query.andWhere.mock.invocationCallOrder[0]).toBeLessThan(
      query.skip.mock.invocationCallOrder[0],
    );
    expect(query.skip).toHaveBeenCalledWith(10);
    expect(query.take).toHaveBeenCalledWith(10);
    expect(result.pagination).toMatchObject({
      page: 2,
      limit: 10,
      total: 15,
      totalPages: 2,
    });
    expect(result.items[0]).toMatchObject({
      merchant_name: 'River Traders',
      merchant_phone: '01700000001',
      total_parcels: 7,
      net_amount: 1250.5,
      status: AdvancePaymentStatus.PAID,
      is_paid: true,
    });
  });

  it('treats wildcard characters as literal in the Admin search and skips blank search', async () => {
    const { query, service } = setupInvoiceList();
    await service.findAll({ search: '   ' });
    expect(query.andWhere).not.toHaveBeenCalled();
    await service.findAll({ search: '100%_Store' });
    expect(query.andWhere).toHaveBeenCalledWith(expect.any(String), {
      search: '%100\\%\\_Store%',
    });
  });

  it('keeps a Merchant search scoped to its own invoices and invoice number', async () => {
    const { query, service } = setupInvoiceList();
    const filters: GetAdvancePaymentsQueryDto = {
      merchant_id: 'other',
      search: 'ADV-001',
    };
    await service.findAll(filters, 'own-merchant');

    expect(query.andWhere.mock.calls).toEqual([
      ['ap.merchant_id = :mid', { mid: 'own-merchant' }],
      ['ap.invoice_id ILIKE :search', { search: '%ADV-001%' }],
    ]);
    expect(query.subQuery).not.toHaveBeenCalled();
  });
});
