import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as ExcelJS from 'exceljs';
import { sign } from 'jsonwebtoken';
import { FindManyOptions, FindOneOptions } from 'typeorm';
import { UserRole } from '../../common/enums/user-role.enum';
import { Parcel } from '../../parcels/entities/parcel.entity';
import { MerchantInvoice } from '../entities/merchant-invoice.entity';
import { InvoiceCalculationService } from '../services/invoice-calculation.service';
import { InvoicePdfService } from '../services/invoice-pdf.service';
import { MerchantInvoiceService } from '../services/merchant-invoice.service';
import { MerchantInvoiceController } from './merchant-invoice.controller';

describe('Admin invoice parcel Excel download', () => {
  const secret = 'isolated-invoice-export-test';
  const invoiceId = '00000000-0000-4000-8000-000000000001';
  const otherInvoiceId = '00000000-0000-4000-8000-000000000002';
  const invoiceNo = 'MI-FIXTURE/001';
  const mime =
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const parcel = {
    invoice_id: invoiceId,
    tracking_number: 'TRACK-FIXTURE',
    customer_name: '=SUM(1,2)',
    customer_phone: '01700000001',
    customer_address: 'পরীক্ষার ঠিকানা, ঢাকা',
    cod_amount: 1000,
    cod_collected_amount: 1000,
    delivery_charge: 70,
    cod_charge: 12.5,
    weight_charge: 5,
    total_charge: 80,
    delivery_charge_applicable: true,
    return_charge: 35,
    return_charge_applicable: false,
  };
  const rows = [
    { ...parcel, parcel_tx_id: 'PARCEL-1' },
    {
      ...parcel,
      parcel_tx_id: null,
      tracking_number: 'TRACK-RETURN',
      cod_collected_amount: 0,
      delivery_charge_applicable: false,
      return_charge_applicable: true,
    },
    ...Array.from({ length: 11 }, (_, index) => ({
      ...parcel,
      parcel_tx_id: `PARCEL-${index + 3}`,
    })),
    { ...parcel, invoice_id: otherInvoiceId, parcel_tx_id: 'OTHER-INVOICE' },
  ];
  const findParcels = jest.fn(async (options: FindManyOptions<Parcel>) =>
    rows.filter((row) => row.invoice_id === options.where?.['invoice_id']),
  );
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const calculation = new InvoiceCalculationService();
    const service = Object.assign(
      Object.create(MerchantInvoiceService.prototype),
      {
        merchantInvoiceRepository: {
          findOne: async (options: FindOneOptions<MerchantInvoice>) =>
            options.where?.['id'] === invoiceId
              ? { id: invoiceId, invoice_no: invoiceNo }
              : null,
        },
        parcelRepository: { find: findParcels },
        invoiceCalculationService: calculation,
      },
    ) as MerchantInvoiceService;
    const module = await Test.createTestingModule({
      controllers: [MerchantInvoiceController],
      providers: [
        { provide: ConfigService, useValue: { get: () => secret } },
        { provide: MerchantInvoiceService, useValue: service },
        { provide: InvoiceCalculationService, useValue: calculation },
        { provide: InvoicePdfService, useValue: {} },
      ],
    }).compile();

    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  beforeEach(() => findParcels.mockClear());
  afterAll(async () => app?.close());

  function download(id: string, role?: UserRole) {
    return fetch(`${baseUrl}/merchant-invoices/${id}/export`, {
      headers: role
        ? {
            Authorization: `Bearer ${sign({ role, userId: 'fixture-user' }, secret)}`,
          }
        : {},
    });
  }

  it('downloads every parcel on the invoice with billed charges and text identifiers', async () => {
    const response = await download(invoiceId, UserRole.ADMIN);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(mime);
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="meghswar-invoice-MI-FIXTURE-001.xlsx"',
    );
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(findParcels).toHaveBeenCalledWith({
      where: { invoice_id: invoiceId },
      order: { created_at: 'ASC', id: 'ASC' },
    });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await response.arrayBuffer());
    const sheet = workbook.getWorksheet('Invoice Parcels')!;
    expect(sheet.rowCount).toBe(14);
    expect((sheet.getRow(1).values as unknown[]).slice(1)).toEqual([
      'Parcel ID',
      'Customer Name',
      'Phone Number',
      'Address',
      'Collectable Amount',
      'Collected Amount',
      'Delivery Charge',
      'COD Charge',
      'Weight Charge',
      'Return Charge',
      'Discount',
      'Total Charge',
      'Payable Amount',
    ]);
    expect((sheet.getRow(2).values as unknown[]).slice(1)).toEqual([
      'PARCEL-1',
      parcel.customer_name,
      parcel.customer_phone,
      parcel.customer_address,
      1000,
      1000,
      70,
      12.5,
      5,
      0,
      7.5,
      80,
      920,
    ]);
    expect(sheet.getCell('A3').value).toBe('TRACK-RETURN');
    expect((sheet.getRow(3).values as unknown[]).slice(7)).toEqual([
      0, 0, 0, 35, 0, 35, -35,
    ]);
    expect(sheet.getCell('A14').value).toBe('PARCEL-13');
  });

  it.each([
    [undefined, 401],
    [UserRole.MERCHANT, 403],
    [UserRole.HUB_MANAGER, 403],
  ])('rejects access for %s', async (role, status) => {
    const response = await download(invoiceId, role);
    expect(response.status).toBe(status);
    await response.arrayBuffer();
    expect(findParcels).not.toHaveBeenCalled();
  });

  it('returns 404 for a missing invoice and rejects invalid UUIDs', async () => {
    const missing = await download(otherInvoiceId, UserRole.ADMIN);
    expect(missing.status).toBe(404);
    await missing.arrayBuffer();
    const invalid = await download('not-an-invoice-uuid', UserRole.ADMIN);
    expect(invalid.status).toBe(400);
    await invalid.arrayBuffer();
    expect(findParcels).not.toHaveBeenCalled();
  });
});
