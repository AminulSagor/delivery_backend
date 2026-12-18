import { Parcel, ParcelStatus } from '../../parcels/entities/parcel.entity';
import { InvoiceStatus } from '../entities/merchant-invoice.entity';
import { InvoiceCalculationService } from './invoice-calculation.service';
import { MerchantInvoiceService } from './merchant-invoice.service';

describe('Merchant invoice eligibility and amounts', () => {
  it('keeps the original collection and fees when a zero-value return is included', () => {
    const service = new InvoiceCalculationService();
    const original = Object.assign(new Parcel(), {
      id: 'original',
      status: ParcelStatus.PAID_RETURN,
      merchant_order_id: '383208',
      cod_amount: 1640,
      cod_collected_amount: 100,
      delivery_charge_applicable: true,
      cod_charge: 16.4,
      total_charge: 86.4,
      return_charge_applicable: false,
    });
    const linkedReturn = Object.assign(new Parcel(), {
      id: 'linked-return',
      original_parcel_id: original.id,
      merchant_order_id: original.merchant_order_id,
      status: ParcelStatus.RETURN_TO_MERCHANT,
      is_return_parcel: true,
      cod_amount: 0,
      cod_collected_amount: 0,
      total_charge: 0,
      return_charge: 0,
    });

    const totals = service.calculateInvoiceTotals([original, linkedReturn]);

    expect(totals).toMatchObject({
      total_parcels: 2,
      paid_return_count: 1,
      returned_count: 1,
      total_cod_collected: 100,
      total_delivery_charges: 86.4,
      total_return_charges: 0,
    });
    expect(totals.payable_amount).toBeCloseTo(13.6);
    expect(totals.parcel_breakdowns[0].net_payable).toBeCloseTo(13.6);
    expect(totals.parcel_breakdowns[1]).toMatchObject({
      parcel_id: 'linked-return',
      merchant_order_id: '383208',
      is_return_parcel: true,
      net_payable: 0,
    });
  });

  it('rejects an ineligible selection under a row lock before generating the invoice', async () => {
    const service = Object.create(MerchantInvoiceService.prototype);
    const lockedQuery = {
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      setLock: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([{ id: 'eligible' }]),
    };
    const queryRunner = {
      connect: jest.fn(),
      startTransaction: jest.fn(),
      manager: { getRepository: jest.fn(), save: jest.fn(), update: jest.fn() },
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
    };
    service.invoiceEligibleParcels = jest.fn().mockReturnValue(lockedQuery);
    service.parcelRepository = { manager: { connection: { createQueryRunner: () => queryRunner } } };
    service.logger = { error: jest.fn() };

    await expect(service.generateInvoice({ parcel_ids: ['eligible', 'premature'] }))
      .rejects.toThrow('Parcels are no longer eligible for invoicing: premature');
    expect(lockedQuery.setLock).toHaveBeenCalledWith('pessimistic_write');
    expect(queryRunner.manager.save).not.toHaveBeenCalled();
    expect(queryRunner.manager.update).not.toHaveBeenCalled();
    expect(queryRunner.rollbackTransaction).toHaveBeenCalledTimes(1);
    expect(queryRunner.release).toHaveBeenCalledTimes(1);
  });
});

describe('Merchant invoice list fields', () => {
  it('returns the stored creation date and payment status for each invoice', async () => {
    const service = Object.create(MerchantInvoiceService.prototype);
    const createdAt = new Date('2026-12-01T21:16:00.000Z');
    const statuses = [InvoiceStatus.UNPAID, InvoiceStatus.PROCESSING, InvoiceStatus.PAID];
    const invoices = statuses.map((status) => ({
      id: `invoice-${status}`,
      invoice_status: status,
      created_at: new Date('2026-12-01T15:16:00.000Z'),
    }));
    const query = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getRawAndEntities: jest.fn().mockResolvedValue({
        entities: invoices,
        raw: invoices.map(({ id }) => ({ invoice_id: id, created_at_utc: createdAt })),
      }),
      getCount: jest.fn().mockResolvedValue(invoices.length),
    };
    service.merchantInvoiceRepository = { createQueryBuilder: jest.fn().mockReturnValue(query) };
    service.parcelRepository = { find: jest.fn().mockResolvedValue([]) };

    const result = await service.getInvoices({});

    expect(query.addSelect).toHaveBeenCalledWith("invoice.created_at AT TIME ZONE 'UTC'", 'created_at_utc');
    expect(result.invoices.map(({ created_at, status }) => ({ created_at, status })))
      .toEqual(statuses.map((status) => ({ created_at: createdAt, status })));
  });
});
