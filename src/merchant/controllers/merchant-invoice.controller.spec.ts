import { ForbiddenException, ValidationPipe } from '@nestjs/common';
import { UserRole } from '../../common/enums/user-role.enum';
import { ParcelStatus } from '../../parcels/entities/parcel.entity';
import { PaymentHistoryQueryDto } from '../dto/merchant-payment-dashboard.dto';
import { InvoiceStatus } from '../entities/merchant-invoice.entity';
import { InvoiceCalculationService } from '../services/invoice-calculation.service';
import { InvoicePdfService } from '../services/invoice-pdf.service';
import { MerchantInvoiceService } from '../services/merchant-invoice.service';
import { MerchantInvoiceController } from './merchant-invoice.controller';

describe('Merchant invoice list scope', () => {
  const getInvoices = jest.fn();
  const getMerchantPaymentHistory = jest.fn();
  const getAllInvoiceDetails = jest.fn();
  let controller: MerchantInvoiceController;

  beforeEach(() => {
    getInvoices.mockReset().mockResolvedValue({ invoices: [], total: 0 });
    getMerchantPaymentHistory.mockReset().mockResolvedValue({
      payments: [], pagination: { total: 1, page: 1, limit: 10, total_pages: 1 },
    });
    getAllInvoiceDetails.mockReset().mockResolvedValue({ invoice_details: [], total: 0 });
    controller = new MerchantInvoiceController(
      { getInvoices, getMerchantPaymentHistory, getAllInvoiceDetails } as unknown as MerchantInvoiceService,
      {} as InvoiceCalculationService,
      {} as InvoicePdfService,
    );
    jest.spyOn(controller as any, 'shouldUseMerchantMockData').mockReturnValue(false);
  });

  it('uses the signed-in Merchant profile and retains list filters and pagination', async () => {
    const invoice = { invoice_no: 'MI021226Z17S' };
    getInvoices.mockResolvedValueOnce({ invoices: [invoice], total: 23 });
    const query = { merchant_id: 'another-merchant', page: 2, limit: 10, invoice_status: InvoiceStatus.UNPAID };
    const result = await controller.getInvoices(query, {
      user: { role: UserRole.MERCHANT, userId: 'account', merchantId: 'merchant-profile' },
    });

    expect(getInvoices).toHaveBeenCalledWith({ ...query, merchant_id: 'merchant-profile' });
    expect(result.data).toEqual({
      invoices: [invoice],
      pagination: { total: 23, page: 2, limit: 10, totalPages: 3 },
    });
  });

  it('rejects a Merchant with no profile before calling the list service', async () => {
    await expect(controller.getInvoices({ merchant_id: 'another-merchant' }, {
      user: { role: UserRole.MERCHANT, userId: 'account' },
    })).rejects.toBeInstanceOf(ForbiddenException);
    expect(getInvoices).not.toHaveBeenCalled();
  });

  it('preserves the Admin merchant filter', async () => {
    const query = { merchant_id: 'requested-merchant', page: 1, limit: 10 };
    await controller.getInvoices(query, { user: { role: UserRole.ADMIN, userId: 'admin' } });
    expect(getInvoices).toHaveBeenCalledWith(query);
  });

  it('includes date and status in the demo response as well', async () => {
    jest.spyOn(controller as any, 'shouldUseMerchantMockData').mockReturnValueOnce(true);

    const result = await controller.getInvoices({ invoice_status: InvoiceStatus.PAID }, {
      user: { role: UserRole.MERCHANT, userId: 'account' },
    });

    expect(result.data.invoices).toEqual([
      expect.objectContaining({ created_at: expect.any(Date), status: InvoiceStatus.PAID }),
    ]);
  });

  it('accepts an invoice number and returns its parcel rows scoped to the merchant profile', async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    const query = await pipe.transform({
      page: '1', limit: '10', invoiceId: 'MI021226Z17S', status: 'PAID_RETURN',
      merchant_id: '00000000-0000-4000-8000-000000000000',
    }, { type: 'query', metatype: PaymentHistoryQueryDto });
    getAllInvoiceDetails.mockResolvedValueOnce({
      total: 11,
      invoice_details: [{
        invoice: { id: 'invoice', invoice_no: 'MI021226Z17S', invoice_date: new Date(), status: InvoiceStatus.PAID },
        parcel: { parcel_id: 'uuid', parcel_tx_id: 'MR171126ZZQP', order_status: ParcelStatus.PAID_RETURN, invoice_type: 'RETURN' },
        customer: { name: 'Test customer', phone: '01000000000' },
        store: { store_name: 'Test store' },
        financial: {
          collectable_amount: 1000, collected_amount: 100, delivery_fee: 80,
          cod_fee: 10, weight_charge: 0, total_fee: 90, return_charge: 70,
          delivery_charge_applicable: false,
        },
      }],
    });

    const result = await controller.getMerchantPaymentHistory(query, {
      user: { role: UserRole.MERCHANT, userId: 'account', merchantId: 'merchant-profile' },
    });

    expect(getAllInvoiceDetails).toHaveBeenCalledWith(expect.objectContaining({
      merchant_id: 'merchant-profile', invoiceId: 'MI021226Z17S', order_status: ParcelStatus.PAID_RETURN, page: 1, limit: 10,
    }));
    expect(result.data.payment_history).toEqual([expect.objectContaining({
      invoice_no: 'MI021226Z17S', parcel_id: 'MR171126ZZQP', invoice_status: InvoiceStatus.PAID, payable_amount: 30,
    })]);
    expect(result.data.pagination).toEqual({ total: 11, page: 1, limit: 10, totalPages: 2, total_pages: 2 });
    expect(result.data.payments_pagination.total).toBe(1);
  });

  it('rejects payment history when the signed-in Merchant has no profile', async () => {
    await expect(controller.getMerchantPaymentHistory({ invoiceId: 'MI021226Z17S' }, {
      user: { role: UserRole.MERCHANT, userId: 'account' },
    })).rejects.toBeInstanceOf(ForbiddenException);
    expect(getAllInvoiceDetails).not.toHaveBeenCalled();
    expect(getMerchantPaymentHistory).not.toHaveBeenCalled();
  });
});

