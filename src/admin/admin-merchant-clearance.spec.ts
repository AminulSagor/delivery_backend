import { ParcelStatus } from '../parcels/entities/parcel.entity';
import { InvoiceCalculationService } from '../merchant/services/invoice-calculation.service';
import { AdminService } from './admin.service';

describe('AdminService merchant clearance', () => {
  const setup = (parcels: Record<string, unknown>[]) => {
    const query = {
      andWhere: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue(parcels),
    };
    const invoiceEligibleParcels = jest.fn().mockReturnValue(query);
    const service = Object.create(AdminService.prototype) as AdminService;
    Object.assign(service, {
      merchantInvoiceService: { invoiceEligibleParcels },
      invoiceCalculationService: new InvoiceCalculationService(),
      merchantRepository: {
        find: jest.fn().mockResolvedValue([
          {
            id: 'merchant-1',
            user: { full_name: 'Merchant One', phone: '01700000000' },
          },
        ]),
      },
    });
    return { service, query, invoiceEligibleParcels };
  };

  it('lists only parcels that are ready to be invoiced', async () => {
    const { service, query, invoiceEligibleParcels } = setup([]);

    const result = await service.getMerchantClearanceList({
      merchantId: 'merchant-1',
    });

    expect(invoiceEligibleParcels).toHaveBeenCalledTimes(1);
    expect(query.andWhere).toHaveBeenCalledWith(
      'parcel.merchant_id = :merchantId',
      { merchantId: 'merchant-1' },
    );
    expect(result).toMatchObject({ merchants: [], total: 0 });
  });

  it('classifies outcomes and totals them like the invoice', async () => {
    const parcel = (status: ParcelStatus, values = {}) => ({
      merchant_id: 'merchant-1',
      status,
      cod_amount: '500.00',
      cod_collected_amount: '0.00',
      total_charge: '70.00',
      return_charge: '0.00',
      delivery_charge_applicable: false,
      return_charge_applicable: true,
      ...values,
    });
    const delivered = { delivery_charge_applicable: true };
    const { service } = setup([
      parcel(ParcelStatus.DELIVERED, {
        ...delivered,
        cod_collected_amount: '500.00',
      }),
      parcel(ParcelStatus.PARTIAL_DELIVERY, {
        ...delivered,
        cod_collected_amount: '200.00',
      }),
      parcel(ParcelStatus.EXCHANGE, delivered),
      parcel(ParcelStatus.RETURNED, { return_charge: '50.00' }),
      parcel(ParcelStatus.PAID_RETURN, { cod_collected_amount: '60.00' }),
      parcel(ParcelStatus.RETURNED_TO_HUB),
      parcel(ParcelStatus.RETURN_TO_MERCHANT),
    ]);

    const result = await service.getMerchantClearanceList({});

    const totals = {
      total_parcels: 7,
      total_delivered: 3,
      total_returned: 4,
      total_collected_amount: 760,
      total_delivery_charge: 210,
      total_return_charge: 50,
      total_due_amount: 500,
    };
    expect(result.merchants[0]).toMatchObject(totals);
    expect(result.summary).toEqual(totals);
  });
});
