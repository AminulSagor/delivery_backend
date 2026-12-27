import * as ExcelJS from 'exceljs';
import { AdminAccount } from '../../admin/entities/admin-account.entity';
import { AdminAccountStatement } from '../../admin/entities/admin-account-statement.entity';
import { AccountProviderType } from '../../common/enums/account-type.enum';
import { PayoutMethodStatus } from '../../common/enums/payout-method-status.enum';
import { PayoutMethodType } from '../../common/enums/payout-method-type.enum';
import { Parcel, ParcelStatus } from '../../parcels/entities/parcel.entity';
import { InvoiceStatus } from '../entities/merchant-invoice.entity';
import { Merchant } from '../entities/merchant.entity';
import { InvoiceCalculationService } from './invoice-calculation.service';
import { MerchantInvoiceService } from './merchant-invoice.service';

function setup() {
  const account = { id: 'funds', is_active: true, current_balance: '100.00', account_number: '001234' };
  const merchant = { id: 'merchant', user_id: 'merchant-user', user: { full_name: 'Fixture Merchant' } };
  const payoutMethod = {
    merchant_id: merchant.id,
    status: PayoutMethodStatus.VERIFIED,
    method_type: PayoutMethodType.BANK_ACCOUNT,
    account_holder_name: 'Fixture Beneficiary',
    account_number: '00765432',
    routing_number: '012345678',
    bank_name: 'Fixture Bank',
  };
  const invoices = [
    { id: 'invoice-1', invoice_no: 'MI-1', invoice_status: InvoiceStatus.UNPAID, payable_amount: '12.25', merchant_id: merchant.id, merchant, payoutMethod },
    { id: 'invoice-2', invoice_no: 'MI-2', invoice_status: InvoiceStatus.PROCESSING, payable_amount: '6.50', merchant_id: merchant.id, merchant, payoutMethod },
  ];
  const query = {
    where: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    setLock: jest.fn().mockReturnThis(),
    getMany: jest.fn(async () => invoices),
  };
  const manager = {
    findOne: jest.fn(async () => account),
    findOneBy: jest.fn(async () => account),
    createQueryBuilder: jest.fn(() => query),
    find: jest.fn(async (entity) => entity === Merchant ? [merchant] : [{
      id: 'parcel-1', status: ParcelStatus.DELIVERED, cod_collected_amount: 12.25,
    }]),
    save: jest.fn(async (_entity, row) => row),
    update: jest.fn(),
    transaction: jest.fn(async (work) => work(manager)),
  };
  const finance = { recordInvoicePayment: jest.fn() };
  const service = Object.assign(Object.create(MerchantInvoiceService.prototype), {
    merchantInvoiceRepository: { manager, find: jest.fn(async () => invoices) },
    merchantFinanceService: finance,
    invoiceCalculationService: new InvoiceCalculationService(),
  }) as MerchantInvoiceService;
  const request = { account_id: account.id, invoice_ids: invoices.map(({ id }) => id) };
  return { account, invoices, manager, finance, query, payoutMethod, service, request };
}

describe('invoice payment accounts', () => {
  it('locks the funds and invoices, records exact debits, and credits the merchant user ledger', async () => {
    const { service, request, query, account, manager, invoices, finance } = setup();
    await service.markInvoicesAsPaid(request.invoice_ids, 'admin', request);
    expect(manager.transaction).toHaveBeenCalledTimes(1);
    expect(manager.findOne).toHaveBeenCalledWith(AdminAccount, {
      where: { id: account.id }, lock: { mode: 'pessimistic_write' },
    });
    expect(query.setLock).toHaveBeenCalledWith('pessimistic_write');
    expect(manager.save).toHaveBeenCalledWith(AdminAccountStatement, expect.objectContaining({
      reference_id: invoices[0].id, debit_amount: 12.25, balance_before: 100, balance_after: 87.75,
    }));
    expect(manager.save).toHaveBeenCalledWith(AdminAccountStatement, expect.objectContaining({
      reference_id: invoices[1].id, debit_amount: 6.5, balance_before: 87.75, balance_after: 81.25,
    }));
    expect(manager.save).toHaveBeenCalledWith(AdminAccount, expect.objectContaining({ current_balance: 81.25 }));
    expect(manager.update).toHaveBeenCalledWith(Parcel, 'parcel-1', expect.objectContaining({ paid_to_merchant: true }));
    expect(finance.recordInvoicePayment).toHaveBeenCalledWith(
      expect.objectContaining({ invoice_status: InvoiceStatus.PAID }),
      'merchant-user', 12.25, 'admin', manager,
    );
    await expect(service.markInvoicesAsPaid(request.invoice_ids, 'admin', request)).rejects.toThrow('already paid');
    expect(finance.recordInvoicePayment).toHaveBeenCalledTimes(2);
  });

  it('rejects an underfunded batch and a direct paid status update without writing balances', async () => {
    const { service, request, account, manager } = setup();
    account.current_balance = '18.74';
    await expect(service.markInvoicesAsPaid(request.invoice_ids, 'admin', request)).rejects.toThrow('Insufficient funds');
    await expect(service.updateInvoiceStatus(request.invoice_ids[0], InvoiceStatus.PAID)).rejects.toThrow('payment account');
    expect(manager.save).not.toHaveBeenCalled();
    expect(manager.update).not.toHaveBeenCalled();
  });

  it('writes only verified bank payout details into the EBL worksheet and preserves leading zeroes', async () => {
    const { service, request, manager, payoutMethod } = setup();
    const body = { ...request, batch_no: '001', transaction_type: 'CLIENT-CODE' };
    const payload = await service.exportEblInvoiceWorksheet(body);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Uint8Array.from(payload).buffer);
    const sheet = workbook.getWorksheet('Payments')!;
    expect(sheet.getRow(2).values).toEqual([
      undefined, '001234', 'MI-1', '001', 'Fixture Beneficiary', '00765432',
      'CLIENT-CODE', 'Fixture Bank', '012345678', 12.25, 'Invoice MI-1', 'Fixture Merchant',
    ]);
    expect(manager.findOneBy).toHaveBeenCalledWith(AdminAccount, {
      id: request.account_id, is_active: true, provider_type: AccountProviderType.BANK,
    });
    payoutMethod.status = PayoutMethodStatus.PENDING;
    await expect(service.exportEblInvoiceWorksheet(body)).rejects.toThrow('verified bank payout details');
    expect(manager.save).not.toHaveBeenCalled();
  });
});