describe('Merchant invoice eligible parcel dates', () => {
  it('returns receipt and update dates with a destination receipt fallback', async () => {
    const receivedAt = new Date('2026-12-11T09:30:00.000Z');
    const destinationReceipt = new Date('2026-12-12T09:30:00.000Z');
    const updatedAt = new Date('2026-12-13T09:30:00.000Z');
    const getEligibleParcels = jest.fn().mockResolvedValue([
      {
        id: 'original',
        received_at: receivedAt,
        received_at_destination_hub: destinationReceipt,
        updated_at: updatedAt,
      },
      {
        id: 'linked-return',
        received_at: null,
        received_at_destination_hub: destinationReceipt,
        updated_at: updatedAt,
      },
      { id: 'older-parcel' },
    ]);
    const controller = new MerchantInvoiceController(
      { getEligibleParcels } as unknown as MerchantInvoiceService,
      new InvoiceCalculationService(),
      {} as InvoicePdfService,
    );

    const result = await controller.getEligibleParcels('merchant-id', {
      user: { role: UserRole.ADMIN },
    });

    expect(getEligibleParcels).toHaveBeenCalledWith('merchant-id');
    expect(result.data?.eligible_parcels).toEqual([
      expect.objectContaining({
        parcel_id: 'original',
        received_at: receivedAt,
        updated_at: updatedAt,
      }),
      expect.objectContaining({
        parcel_id: 'linked-return',
        received_at: destinationReceipt,
        updated_at: updatedAt,
      }),
      expect.objectContaining({
        parcel_id: 'older-parcel',
        received_at: null,
        updated_at: null,
      }),
    ]);
  });
});
