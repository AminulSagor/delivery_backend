import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Logger,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, IsNull, Not, Like } from 'typeorm';
import {
  MerchantInvoice,
  InvoiceStatus,
} from '../entities/merchant-invoice.entity';
import { Parcel, ParcelStatus } from '../../parcels/entities/parcel.entity';
import { UNPROCESSED_DELIVERY_OUTCOMES } from '../../parcels/parcel-return-statuses';
import { Merchant } from '../entities/merchant.entity';
import { User } from '../../users/entities/user.entity';
import { MerchantPayoutMethod } from '../entities/merchant-payout-method.entity';
import { FinancialStatus } from '../../common/enums/financial-status.enum';
import { PayoutMethodStatus } from '../../common/enums/payout-method-status.enum';
import { PayoutMethodType } from '../../common/enums/payout-method-type.enum';
import { InvoiceCalculationService } from './invoice-calculation.service';
import { GenerateInvoiceDto } from '../dto/generate-invoice.dto';
import { ExportEblInvoicesDto, PayInvoiceDto } from '../dto/pay-invoice.dto';
import { InvoiceQueryDto } from '../dto/invoice-query.dto';
import { MerchantFinanceService } from '../../merchant-finance/merchant-finance.service';
import * as ExcelJS from 'exceljs';
import { AdminAccount } from '../../admin/entities/admin-account.entity';
import { AdminAccountStatement } from '../../admin/entities/admin-account-statement.entity';
import { AccountProviderType, AccountReferenceType, AccountTransactionType } from '../../common/enums/account-type.enum';

const invoiceReferenceCondition =
  '(invoice.id::text = LOWER(:invoiceId) OR UPPER(invoice.invoice_no) = UPPER(:invoiceId))';

@Injectable()
export class MerchantInvoiceService {
  private readonly logger = new Logger(MerchantInvoiceService.name);

  constructor(
    @InjectRepository(MerchantInvoice)
    private merchantInvoiceRepository: Repository<MerchantInvoice>,
    @InjectRepository(Parcel)
    private parcelRepository: Repository<Parcel>,
    @InjectRepository(Merchant)
    private merchantRepository: Repository<Merchant>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(MerchantPayoutMethod)
    private payoutMethodRepository: Repository<MerchantPayoutMethod>,
    private invoiceCalculationService: InvoiceCalculationService,
    @Inject(forwardRef(() => MerchantFinanceService))
    private merchantFinanceService: MerchantFinanceService,
  ) {}

  /**
   * Parcels ready to be invoiced: cash confirmed by the hub, processed, and not
   * yet on an invoice. The admin clearance list uses the same rule.
   */
  invoiceEligibleParcels(repository = this.parcelRepository) {
    const query = repository.createQueryBuilder('parcel');
    const linkedReturn = query.subQuery()
      .select('1')
      .from(Parcel, 'linked_return')
      .where('linked_return.original_parcel_id = parcel.id')
      .andWhere('linked_return.is_return_parcel = true')
      .getQuery();

    return query
      .where('parcel.invoice_id IS NULL')
      .andWhere('parcel.paid_to_merchant = false')
      .andWhere('parcel.financial_status = :financialStatus')
      .andWhere(`(
        (parcel.is_return_parcel = false AND parcel.cod_cleared_at IS NOT NULL AND (
          parcel.status = :delivered OR
          (parcel.status IN (:...returnSourceStatuses) AND EXISTS ${linkedReturn})
        )) OR (
          parcel.is_return_parcel = true AND parcel.original_parcel_id IS NOT NULL
          AND parcel.status = :handedOver AND parcel.completed_at IS NOT NULL
        )
      )`, {
        financialStatus: FinancialStatus.PENDING,
        delivered: ParcelStatus.DELIVERED,
        // Retain historical original rows that were marked Return to Merchant.
        returnSourceStatuses: [...UNPROCESSED_DELIVERY_OUTCOMES, ParcelStatus.RETURNED_TO_HUB, ParcelStatus.RETURN_TO_MERCHANT],
        handedOver: ParcelStatus.RETURN_TO_MERCHANT,
      });
  }

  async getEligibleParcels(merchantId: string): Promise<Parcel[]> {
    return this.invoiceEligibleParcels()
      .andWhere('parcel.merchant_id = :merchantId', { merchantId })
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverageArea')
      .leftJoinAndSelect('parcel.currentHub', 'currentHub')
      .leftJoinAndSelect('parcel.merchant', 'merchant')
      .leftJoinAndSelect('merchant.user', 'merchantUser')
      .orderBy('parcel.delivered_at', 'DESC', 'NULLS LAST')
      .addOrderBy('parcel.id', 'ASC')
      .getMany();
  }

  /**
   * Get comprehensive merchant invoice summary with merchant info
   */
  async getMerchantInvoiceSummary(userId: string): Promise<any> {
    // Get user info
    const user = await this.userRepository.findOne({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Get merchant profile
    const merchant = await this.merchantRepository.findOne({
      where: { user_id: userId },
    });

    // Terminal statuses for counting
    const deliveredStatuses = [
      ParcelStatus.DELIVERED,
      ParcelStatus.PARTIAL_DELIVERY,
      ParcelStatus.EXCHANGE,
    ];

    const returnedStatuses = [
      ParcelStatus.RETURNED,
      ParcelStatus.PAID_RETURN,
      ParcelStatus.RETURNED_TO_HUB,
      ParcelStatus.RETURN_TO_MERCHANT,
    ];

    // Count total parcels by merchant
    const totalParcels = await this.parcelRepository.count({
      where: { merchant_id: userId },
    });

    // Count delivered parcels
    const deliveredParcels = await this.parcelRepository.count({
      where: {
        merchant_id: userId,
        status: In(deliveredStatuses),
      },
    });

    // Count returned parcels
    const returnedParcels = await this.parcelRepository.count({
      where: {
        merchant_id: userId,
        status: In(returnedStatuses),
      },
    });

    // Count pending parcels (in transit)
    const pendingParcels = totalParcels - deliveredParcels - returnedParcels;

    // Get all invoices for this merchant
    const invoices = await this.merchantInvoiceRepository.find({
      where: { merchant_id: userId },
    });

    const totalInvoices = invoices.length;
    const paidInvoices = invoices.filter(
      (inv) => inv.invoice_status === InvoiceStatus.PAID,
    ).length;
    const unpaidInvoices = invoices.filter(
      (inv) => inv.invoice_status === InvoiceStatus.UNPAID,
    ).length;
    const processingInvoices = invoices.filter(
      (inv) => inv.invoice_status === InvoiceStatus.PROCESSING,
    ).length;

    // Calculate total amounts
    const totalCodCollected = invoices.reduce(
      (sum, inv) => sum + Number(inv.total_cod_collected),
      0,
    );
    const totalDeliveryCharges = invoices.reduce(
      (sum, inv) => sum + Number(inv.total_delivery_charges),
      0,
    );
    const totalReturnCharges = invoices.reduce(
      (sum, inv) => sum + Number(inv.total_return_charges),
      0,
    );
    const totalPayable = invoices.reduce(
      (sum, inv) => sum + Number(inv.payable_amount),
      0,
    );
    const totalPaid = invoices
      .filter((inv) => inv.invoice_status === InvoiceStatus.PAID)
      .reduce((sum, inv) => sum + Number(inv.payable_amount), 0);
    const totalPending = totalPayable - totalPaid;

    // Get eligible parcels for new invoice
    const eligibleParcels = merchant ? await this.getEligibleParcels(merchant.id) : [];
    const eligibleBreakdowns = eligibleParcels.map((parcel) =>
      this.invoiceCalculationService.calculateParcelBreakdown(parcel),
    );

    return {
      // Merchant Info
      merchant: {
        id: merchant?.id || null,
        user_id: user.id,
        name: user.full_name,
        phone: user.phone,
        email: user.email,
        status: user.is_active ? 'ACTIVE' : 'INACTIVE',
        merchant_status: merchant?.status || 'N/A',
        address: {
          full_address: merchant?.full_address || null,
          thana: merchant?.thana || null,
          district: merchant?.district || null,
        },
        secondary_number: merchant?.secondary_number || null,
        created_at: user.created_at,
      },

      // Parcel Statistics
      parcel_stats: {
        total_parcels: totalParcels,
        delivered_parcels: deliveredParcels,
        returned_parcels: returnedParcels,
        pending_parcels: pendingParcels,
        delivery_rate:
          totalParcels > 0
            ? Math.round((deliveredParcels / totalParcels) * 100 * 100) / 100
            : 0,
        return_rate:
          totalParcels > 0
            ? Math.round((returnedParcels / totalParcels) * 100 * 100) / 100
            : 0,
      },

      // Invoice/Transaction Statistics
      transaction_stats: {
        total_invoices: totalInvoices,
        paid_invoices: paidInvoices,
        unpaid_invoices: unpaidInvoices,
        processing_invoices: processingInvoices,
      },

      // Financial Summary
      financial_summary: {
        total_cod_collected: totalCodCollected,
        total_delivery_charges: totalDeliveryCharges,
        total_return_charges: totalReturnCharges,
        total_payable: totalPayable,
        total_paid: totalPaid,
        total_pending: totalPending,
      },

      // Eligible Parcels for New Invoice
      eligible_for_invoice: {
        parcels: eligibleBreakdowns,
        count: eligibleBreakdowns.length,
        summary: {
          total_cod_collected: eligibleBreakdowns.reduce(
            (sum, p) => sum + p.cod_collected,
            0,
          ),
          total_delivery_charges: eligibleBreakdowns
            .filter((p) => p.delivery_charge_applicable)
            .reduce((sum, p) => sum + p.delivery_charge, 0),
          total_return_charges: eligibleBreakdowns
            .filter((p) => p.return_charge_applicable)
            .reduce((sum, p) => sum + p.return_charge, 0),
          estimated_payable: eligibleBreakdowns.reduce(
            (sum, p) => sum + p.net_payable,
            0,
          ),
        },
      },
    };
  }

  /**
   * Generate invoice number
   */
  private async generateInvoiceNumber(
    date: Date = new Date(),
    retryCount = 0,
  ): Promise<string> {
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const year = String(date.getFullYear()).slice(-2);
    const datePart = `${day}${month}${year}`;

    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let randomPart = '';
    for (let i = 0; i < 4; i++) {
      randomPart += chars.charAt(Math.floor(Math.random() * chars.length));
    }

    const invoiceNo = `MI${datePart}${randomPart}`;

    const existing = await this.merchantInvoiceRepository.findOne({
      where: { invoice_no: invoiceNo },
      select: ['id'],
    });

    if (existing) {
      if (retryCount >= 20) {
        throw new BadRequestException('Unable to generate unique invoice ID');
      }
      return this.generateInvoiceNumber(date, retryCount + 1);
    }

    return invoiceNo;
  }

  /**
   * Generate transaction ID
   */
  private async generateTransactionId(): Promise<string> {
    const timestamp = Date.now().toString(36).toUpperCase();
    const random = Math.random().toString(36).substring(2, 8).toUpperCase();
    return `TXN-${timestamp}-${random}`;
  }

  /**
   * Generate merchant invoice
   * Admin can pass only parcel_ids - merchant is auto-detected
   * All parcels must belong to the same merchant
   */
  async generateInvoice(
    dto: GenerateInvoiceDto,
  ): Promise<{ invoice: MerchantInvoice; breakdown: any }> {
    const parcelIds = [...new Set(dto.parcel_ids)];
    if (!parcelIds.length || parcelIds.length !== dto.parcel_ids.length) {
      throw new BadRequestException('Select one or more distinct parcels');
    }

    const queryRunner =
      this.parcelRepository.manager.connection.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const { manager } = queryRunner;
      const parcels = await this.invoiceEligibleParcels(manager.getRepository(Parcel))
        .andWhere('parcel.id IN (:...parcelIds)', { parcelIds })
        .orderBy('parcel.id', 'ASC')
        .setLock('pessimistic_write')
        .getMany();
      if (parcels.length !== parcelIds.length) {
        const foundIds = new Set(parcels.map((parcel) => parcel.id));
        const ineligibleIds = parcelIds.filter((id) => !foundIds.has(id));
        throw new BadRequestException(`Parcels are no longer eligible for invoicing: ${ineligibleIds.join(', ')}`);
      }

      const merchantId = parcels[0].merchant_id;
      if (!merchantId || parcels.some((parcel) => parcel.merchant_id !== merchantId)) {
        throw new BadRequestException('All parcels must belong to the same merchant');
      }
      if (dto.merchant_id && dto.merchant_id !== merchantId) {
        throw new BadRequestException('Provided merchant_id does not match the merchant of the selected parcels');
      }

      const merchantProfile = await manager.findOneBy(Merchant, { id: merchantId });
      if (!merchantProfile) throw new NotFoundException('Merchant not found');
      const defaultPayoutMethod = await manager.findOneBy(MerchantPayoutMethod, {
        merchant_id: merchantId,
        is_default: true,
        status: PayoutMethodStatus.VERIFIED,
      });
      const totals = this.invoiceCalculationService.calculateInvoiceTotals(parcels);

      // Generate invoice number and transaction ID
      const invoiceNo = await this.generateInvoiceNumber();
      const transactionId = await this.generateTransactionId();

      // Create invoice
      const invoice = queryRunner.manager.create(MerchantInvoice, {
        invoice_no: invoiceNo,
        transaction_id: transactionId,
        merchant_id: merchantId,
        merchant_profile_id: merchantProfile.id,
        payout_method_id: defaultPayoutMethod?.id || null,
        total_parcels: totals.total_parcels,
        delivered_count: totals.delivered_count,
        partial_delivery_count: totals.partial_delivery_count,
        returned_count: totals.returned_count,
        paid_return_count: totals.paid_return_count,
        total_cod_amount: totals.total_cod_amount,
        total_cod_collected: totals.total_cod_collected,
        total_delivery_charges: totals.total_delivery_charges,
        total_return_charges: totals.total_return_charges,
        payable_amount: totals.payable_amount,
        invoice_status: InvoiceStatus.UNPAID,
      });

      const savedInvoice = await queryRunner.manager.save(
        MerchantInvoice,
        invoice,
      );

      // Update parcels
      await queryRunner.manager.update(
        Parcel,
        { id: In(parcelIds) },
        {
          invoice_id: savedInvoice.id,
          financial_status: FinancialStatus.INVOICED,
        },
      );

      await this.merchantFinanceService.syncInvoiceBalances(
        merchantId, merchantProfile.user_id, manager,
      );
      await queryRunner.commitTransaction();

      this.logger.log(
        `Invoice ${invoiceNo} (${transactionId}) generated for merchant ${merchantId} with ${totals.total_parcels} parcels`,
      );

      return {
        invoice: savedInvoice,
        breakdown: totals,
      };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.logger.error(
        `Failed to generate invoice: ${error.message}`,
        error.stack,
      );
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Get invoice list
   */
  async getInvoices(
    query: InvoiceQueryDto,
  ): Promise<{ invoices: any[]; total: number }> {
    const {
      merchant_id,
      invoice_status,
      search,
      fromDate,
      toDate,
      page = 1,
      limit = 10,
    } = query;

    const queryBuilder = this.merchantInvoiceRepository
      .createQueryBuilder('invoice')
      .leftJoinAndSelect('invoice.merchant', 'merchant')
      .leftJoinAndSelect('merchant.user', 'user')
      .leftJoinAndSelect('invoice.payoutMethod', 'payoutMethod')
      .leftJoinAndSelect('invoice.paidByUser', 'paidByUser');

    if (merchant_id) {
      queryBuilder.andWhere('invoice.merchant_id = :merchant_id', {
        merchant_id,
      });
    }

    if (invoice_status) {
      queryBuilder.andWhere('invoice.invoice_status = :invoice_status', {
        invoice_status,
      });
    }

    if (search?.trim()) {
      queryBuilder.andWhere(
        '(invoice.invoice_no ILIKE :search OR "user".full_name ILIKE :search OR "user".phone ILIKE :search)',
        { search: '%' + search.trim() + '%' },
      );
    }

    if (fromDate) {
      queryBuilder.andWhere('invoice.created_at >= :fromDate', { fromDate });
    }

    if (toDate) {
      queryBuilder.andWhere('invoice.created_at <= :toDate', { toDate });
    }

    queryBuilder
      // The database stores this offset-free timestamp in UTC.
      .addSelect("invoice.created_at AT TIME ZONE 'UTC'", 'created_at_utc')
      .orderBy('invoice.created_at', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const { entities: invoices, raw } = await queryBuilder.getRawAndEntities<{
      invoice_id: string;
      created_at_utc: Date;
    }>();
    const total = await queryBuilder.getCount();
    const creationDates = new Map(raw.map((row) => [row.invoice_id, row.created_at_utc]));

    // Map and calculate payable amount for each invoice
    const mappedInvoices = await Promise.all(
      invoices.map(async (invoice) => {
        // Get amounts from invoice
        const collectableAmount = Number(invoice.total_cod_amount) || 0;
        const collectedAmount = Number(invoice.total_cod_collected) || 0;

        // Get parcels for this invoice to calculate detailed charges
        const parcels = await this.parcelRepository.find({
          where: { invoice_id: invoice.id },
        });

        // Calculate charges from parcels
        let deliveryCharge = 0;
        let codCharge = 0;
        let weightCharge = 0;
        let returnCharge = 0;
        let discount = 0;

        parcels.forEach((parcel) => {
          deliveryCharge += Number(parcel.delivery_charge) || 0;
          codCharge += Number(parcel.cod_charge) || 0;
          weightCharge += Number(parcel.weight_charge) || 0;
          returnCharge += parcel.return_charge_applicable
            ? Number(parcel.return_charge) || 0
            : 0;

          // Calculate discount (if total_charge is less than sum of individual charges)
          const calculatedTotal =
            (Number(parcel.delivery_charge) || 0) +
            (Number(parcel.cod_charge) || 0) +
            (Number(parcel.weight_charge) || 0);
          const totalCharge = Number(parcel.total_charge) || 0;
          if (calculatedTotal > totalCharge) {
            discount += calculatedTotal - totalCharge;
          }
        });

        // Total charges = delivery + cod + weight + return - discount
        const totalCharges =
          deliveryCharge + codCharge + weightCharge + returnCharge - discount;

        // Payable amount = Collected Amount - Total Charges
        const payableAmount = collectedAmount - totalCharges;

        // Format payment method
        let paymentMethod: any = null;
        if (invoice.payoutMethod) {
          paymentMethod = {
            id: invoice.payoutMethod.id,
            method_type: invoice.payoutMethod.method_type,
          };
        }

        return {
          invoice_id: invoice.id,
          invoice_no: invoice.invoice_no,
          created_at: creationDates.get(invoice.id),
          status: invoice.invoice_status,
          merchant_name: invoice.merchant?.user?.full_name || 'N/A',
          merchant_phone: invoice.merchant?.user?.phone || 'N/A',
          total_parcels: invoice.total_parcels,
          financial_breakdown: {
            collectable_amount: collectableAmount,
            collected_amount: collectedAmount,
            charges: {
              delivery_charge: deliveryCharge,
              cod_charge: codCharge,
              weight_charge: weightCharge,
              return_charge: returnCharge,
              discount: discount,
              total_charges: totalCharges,
            },
          },
          payable_amount: payableAmount,
          payment_method: paymentMethod,
        };
      }),
    );

    return { invoices: mappedInvoices, total };
  }

  /**
   * Get order-wise invoices (parcel rows linked to invoices)
   */
  async getOrderwiseInvoices(query: {
    merchant_id?: string;
    invoice_status?: InvoiceStatus;
    order_status?: ParcelStatus;
    from_date?: string;
    to_date?: string;
    search?: string;
    sort_by?: 'order_date' | 'receivable_amount';
    sort_order?: 'ASC' | 'DESC';
    page?: number;
    limit?: number;
  }): Promise<{ orders: any[]; total: number; summary: any }> {
    const {
      merchant_id,
      invoice_status,
      order_status,
      from_date,
      to_date,
      search,
      sort_by = 'order_date',
      sort_order = 'DESC',
      page = 1,
      limit = 10,
    } = query;

    const queryBuilder = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoin(MerchantInvoice, 'invoice', 'invoice.id = parcel.invoice_id')
      .leftJoin('parcel.store', 'store')
      .leftJoin('invoice.payoutMethod', 'payoutMethod')
      .where('parcel.invoice_id IS NOT NULL');

    if (merchant_id) {
      queryBuilder.andWhere('invoice.merchant_id = :merchant_id', {
        merchant_id,
      });
    }

    if (invoice_status) {
      queryBuilder.andWhere('invoice.invoice_status = :invoice_status', {
        invoice_status,
      });
    }

    if (order_status) {
      queryBuilder.andWhere('parcel.status = :order_status', {
        order_status,
      });
    }

    if (from_date) {
      queryBuilder.andWhere('parcel.created_at >= :from_date', { from_date });
    }

    if (to_date) {
      queryBuilder.andWhere('parcel.created_at <= :to_date', { to_date });
    }

    if (search) {
      queryBuilder.andWhere(
        `(parcel.tracking_number ILIKE :search
          OR parcel.parcel_tx_id ILIKE :search
          OR parcel.merchant_order_id ILIKE :search
          OR parcel.customer_phone ILIKE :search
          OR invoice.invoice_no ILIKE :search)`,
        { search: `%${search}%` },
      );
    }

    const total = await queryBuilder.getCount();

    const summaryRaw = await queryBuilder
      .clone()
      .select(
        'COALESCE(SUM(parcel.cod_collected_amount), 0)',
        'total_collected',
      )
      .addSelect('COALESCE(SUM(parcel.total_charge), 0)', 'total_fee')
      .addSelect(
        'COALESCE(SUM(CASE WHEN parcel.return_charge_applicable = true THEN parcel.return_charge ELSE 0 END), 0)',
        'total_return_charge',
      )
      .addSelect(
        'COALESCE(SUM(COALESCE(parcel.cod_collected_amount, 0) - COALESCE(parcel.total_charge, 0) - CASE WHEN parcel.return_charge_applicable = true THEN COALESCE(parcel.return_charge, 0) ELSE 0 END), 0)',
        'total_receivable',
      )
      .getRawOne();

    if (sort_by === 'receivable_amount') {
      queryBuilder.orderBy(
        'COALESCE(parcel.cod_collected_amount, 0) - COALESCE(parcel.total_charge, 0) - CASE WHEN parcel.return_charge_applicable = true THEN COALESCE(parcel.return_charge, 0) ELSE 0 END',
        sort_order,
      );
    } else {
      queryBuilder.orderBy('parcel.created_at', sort_order);
    }

    queryBuilder.skip((page - 1) * limit).take(limit);

    const rows = await queryBuilder
      .select('parcel.id', 'parcel_id')
      .addSelect('parcel.parcel_tx_id', 'parcel_tx_id')
      .addSelect('parcel.tracking_number', 'tracking_number')
      .addSelect('parcel.merchant_order_id', 'merchant_order_id')
      .addSelect('parcel.created_at', 'order_date')
      .addSelect('parcel.status', 'order_status')
      .addSelect('parcel.cod_amount', 'cod_amount')
      .addSelect('parcel.cod_collected_amount', 'cod_collected_amount')
      .addSelect('parcel.delivery_charge', 'delivery_charge')
      .addSelect('parcel.cod_charge', 'cod_charge')
      .addSelect('parcel.weight_charge', 'weight_charge')
      .addSelect('parcel.total_charge', 'total_charge')
      .addSelect('parcel.return_charge', 'return_charge')
      .addSelect('parcel.return_charge_applicable', 'return_charge_applicable')
      .addSelect('parcel.customer_name', 'customer_name')
      .addSelect('parcel.customer_phone', 'customer_phone')
      .addSelect('parcel.customer_address', 'customer_address')
      .addSelect('parcel.store_id', 'store_id')
      .addSelect('store.business_name', 'store_name')
      .addSelect('store.phone_number', 'store_phone')
      .addSelect('invoice.id', 'invoice_id')
      .addSelect('invoice.invoice_no', 'invoice_no')
      .addSelect('invoice.transaction_id', 'transaction_id')
      .addSelect('invoice.invoice_status', 'invoice_status')
      .addSelect('invoice.created_at', 'invoice_date')
      .addSelect('invoice.paid_at', 'paid_at')
      .addSelect('invoice.merchant_id', 'merchant_id')
      .addSelect('payoutMethod.id', 'payment_method_id')
      .addSelect('payoutMethod.method_type', 'payment_method_type')
      .getRawMany();

    const orders = rows.map((row) => {
      const collectedAmount = Number(row.cod_collected_amount) || 0;
      const totalFee = Number(row.total_charge) || 0;
      const returnChargeApplicable =
        row.return_charge_applicable === true ||
        row.return_charge_applicable === 'true';
      const returnCharge = returnChargeApplicable
        ? Number(row.return_charge) || 0
        : 0;
      const receivableAmount = collectedAmount - totalFee - returnCharge;

      return {
        invoice_info: {
          invoice_id: row.invoice_id,
          invoice_no: row.invoice_no,
          transaction_id: row.transaction_id,
          merchant_id: row.merchant_id,
          invoice_status: row.invoice_status,
          invoice_date: row.invoice_date,
          paid_at: row.paid_at,
        },
        order_info: {
          parcel_id: row.parcel_id,
          parcel_tx_id: row.parcel_tx_id,
          tracking_number: row.tracking_number,
          order_id: row.merchant_order_id,
          order_date: row.order_date,
          order_status: row.order_status,
        },
        customer_info: {
          name: row.customer_name,
          phone: row.customer_phone,
          address: row.customer_address,
        },
        store_info: {
          store_id: row.store_id,
          store_name: row.store_name || 'N/A',
          store_phone: row.store_phone || 'N/A',
        },
        financial_info: {
          collectable_amount: Number(row.cod_amount) || 0,
          collected_amount: collectedAmount,
          delivery_fee: Number(row.delivery_charge) || 0,
          cod_fee: Number(row.cod_charge) || 0,
          weight_charge: Number(row.weight_charge) || 0,
          total_fee: totalFee,
          return_charge: returnCharge,
          receivable_amount: receivableAmount,
          currency: 'BDT',
        },
        payment_method:
          row.payment_method_id && row.payment_method_type
            ? {
                id: row.payment_method_id,
                method_type: row.payment_method_type,
              }
            : null,
      };
    });

    return {
      orders,
      total,
      summary: {
        total_orders: total,
        total_collected_amount: Number(summaryRaw?.total_collected) || 0,
        total_fee: Number(summaryRaw?.total_fee) || 0,
        total_return_charge: Number(summaryRaw?.total_return_charge) || 0,
        total_receivable: Number(summaryRaw?.total_receivable) || 0,
      },
    };
  }

  /**
   * Get invoice details across all invoices (parcel-level rows)
   */
  async getAllInvoiceDetails(query: {
    merchant_id?: string;
    invoice_status?: InvoiceStatus;
    order_status?: ParcelStatus;
    store_id?: string;
    invoiceId?: string;
    parcelId?: string;
    customerPhone?: string;
    dateField?: 'invoice' | 'parcel';
    from_date?: string;
    to_date?: string;
    search?: string;
    sort_by?: 'order_date' | 'receivable_amount';
    sort_order?: 'ASC' | 'DESC';
    page?: number;
    limit?: number;
  }): Promise<{ invoice_details: any[]; total: number; summary: any }> {
    const {
      merchant_id,
      invoice_status,
      order_status,
      store_id,
      invoiceId,
      parcelId,
      customerPhone,
      dateField = 'parcel',
      from_date,
      to_date,
      search,
      sort_by = 'order_date',
      sort_order = 'DESC',
      page = 1,
      limit = 10,
    } = query;

    const queryBuilder = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoin(MerchantInvoice, 'invoice', 'invoice.id = parcel.invoice_id')
      .leftJoin('parcel.store', 'store')
      .leftJoin('invoice.payoutMethod', 'payoutMethod')
      .where('parcel.invoice_id IS NOT NULL');

    if (merchant_id) {
      queryBuilder.andWhere('invoice.merchant_id = :merchant_id', {
        merchant_id,
      });
    }

    if (invoice_status) {
      queryBuilder.andWhere('invoice.invoice_status = :invoice_status', {
        invoice_status,
      });
    }

    if (order_status) {
      queryBuilder.andWhere('parcel.status = :order_status', {
        order_status,
      });
    }

    if (store_id) {
      queryBuilder.andWhere('parcel.store_id = :store_id', { store_id });
    }

    if (invoiceId) {
      queryBuilder.andWhere(invoiceReferenceCondition, { invoiceId });
    }

    if (parcelId) {
      queryBuilder.andWhere(`(
        parcel.id::text = LOWER(:parcelId) OR
        UPPER(parcel.parcel_tx_id) = UPPER(:parcelId) OR
        UPPER(parcel.tracking_number) = UPPER(:parcelId)
      )`, { parcelId });
    }

    if (customerPhone) {
      queryBuilder.andWhere('POSITION(:customerPhone IN parcel.customer_phone) > 0', { customerPhone });
    }

    const dateColumn = dateField === 'invoice' ? 'invoice.created_at' : 'parcel.created_at';
    if (from_date) {
      queryBuilder.andWhere(`${dateColumn} >= :from_date`, { from_date });
    }

    if (to_date) {
      queryBuilder.andWhere(`${dateColumn} <= :to_date`, { to_date });
    }

    if (search) {
      queryBuilder.andWhere(
        `(parcel.tracking_number ILIKE :search
          OR parcel.parcel_tx_id ILIKE :search
          OR parcel.merchant_order_id ILIKE :search
          OR parcel.customer_phone ILIKE :search
          OR invoice.invoice_no ILIKE :search)`,
        { search: `%${search}%` },
      );
    }

    const total = await queryBuilder.getCount();

    const summaryRaw = await queryBuilder
      .clone()
      .select('COUNT(DISTINCT invoice.id)', 'total_invoices')
      .addSelect(
        'COALESCE(SUM(parcel.cod_collected_amount), 0)',
        'total_collected',
      )
      .addSelect('COALESCE(SUM(parcel.total_charge), 0)', 'total_fee')
      .addSelect(
        'COALESCE(SUM(CASE WHEN parcel.return_charge_applicable = true THEN parcel.return_charge ELSE 0 END), 0)',
        'total_return_charge',
      )
      .addSelect(
        'COALESCE(SUM(COALESCE(parcel.cod_collected_amount, 0) - COALESCE(parcel.total_charge, 0) - CASE WHEN parcel.return_charge_applicable = true THEN COALESCE(parcel.return_charge, 0) ELSE 0 END), 0)',
        'total_receivable',
      )
      .getRawOne();

    if (sort_by === 'receivable_amount') {
      queryBuilder.orderBy(
        'COALESCE(parcel.cod_collected_amount, 0) - COALESCE(parcel.total_charge, 0) - CASE WHEN parcel.return_charge_applicable = true THEN COALESCE(parcel.return_charge, 0) ELSE 0 END',
        sort_order,
      );
    } else {
      queryBuilder.orderBy('parcel.created_at', sort_order);
    }

    queryBuilder.addOrderBy('parcel.id', sort_order).offset((page - 1) * limit).limit(limit);

    const rows = await queryBuilder
      .select('parcel.id', 'parcel_id')
      .addSelect('parcel.parcel_tx_id', 'parcel_tx_id')
      .addSelect('parcel.tracking_number', 'tracking_number')
      .addSelect('parcel.merchant_order_id', 'order_id')
      .addSelect('parcel.created_at', 'order_date')
      .addSelect('parcel.status', 'order_status')
      .addSelect('parcel.customer_name', 'customer_name')
      .addSelect('parcel.customer_phone', 'customer_phone')
      .addSelect('parcel.customer_address', 'customer_address')
      .addSelect('parcel.store_id', 'store_id')
      .addSelect('store.business_name', 'store_name')
      .addSelect('store.phone_number', 'store_phone')
      .addSelect('parcel.cod_amount', 'collectable_amount')
      .addSelect('parcel.cod_collected_amount', 'collected_amount')
      .addSelect('parcel.delivery_charge', 'delivery_fee')
      .addSelect('parcel.cod_charge', 'cod_fee')
      .addSelect('parcel.weight_charge', 'weight_charge')
      .addSelect('parcel.total_charge', 'total_fee')
      .addSelect('parcel.delivery_charge_applicable', 'delivery_charge_applicable')
      .addSelect('parcel.return_charge', 'return_charge')
      .addSelect('parcel.return_charge_applicable', 'return_charge_applicable')
      .addSelect('invoice.id', 'invoice_id')
      .addSelect('invoice.invoice_no', 'invoice_no')
      .addSelect('invoice.transaction_id', 'transaction_id')
      .addSelect('invoice.invoice_status', 'invoice_status')
      .addSelect("invoice.created_at AT TIME ZONE 'UTC'", 'invoice_date')
      .addSelect('invoice.paid_at', 'paid_at')
      .addSelect('invoice.merchant_id', 'merchant_id')
      .addSelect('payoutMethod.id', 'payment_method_id')
      .addSelect('payoutMethod.method_type', 'payment_method_type')
      .getRawMany();

    const returnedStatuses = new Set([
      ParcelStatus.RETURNED,
      ParcelStatus.PAID_RETURN,
      ParcelStatus.RETURNED_TO_HUB,
      ParcelStatus.RETURN_TO_MERCHANT,
    ]);

    const invoiceDetails = rows.map((row) => {
      const collectedAmount = Number(row.collected_amount) || 0;
      const totalFee = Number(row.total_fee) || 0;
      const returnChargeApplicable =
        row.return_charge_applicable === true ||
        row.return_charge_applicable === 'true';
      const returnCharge = returnChargeApplicable
        ? Number(row.return_charge) || 0
        : 0;
      const receivableAmount = collectedAmount - totalFee - returnCharge;

      return {
        invoice: {
          id: row.invoice_id,
          invoice_no: row.invoice_no,
          transaction_id: row.transaction_id,
          status: row.invoice_status,
          invoice_date: row.invoice_date,
          paid_at: row.paid_at,
          merchant_id: row.merchant_id,
        },
        parcel: {
          parcel_id: row.parcel_id,
          parcel_tx_id: row.parcel_tx_id,
          tracking_number: row.tracking_number,
          order_id: row.order_id,
          order_date: row.order_date,
          order_status: row.order_status,
          invoice_type: returnedStatuses.has(row.order_status)
            ? 'RETURN'
            : 'DELIVERY',
        },
        customer: {
          name: row.customer_name,
          phone: row.customer_phone,
          address: row.customer_address,
        },
        store: {
          store_id: row.store_id,
          store_name: row.store_name || 'N/A',
          store_phone: row.store_phone || 'N/A',
        },
        financial: {
          collectable_amount: Number(row.collectable_amount) || 0,
          collected_amount: collectedAmount,
          delivery_fee: Number(row.delivery_fee) || 0,
          cod_fee: Number(row.cod_fee) || 0,
          weight_charge: Number(row.weight_charge) || 0,
          total_fee: totalFee,
          delivery_charge_applicable: row.delivery_charge_applicable,
          return_charge: returnCharge,
          receivable_amount: receivableAmount,
          currency: 'BDT',
        },
        payment_method:
          row.payment_method_id && row.payment_method_type
            ? {
                id: row.payment_method_id,
                method_type: row.payment_method_type,
              }
            : null,
      };
    });

    return {
      invoice_details: invoiceDetails,
      total,
      summary: {
        total_orders: total,
        total_invoices: Number(summaryRaw?.total_invoices) || 0,
        total_collected_amount: Number(summaryRaw?.total_collected) || 0,
        total_fee: Number(summaryRaw?.total_fee) || 0,
        total_return_charge: Number(summaryRaw?.total_return_charge) || 0,
        total_receivable: Number(summaryRaw?.total_receivable) || 0,
      },
    };
  }

  /**
   * Get invoice details with parcel list
   * Supports pagination, filtering, and sorting
   */
  async getInvoiceDetails(
    invoiceId: string,
    query?: {
      page?: number;
      limit?: number;
      order_status?: string;
      invoice_status?: string;
      store_id?: string;
      from_date?: string;
      to_date?: string;
      sort_by?: 'order_date' | 'receivable_amount';
      sort_order?: 'ASC' | 'DESC';
      paginate?: boolean;
    },
  ): Promise<any> {
    const {
      page = 1,
      limit = 10,
      order_status,
      store_id,
      from_date,
      to_date,
      sort_by = 'order_date',
      sort_order = 'DESC',
      paginate = true,
    } = query || {};

    // Get invoice with relations
    const invoice = await this.merchantInvoiceRepository.findOne({
      where: { id: invoiceId },
      relations: [
        'merchant',
        'paidByUser',
        'merchantProfile',
        'merchantProfile.user',
        'payoutMethod',
      ],
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }

    // Build query for parcels
    const parcelQueryBuilder = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect(
        'parcel.delivery_coverage_area',
        'delivery_coverage_area',
      )
      .leftJoinAndSelect('parcel.customer', 'customer')
      .where('parcel.invoice_id = :invoiceId', { invoiceId });

    // Apply filters
    if (order_status) {
      parcelQueryBuilder.andWhere('parcel.status = :order_status', {
        order_status,
      });
    }

    if (store_id) {
      parcelQueryBuilder.andWhere('parcel.store_id = :store_id', { store_id });
    }

    if (from_date) {
      parcelQueryBuilder.andWhere('parcel.created_at >= :from_date', {
        from_date,
      });
    }

    if (to_date) {
      parcelQueryBuilder.andWhere('parcel.created_at <= :to_date', { to_date });
    }

    // Apply sorting
    if (sort_by === 'order_date') {
      parcelQueryBuilder.orderBy('parcel.created_at', sort_order);
    } else if (sort_by === 'receivable_amount') {
      // Sort by calculated receivable amount (cod_collected - total_charge - return_charge)
      parcelQueryBuilder.orderBy(
        'COALESCE(parcel.cod_collected_amount, 0) - COALESCE(parcel.total_charge, 0) - CASE WHEN parcel.return_charge_applicable = true THEN COALESCE(parcel.return_charge, 0) ELSE 0 END',
        sort_order,
      );
    }

    // Get total count before pagination
    const totalParcels = await parcelQueryBuilder.getCount();

    // Apply pagination
    if (paginate) {
      parcelQueryBuilder.skip((page - 1) * limit).take(limit);
    }

    const parcels = await parcelQueryBuilder.getMany();

    // Get merchant info
    const merchantName =
      invoice.merchantProfile?.user?.full_name ||
      invoice.merchant?.user?.full_name ||
      'N/A';
    const merchantPhone =
      invoice.merchantProfile?.user?.phone ||
      invoice.merchant?.user?.phone ||
      'N/A';

    // Determine invoice type based on parcel statuses
    const deliveredStatuses = ['DELIVERED', 'PARTIAL_DELIVERY', 'EXCHANGE'];
    const returnedStatuses = [
      'RETURNED',
      'PAID_RETURN',
      'RETURNED_TO_HUB',
      'RETURN_TO_MERCHANT',
    ];

    // Build detailed parcel list
    const parcelDetails = parcels.map((parcel) => {
      // Calculate amounts
      const collectableAmount = Number(parcel.cod_amount) || 0;
      const collectedAmount = Number(parcel.cod_collected_amount) || 0;
      const deliveryFee = Number(parcel.delivery_charge) || 0;
      const codFee = Number(parcel.cod_charge) || 0;
      const weightCharge = Number(parcel.weight_charge) || 0;
      const totalCharge = Number(parcel.total_charge) || 0;
      const returnCharge = parcel.return_charge_applicable
        ? Number(parcel.return_charge) || 0
        : 0;

      // Calculate discount (if total_charge is less than sum of individual charges)
      const calculatedTotal = deliveryFee + codFee + weightCharge;
      const discount =
        calculatedTotal > totalCharge ? calculatedTotal - totalCharge : 0;

      // Store receivable = Collected - Total Fee - Return Charge
      const receivableAmount = collectedAmount - totalCharge - returnCharge;

      // Determine invoice type (Delivery or Return)
      let invoiceType = 'DELIVERY';
      if (returnedStatuses.includes(parcel.status)) {
        invoiceType = 'RETURN';
      }

      return {
        // Parcel Information
        parcel_info: {
          parcel_id: parcel.id,
          parcel_tx_id: parcel.parcel_tx_id,
          tracking_number: parcel.tracking_number,
          order_id: parcel.merchant_order_id,
          order_date: parcel.created_at,
        },

        // Customer Information
        customer_info: {
          customer_id: parcel.customer_id,
          customer_name: parcel.customer_name,
          customer_phone: parcel.customer_phone,
          customer_address: parcel.customer_address,
        },

        // Store Information
        store_info: {
          store_id: parcel.store_id,
          store_name: parcel.store?.business_name || 'N/A',
          store_phone: parcel.store?.phone_number || 'N/A',
        },

        // Financial Information - Store Receivable Amount
        financial_info: {
          receivable_amount: receivableAmount,
          currency: 'BDT',
          breakdown: {
            collectable_amount: collectableAmount,
            collected_amount: collectedAmount,
            delivery_fee: deliveryFee,
            cod_fee: codFee,
            weight_charge: weightCharge,
            discount: discount > 0 ? -discount : 0,
            total_fee: totalCharge,
            return_charge: returnCharge,
          },
        },

        // Status Information
        status_info: {
          order_status: parcel.status,
          invoice_type: invoiceType,
          invoice_status: invoice.invoice_status,
        },
      };
    });

    // Payment method details
    let paymentMethodInfo: any = null;
    if (invoice.payoutMethod) {
      paymentMethodInfo = {
        id: invoice.payoutMethod.id,
        method_type: invoice.payoutMethod.method_type,
        details: this.getPaymentMethodDetails(invoice.payoutMethod),
      };
    }

    // Calculate invoice summary from ALL parcels (not just current page)
    const allParcels = await this.parcelRepository.find({
      where: { invoice_id: invoiceId },
    });

    const totalCollectedAmount = allParcels.reduce(
      (sum, p) => sum + (Number(p.cod_collected_amount) || 0),
      0,
    );
    const totalDeliveryCharges = allParcels.reduce(
      (sum, p) => sum + (Number(p.total_charge) || 0),
      0,
    );
    const totalReturnCharges = allParcels.reduce(
      (sum, p) =>
        sum + (p.return_charge_applicable ? Number(p.return_charge) || 0 : 0),
      0,
    );

    return {
      // Invoice Header
      invoice: {
        id: invoice.id,
        invoice_no: invoice.invoice_no,
        transaction_id: invoice.transaction_id,
        date: invoice.created_at,
        status: invoice.invoice_status,
        paid_at: invoice.paid_at,
        payment_reference: invoice.payment_reference,
        notes: invoice.notes,
        created_at: invoice.created_at,
        updated_at: invoice.updated_at,
      },

      // Merchant Info
      merchant: {
        id: invoice.merchant_id,
        profile_id: invoice.merchant_profile_id,
        name: merchantName,
        phone: merchantPhone,
      },

      // Payment Method
      payment_method: paymentMethodInfo,

      // Invoice Summary
      summary: {
        total_parcels: invoice.total_parcels,
        delivered_count: invoice.delivered_count,
        partial_delivery_count: invoice.partial_delivery_count,
        returned_count: invoice.returned_count,
        paid_return_count: invoice.paid_return_count,
        total_cod_amount: Number(invoice.total_cod_amount),
        total_cod_collected: totalCollectedAmount,
        total_delivery_charges: totalDeliveryCharges,
        total_return_charges: totalReturnCharges,
        payable_amount: Number(invoice.payable_amount),
      },

      // Parcels with pagination
      parcels: parcelDetails,
      pagination: {
        total: totalParcels,
        page,
        limit,
        totalPages: Math.ceil(totalParcels / limit),
      },
    };
  }

  /**
   * Get a single parcel from an invoice with the same detailed structure used in the invoice response.
   */
  async getInvoiceParcelDetails(
    invoiceId: string,
    parcelId: string,
  ): Promise<any> {
    const invoice = await this.merchantInvoiceRepository.findOne({
      where: { id: invoiceId },
      relations: ['merchant', 'merchantProfile', 'merchantProfile.user'],
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }

    const parcel = await this.parcelRepository.findOne({
      where: { id: parcelId, invoice_id: invoiceId },
      relations: ['store', 'customer'],
    });

    if (!parcel) {
      throw new NotFoundException('Parcel not found in this invoice');
    }

    const collectableAmount = Number(parcel.cod_amount) || 0;
    const collectedAmount = Number(parcel.cod_collected_amount) || 0;
    const deliveryFee = Number(parcel.delivery_charge) || 0;
    const codFee = Number(parcel.cod_charge) || 0;
    const weightCharge = Number(parcel.weight_charge) || 0;
    const totalCharge = Number(parcel.total_charge) || 0;
    const returnCharge = parcel.return_charge_applicable
      ? Number(parcel.return_charge) || 0
      : 0;
    const calculatedTotal = deliveryFee + codFee + weightCharge;
    const discount =
      calculatedTotal > totalCharge ? calculatedTotal - totalCharge : 0;
    const receivableAmount = collectedAmount - totalCharge - returnCharge;
    const returnedStatuses = [
      ParcelStatus.RETURNED,
      ParcelStatus.PAID_RETURN,
      ParcelStatus.RETURNED_TO_HUB,
      ParcelStatus.RETURN_TO_MERCHANT,
    ];

    const customer = parcel.customer;
    const store = parcel.store;

    return {
      parcel_info: {
        parcel_id: parcel.id,
        parcel_tx_id: parcel.parcel_tx_id,
        tracking_number: parcel.tracking_number,
        order_id: parcel.merchant_order_id,
        order_date: parcel.created_at,
      },
      customer_info: {
        customer_id: parcel.customer_id || customer?.id || null,
        customer_name: parcel.customer_name || customer?.customer_name || 'N/A',
        customer_phone:
          parcel.customer_phone || customer?.phone_number || 'N/A',
        customer_address:
          parcel.customer_address || customer?.customer_address || 'N/A',
      },
      store_info: {
        store_id: parcel.store_id || store?.id || null,
        store_name: store?.business_name || 'N/A',
        store_phone: store?.phone_number || 'N/A',
      },
      financial_info: {
        receivable_amount: receivableAmount,
        currency: 'BDT',
        breakdown: {
          collectable_amount: collectableAmount,
          collected_amount: collectedAmount,
          delivery_fee: deliveryFee,
          cod_fee: codFee,
          weight_charge: weightCharge,
          discount: discount > 0 ? -discount : 0,
          total_fee: totalCharge,
          return_charge: returnCharge,
        },
      },
      status_info: {
        order_status: parcel.status,
        invoice_type: returnedStatuses.includes(parcel.status)
          ? 'RETURN'
          : 'DELIVERY',
        invoice_status: invoice.invoice_status,
      },
    };
  }

  /**
   * Mark invoice as paid
   */
  async markInvoiceAsPaid(
    invoiceId: string,
    adminUserId: string,
    dto: PayInvoiceDto,
  ): Promise<MerchantInvoice> {
    const [invoice] = await this.markInvoicesAsPaid([invoiceId], adminUserId, dto);
    return invoice;
  }

  async markInvoicesAsPaid(
    invoiceIds: string[],
    adminUserId: string,
    dto: PayInvoiceDto,
  ): Promise<MerchantInvoice[]> {
    return this.merchantInvoiceRepository.manager.transaction(async (manager) => {
      const account = await manager.findOne(AdminAccount, {
        where: { id: dto.account_id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!account || !account.is_active) {
        throw new BadRequestException('Select an active payment account');
      }

      const invoices = await manager.createQueryBuilder(MerchantInvoice, 'invoice')
        .where('invoice.id IN (:...invoiceIds)', { invoiceIds })
        .orderBy('invoice.merchant_id', 'ASC')
        .addOrderBy('invoice.id', 'ASC')
        .setLock('pessimistic_write')
        .getMany();
      if (invoices.length !== invoiceIds.length) {
        throw new NotFoundException('One or more invoices were not found');
      }
      if (invoices.some((invoice) => invoice.invoice_status === InvoiceStatus.PAID)) {
        throw new BadRequestException('One or more invoices are already paid');
      }

      const invoiceAmounts = invoices.map((invoice) => ({
        invoice,
        cents: Math.round(Number(invoice.payable_amount) * 100),
      }));
      if (invoiceAmounts.some(({ cents }) => !Number.isSafeInteger(cents) || cents <= 0)) {
        throw new BadRequestException('Only invoices with a positive payable amount can be paid');
      }

      const totalCents = invoiceAmounts.reduce((sum, { cents }) => sum + cents, 0);
      let balanceCents = Math.round(Number(account.current_balance) * 100);
      if (!Number.isSafeInteger(balanceCents) || balanceCents < totalCents) {
        throw new BadRequestException('Insufficient funds in the payment account');
      }

      const paidAt = new Date();
      const merchantProfiles = await manager.find(Merchant, {
        where: { id: In([...new Set(invoices.map((invoice) => invoice.merchant_id))]) },
        select: { id: true, user_id: true },
      });
      const merchantUsers = new Map(merchantProfiles.map((merchant) => [merchant.id, merchant.user_id]));
      for (const { invoice, cents } of invoiceAmounts) {
        const merchantUserId = merchantUsers.get(invoice.merchant_id);
        if (!merchantUserId) throw new NotFoundException('Invoice merchant not found');
        const balanceBefore = balanceCents / 100;
        balanceCents -= cents;
        await manager.save(AdminAccountStatement, {
          account_id: account.id,
          type: AccountTransactionType.DEBIT,
          debit_amount: cents / 100,
          credit_amount: 0,
          balance_before: balanceBefore,
          balance_after: balanceCents / 100,
          description: 'Merchant invoice payment ' + invoice.invoice_no,
          reference_type: AccountReferenceType.MERCHANT_PAYOUT,
          reference_id: invoice.id,
          created_by_id: adminUserId,
        });

        invoice.invoice_status = InvoiceStatus.PAID;
        invoice.paid_at = paidAt;
        invoice.paid_by = adminUserId;
        invoice.payment_reference = dto.payment_reference || null;
        invoice.notes = dto.notes || null;
        await manager.save(MerchantInvoice, invoice);

        const parcels = await manager.find(Parcel, { where: { invoice_id: invoice.id } });
        for (const parcel of parcels) {
          await manager.update(Parcel, parcel.id, {
            paid_to_merchant: true,
            paid_to_merchant_at: paidAt,
            paid_amount: this.invoiceCalculationService.calculateParcelPayable(parcel),
            financial_status: FinancialStatus.PAID,
          });
        }

        await this.merchantFinanceService.recordInvoicePayment(
          invoice, merchantUserId, cents / 100, adminUserId, manager,
        );
      }

      account.current_balance = balanceCents / 100;
      await manager.save(AdminAccount, account);
      return invoices;
    });
  }

  /**
   * Update invoice status
   */
  async updateInvoiceStatus(
    invoiceId: string,
    status: InvoiceStatus,
  ): Promise<MerchantInvoice> {
    if (status === InvoiceStatus.PAID) {
      throw new BadRequestException('Record invoice payment with a payment account to mark it paid');
    }
    return this.merchantInvoiceRepository.manager.transaction(async (manager) => {
      const invoice = await manager.findOne(MerchantInvoice, {
        where: { id: invoiceId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!invoice) throw new NotFoundException('Invoice not found');
      if (invoice.invoice_status === InvoiceStatus.PAID) {
        throw new BadRequestException('Cannot change status of paid invoice');
      }
      if (status === invoice.invoice_status) return invoice;
      const merchant = await manager.findOneByOrFail(Merchant, { id: invoice.merchant_id });
      invoice.invoice_status = status;
      const saved = await manager.save(MerchantInvoice, invoice);
      await this.merchantFinanceService.syncInvoiceBalances(invoice.merchant_id, merchant.user_id, manager);
      return saved;
    });
  }

  async exportEblInvoiceWorksheet(dto: ExportEblInvoicesDto): Promise<Buffer> {
    const batch = dto.batch_no.trim();
    const transactionType = dto.transaction_type.trim();
    if (!batch || !transactionType) {
      throw new BadRequestException('Enter a batch number and transaction type');
    }
    const [account, invoices] = await Promise.all([
      this.merchantInvoiceRepository.manager.findOneBy(AdminAccount, {
        id: dto.account_id,
        is_active: true,
        provider_type: AccountProviderType.BANK,
      }),
      this.merchantInvoiceRepository.find({
        where: { id: In(dto.invoice_ids) },
        relations: { payoutMethod: true, merchant: { user: true } },
        order: { invoice_no: 'ASC' },
      }),
    ]);
    if (!account?.account_number) throw new BadRequestException('Select an active bank account');
    if (invoices.length !== dto.invoice_ids.length) throw new NotFoundException('One or more invoices were not found');
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Payments');
    const headers = [
      'Debit Account No', 'Email / Voucher No', 'Batch No', 'Beneficiary Name',
      'Credit Account/Card No', 'Txn Type', 'Bank Name', 'Routing No', 'Pay Amount',
      'Remarks', 'Merchant Name',
    ];
    sheet.addRow(headers);
    for (const invoice of invoices) {
      const method = invoice.payoutMethod;
      const amount = Number(invoice.payable_amount);
      const name = invoice.merchant?.user?.full_name?.trim();
      if (invoice.invoice_status === InvoiceStatus.PAID || !Number.isFinite(amount) || amount <= 0) {
        throw new BadRequestException(`${invoice.invoice_no} does not have a positive pending payment`);
      }
      if (!name || method?.status !== PayoutMethodStatus.VERIFIED ||
        method.method_type !== PayoutMethodType.BANK_ACCOUNT || method.merchant_id !== invoice.merchant_id ||
        !method.account_holder_name?.trim() || !method.account_number?.trim() || !method.bank_name?.trim() ||
        !/^\d{9}$/.test(method.routing_number ?? '')) {
        throw new BadRequestException(`${invoice.invoice_no} requires complete verified bank payout details`);
      }
      sheet.addRow([
        account.account_number, invoice.invoice_no, batch, method.account_holder_name,
        method.account_number, transactionType, method.bank_name, method.routing_number,
        amount, `Invoice ${invoice.invoice_no}`, name,
      ]);
    }
    sheet.columns.forEach((column) => { column.width = 25; });
    sheet.getColumn(9).numFmt = '0.00';
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  /**
   * Export the parcels on an invoice to Excel. When ownerMerchantId is given
   * (even as null), the invoice must belong to that merchant.
   */
  async exportInvoiceParcels(
    id: string,
    ownerMerchantId?: string | null,
  ): Promise<{ buffer: Buffer; invoiceNo: string }> {
    const invoice = await this.merchantInvoiceRepository.findOne({
      where: { id },
      select: { id: true, invoice_no: true, merchant_id: true },
    });
    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }
    if (
      ownerMerchantId !== undefined &&
      invoice.merchant_id !== ownerMerchantId
    ) {
      throw new ForbiddenException('Unauthorized access to this invoice');
    }

    const parcels = await this.parcelRepository.find({
      where: { invoice_id: invoice.id },
      order: { created_at: 'ASC', id: 'ASC' },
    });
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Invoice Parcels', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    sheet.columns = [
      { header: 'Parcel ID', key: 'parcelId', width: 24 },
      { header: 'Customer Name', key: 'name', width: 27 },
      { header: 'Phone Number', key: 'phone', width: 21 },
      { header: 'Address', key: 'address', width: 52 },
      { header: 'Collectable Amount', key: 'collectable', width: 22 },
      { header: 'Collected Amount', key: 'collected', width: 21 },
      { header: 'Delivery Charge', key: 'delivery', width: 19 },
      { header: 'COD Charge', key: 'cod', width: 17 },
      { header: 'Weight Charge', key: 'weight', width: 18 },
      { header: 'Return Charge', key: 'returnCharge', width: 18 },
      { header: 'Discount', key: 'discount', width: 16 },
      { header: 'Total Charge', key: 'total', width: 18 },
      { header: 'Payable Amount', key: 'payable', width: 21 },
      { header: 'Parcel Status', key: 'status', width: 24 },
    ];
    sheet.autoFilter = 'A1:N1';
    sheet.getColumn('phone').numFmt = '@';
    sheet.getColumn('address').alignment = { wrapText: true, vertical: 'top' };
    sheet.columns.slice(4, -1).forEach((column) => {
      column.numFmt = '"৳ "#,##0.00;-"৳ "#,##0.00';
    });
    const header = sheet.getRow(1);
    header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    header.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF9A3412' },
    };

    for (const parcel of parcels) {
      const amounts =
        this.invoiceCalculationService.calculateParcelBreakdown(parcel);
      const delivery = amounts.delivery_charge_applicable
        ? Number(parcel.delivery_charge) || 0
        : 0;
      const cod = amounts.delivery_charge_applicable
        ? Number(parcel.cod_charge) || 0
        : 0;
      const weight = amounts.delivery_charge_applicable
        ? Number(parcel.weight_charge) || 0
        : 0;
      const billedDelivery = amounts.delivery_charge_applicable
        ? amounts.delivery_charge
        : 0;
      const returnCharge = amounts.return_charge_applicable
        ? amounts.return_charge
        : 0;
      const discount = Math.max(0, delivery + cod + weight - billedDelivery);

      sheet.addRow({
        parcelId:
          amounts.parcel_tx_id || amounts.tracking_number || amounts.parcel_id,
        name: parcel.customer_name || '',
        phone: parcel.customer_phone || '',
        address: parcel.customer_address || '',
        collectable: amounts.cod_amount,
        collected: amounts.cod_collected,
        delivery,
        cod,
        weight,
        returnCharge,
        discount: Number(discount.toFixed(2)),
        total: Number((billedDelivery + returnCharge).toFixed(2)),
        payable: Number(amounts.net_payable.toFixed(2)),
        status: parcel.status,
      });
    }

    return {
      buffer: Buffer.from(await workbook.xlsx.writeBuffer()),
      invoiceNo: invoice.invoice_no,
    };
  }

  /**
   * Export pending invoices to Excel
   */
  async exportPendingInvoices(): Promise<Buffer> {
    // Get all pending invoices (UNPAID + PROCESSING)
    const pendingInvoices = await this.merchantInvoiceRepository.find({
      where: [
        { invoice_status: InvoiceStatus.UNPAID },
        { invoice_status: InvoiceStatus.PROCESSING },
      ],
      relations: ['merchant'],
      order: {
        created_at: 'DESC',
      },
    });

    // Create workbook
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Pending Invoices');

    // Define columns
    worksheet.columns = [
      { header: 'Invoice No', key: 'invoice_no', width: 20 },
      { header: 'Merchant Name', key: 'merchant_name', width: 30 },
      { header: 'Merchant Phone', key: 'merchant_phone', width: 20 },
      { header: 'Status', key: 'status', width: 15 },
      { header: 'Total Parcels', key: 'total_parcels', width: 15 },
      { header: 'Delivered', key: 'delivered_count', width: 12 },
      { header: 'Returned', key: 'returned_count', width: 12 },
      { header: 'COD Collected', key: 'cod_collected', width: 18 },
      { header: 'Delivery Charges', key: 'delivery_charges', width: 18 },
      { header: 'Return Charges', key: 'return_charges', width: 18 },
      { header: 'Payable Amount', key: 'payable_amount', width: 18 },
      { header: 'Created Date', key: 'created_at', width: 20 },
    ];

    // Style header row
    worksheet.getRow(1).font = { bold: true, size: 12 };
    worksheet.getRow(1).fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF4472C4' },
    };
    worksheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    worksheet.getRow(1).alignment = {
      vertical: 'middle',
      horizontal: 'center',
    };

    // Add data rows
    pendingInvoices.forEach((invoice) => {
      const row = worksheet.addRow({
        invoice_no: invoice.invoice_no,
        merchant_name: invoice.merchant?.user?.full_name || 'N/A',
        merchant_phone: invoice.merchant?.user?.phone || 'N/A',
        status: invoice.invoice_status,
        total_parcels: invoice.total_parcels,
        delivered_count: invoice.delivered_count,
        returned_count: invoice.returned_count,
        cod_collected: Number(invoice.total_cod_collected),
        delivery_charges: Number(invoice.total_delivery_charges),
        return_charges: Number(invoice.total_return_charges),
        payable_amount: Number(invoice.payable_amount),
        created_at: invoice.created_at.toISOString().split('T')[0],
      });

      // Format currency columns
      row.getCell('cod_collected').numFmt = '৳#,##0.00';
      row.getCell('delivery_charges').numFmt = '৳#,##0.00';
      row.getCell('return_charges').numFmt = '৳#,##0.00';
      row.getCell('payable_amount').numFmt = '৳#,##0.00';

      // Color code status
      const statusCell = row.getCell('status');
      if (invoice.invoice_status === InvoiceStatus.UNPAID) {
        statusCell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFFFEBEE' }, // Light red
        };
        statusCell.font = { color: { argb: 'FFD32F2F' } }; // Dark red
      } else if (invoice.invoice_status === InvoiceStatus.PROCESSING) {
        statusCell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFFFF3E0' }, // Light orange
        };
        statusCell.font = { color: { argb: 'FFF57C00' } }; // Dark orange
      }
    });

    // Add summary row
    const summaryRowNum = worksheet.rowCount + 2;
    worksheet.getRow(summaryRowNum).font = { bold: true, size: 12 };
    worksheet.getCell(`A${summaryRowNum}`).value = 'TOTAL:';
    worksheet.getCell(`E${summaryRowNum}`).value = pendingInvoices.reduce(
      (sum, inv) => sum + inv.total_parcels,
      0,
    );
    worksheet.getCell(`H${summaryRowNum}`).value = pendingInvoices.reduce(
      (sum, inv) => sum + Number(inv.total_cod_collected),
      0,
    );
    worksheet.getCell(`I${summaryRowNum}`).value = pendingInvoices.reduce(
      (sum, inv) => sum + Number(inv.total_delivery_charges),
      0,
    );
    worksheet.getCell(`J${summaryRowNum}`).value = pendingInvoices.reduce(
      (sum, inv) => sum + Number(inv.total_return_charges),
      0,
    );
    worksheet.getCell(`K${summaryRowNum}`).value = pendingInvoices.reduce(
      (sum, inv) => sum + Number(inv.payable_amount),
      0,
    );

    // Format summary row
    worksheet.getCell(`H${summaryRowNum}`).numFmt = '৳#,##0.00';
    worksheet.getCell(`I${summaryRowNum}`).numFmt = '৳#,##0.00';
    worksheet.getCell(`J${summaryRowNum}`).numFmt = '৳#,##0.00';
    worksheet.getCell(`K${summaryRowNum}`).numFmt = '৳#,##0.00';

    // Add borders to all cells
    worksheet.eachRow((row, rowNumber) => {
      row.eachCell((cell) => {
        cell.border = {
          top: { style: 'thin' },
          left: { style: 'thin' },
          bottom: { style: 'thin' },
          right: { style: 'thin' },
        };
      });
    });

    // Generate buffer
    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  /**
   * Get unpaid parcels grouped by store
   */
  async getUnpaidParcelsByStore(merchantId: string): Promise<any> {
    const eligibleParcels = await this.getEligibleParcels(merchantId);

    // Group parcels by store
    const storeMap = new Map<string, any>();

    eligibleParcels.forEach((parcel) => {
      const storeId = parcel.store_id || 'no-store';

      if (!storeMap.has(storeId)) {
        storeMap.set(storeId, {
          store_id: storeId === 'no-store' ? null : storeId,
          store_name: parcel.store?.business_name || 'Unknown Store',
          store_phone: parcel.store?.phone_number || 'N/A',
          parcels: [],
          delivered_count: 0,
          partial_delivery_count: 0,
          returned_count: 0,
          paid_return_count: 0,
          total_cod_collected: 0,
          total_delivery_charges: 0,
          total_return_charges: 0,
          due_amount: 0,
          last_payment_date: null,
        });
      }

      const store = storeMap.get(storeId);
      store.parcels.push(parcel);

      // Count by status
      if (parcel.status === 'DELIVERED') store.delivered_count++;
      if (parcel.status === 'PARTIAL_DELIVERY') store.partial_delivery_count++;
      if (parcel.status === 'RETURNED') store.returned_count++;
      if (parcel.status === 'PAID_RETURN') store.paid_return_count++;

      // Sum amounts
      const codCollected = Number(parcel.cod_collected_amount) || 0;
      store.total_cod_collected += codCollected;

      if (parcel.delivery_charge_applicable) {
        store.total_delivery_charges += Number(parcel.total_charge) || 0;
      }

      if (parcel.return_charge_applicable) {
        store.total_return_charges += Number(parcel.return_charge) || 0;
      }

      // Update last payment date
      if (parcel.delivered_at) {
        if (
          !store.last_payment_date ||
          parcel.delivered_at > store.last_payment_date
        ) {
          store.last_payment_date = parcel.delivered_at;
        }
      }
    });

    // Calculate due amount for each store and prepare response
    const stores = Array.from(storeMap.values()).map((store) => {
      store.due_amount =
        store.total_cod_collected -
        store.total_delivery_charges -
        store.total_return_charges;

      store.total_unpaid_parcels = store.parcels.length;
      delete store.parcels; // Remove parcel details, only keep summary

      return store;
    });

    // Calculate overall summary
    const summary = {
      total_stores: stores.length,
      total_unpaid_parcels: eligibleParcels.length,
      total_collected: stores.reduce(
        (sum, s) => sum + s.total_cod_collected,
        0,
      ),
      total_delivery_charges: stores.reduce(
        (sum, s) => sum + s.total_delivery_charges,
        0,
      ),
      total_return_charges: stores.reduce(
        (sum, s) => sum + s.total_return_charges,
        0,
      ),
      total_due: stores.reduce((sum, s) => sum + s.due_amount, 0),
    };

    // Get merchant info
    const merchantInfo = eligibleParcels[0]?.merchant || null;

    return {
      merchant_id: merchantId,
      merchant_name: merchantInfo?.user?.full_name || 'Unknown Merchant',
      stores: stores.sort((a, b) => a.store_name.localeCompare(b.store_name)),
      summary,
    };
  }

  /**
   * Get merchant invoice eligibility list
   * Shows merchants with parcels ready for a new invoice.
   */
  async getMerchantInvoiceEligibilityList(query: {
    page?: number;
    limit?: number;
    merchantId?: string;
    search?: string;
  }): Promise<{
    merchants: any[];
    total: number;
    summary: any;
  }> {
    const { page = 1, limit = 10, merchantId, search } = query;

    const eligibility = this.invoiceEligibleParcels()
      .andWhere('parcel.merchant_id IS NOT NULL');
    if (merchantId) eligibility.andWhere('parcel.merchant_id = :merchantId', { merchantId });
    const unpaidParcels = await eligibility.getMany();

    // Group parcels by merchant_id
    const parcelsByMerchant = new Map<string, typeof unpaidParcels>();
    for (const parcel of unpaidParcels) {
      const mid = parcel.merchant_id;
      if (!parcelsByMerchant.has(mid)) {
        parcelsByMerchant.set(mid, []);
      }
      parcelsByMerchant.get(mid)!.push(parcel);
    }

    // Get all unique merchant IDs
    const merchantIds = Array.from(parcelsByMerchant.keys());

    // Fetch Merchant entities with User relation to get name, phone, and address
    const merchants = merchantIds.length ? await this.merchantRepository.find({
      where: { id: In(merchantIds) },
      relations: ['user'],
    }) : [];

    // Create a map of merchant_id -> Merchant (with User)
    const merchantInfoMap = new Map<string, Merchant>();
    for (const merchant of merchants) {
      merchantInfoMap.set(merchant.id, merchant);
    }

    // Define delivered and returned statuses
    const deliveredStatuses = [
      ParcelStatus.DELIVERED,
      ParcelStatus.PARTIAL_DELIVERY,
      ParcelStatus.EXCHANGE,
    ];

    const returnedStatuses = [
      ParcelStatus.RETURNED,
      ParcelStatus.PAID_RETURN,
      ParcelStatus.RETURNED_TO_HUB,
      ParcelStatus.RETURN_TO_MERCHANT,
    ];

    // Build the eligibility list with proper merchant info
    let merchantMap = new Map<
      string,
      {
        merchant_id: string;
        merchant_name: string;
        phone_number: string;
        merchant_address: string;
        parcels: typeof unpaidParcels;
      }
    >();

    for (const [mid, parcels] of parcelsByMerchant.entries()) {
      const merchant = merchantInfoMap.get(mid);
      const fullAddress = merchant
        ? [merchant.full_address, merchant.thana, merchant.district]
            .filter(Boolean)
            .join(', ')
        : 'N/A';

      merchantMap.set(mid, {
        merchant_id: mid,
        merchant_name: merchant?.user?.full_name || 'N/A',
        phone_number: merchant?.user?.phone || 'N/A',
        merchant_address: fullAddress,
        parcels,
      });
    }

    // Apply search filter if provided
    if (search) {
      const searchLower = search.toLowerCase();
      const filteredMap = new Map<
        string,
        typeof merchantMap extends Map<string, infer V> ? V : never
      >();
      for (const [mid, data] of merchantMap.entries()) {
        if (
          data.merchant_name.toLowerCase().includes(searchLower) ||
          data.phone_number.toLowerCase().includes(searchLower) ||
          data.merchant_address.toLowerCase().includes(searchLower)
        ) {
          filteredMap.set(mid, data);
        }
      }
      merchantMap = filteredMap;
    }

    // Calculate stats for each merchant
    const merchantEligibilityList = Array.from(merchantMap.entries()).map(
      ([, data]) => {
        const parcels = data.parcels;

        // Count delivered parcels
        const deliveredParcels = parcels.filter((p) =>
          deliveredStatuses.includes(p.status),
        );

        // Count returned parcels
        const returnedParcels = parcels.filter((p) =>
          returnedStatuses.includes(p.status),
        );

        // Total parcel = Delivered + Returned
        const totalParcel = deliveredParcels.length + returnedParcels.length;

        // Calculate totals
        const totals = this.invoiceCalculationService.calculateInvoiceTotals(parcels);

        return {
          merchant_id: data.merchant_id,
          merchant_name: data.merchant_name,
          phone_number: data.phone_number,
          merchant_address: data.merchant_address,
          total_parcel: totalParcel, // Delivered + Returned
          parcel_delivered: deliveredParcels.length,
          parcel_returned: returnedParcels.length,
          total_transaction: totals.total_cod_collected,
          total_collected_amount: totals.total_cod_collected,
          total_delivery_charge: totals.total_delivery_charges,
          total_return_charge: totals.total_return_charges,
          total_due_amount: totals.payable_amount,
        };
      },
    );

    // Apply pagination
    const total = merchantEligibilityList.length;
    const paginatedList = merchantEligibilityList.slice(
      (page - 1) * limit,
      page * limit,
    );

    // Calculate grand totals for summary
    const grandTotals = merchantEligibilityList.reduce(
      (acc, m) => ({
        total_merchants: acc.total_merchants + 1,
        total_parcel: acc.total_parcel + m.total_parcel,
        total_delivered: acc.total_delivered + m.parcel_delivered,
        total_returned: acc.total_returned + m.parcel_returned,
        total_transaction: acc.total_transaction + m.total_transaction,
        total_collected_amount:
          acc.total_collected_amount + m.total_collected_amount,
        total_delivery_charge:
          acc.total_delivery_charge + m.total_delivery_charge,
        total_return_charge: acc.total_return_charge + m.total_return_charge,
        total_due_amount: acc.total_due_amount + m.total_due_amount,
      }),
      {
        total_merchants: 0,
        total_parcel: 0,
        total_delivered: 0,
        total_returned: 0,
        total_transaction: 0,
        total_collected_amount: 0,
        total_delivery_charge: 0,
        total_return_charge: 0,
        total_due_amount: 0,
      },
    );

    return {
      merchants: paginatedList,
      total,
      summary: grandTotals,
    };
  }

  /**
   * Get all unpaid parcels list (parcel-level view)
   * Shows individual parcels with paid_to_merchant = false
   * Includes: parcel details, merchant info, customer, hub, charges breakdown
   */
  async getUnpaidParcelsList(query: {
    page?: number;
    limit?: number;
    status?: string;
    merchantId?: string;
    hubId?: string;
    search?: string;
  }): Promise<{
    parcels: any[];
    total: number;
    summary: any;
  }> {
    const { page = 1, limit = 10, status, merchantId, hubId, search } = query;

    // Build query builder for unpaid parcels
    const queryBuilder = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect('parcel.customer', 'customer')
      .leftJoinAndSelect('parcel.currentHub', 'currentHub')
      .leftJoinAndSelect('parcel.originHub', 'originHub')
      .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
      .where('parcel.paid_to_merchant = :paidToMerchant', {
        paidToMerchant: false,
      });

    // Apply filters
    if (status) {
      queryBuilder.andWhere('parcel.status = :status', { status });
    }

    if (merchantId) {
      queryBuilder.andWhere('parcel.merchant_id = :merchantId', { merchantId });
    }

    if (hubId) {
      queryBuilder.andWhere(
        '(parcel.current_hub_id = :hubId OR parcel.origin_hub_id = :hubId OR parcel.destination_hub_id = :hubId)',
        { hubId },
      );
    }

    if (search) {
      queryBuilder.andWhere(
        '(parcel.tracking_number ILIKE :search OR parcel.customer_name ILIKE :search OR parcel.customer_phone ILIKE :search)',
        { search: `%${search}%` },
      );
    }

    // Get total count before pagination
    const totalCount = await queryBuilder.getCount();

    // Apply pagination and ordering
    queryBuilder
      .orderBy('parcel.created_at', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const parcels = await queryBuilder.getMany();

    // Get merchant IDs from parcels
    const merchantIds = [...new Set(parcels.map((p) => p.merchant_id))];

    // Fetch Merchant entities with User relation
    const merchants = await this.merchantRepository.find({
      where: merchantIds.map((id) => ({ id })),
      relations: ['user'],
    });

    // Create merchant info map
    const merchantInfoMap = new Map<string, { name: string; phone: string }>();
    for (const merchant of merchants) {
      merchantInfoMap.set(merchant.id, {
        name: merchant?.user?.full_name || 'N/A',
        phone: merchant?.user?.phone || 'N/A',
      });
    }

    // Transform parcels to response format
    const parcelsList = parcels.map((parcel) => {
      const merchantInfo = merchantInfoMap.get(parcel.merchant_id) || {
        name: 'N/A',
        phone: 'N/A',
      };

      const collectedAmount = Number(parcel.cod_collected_amount) || 0;
      const deliveryCharge = Number(parcel.delivery_charge) || 0;
      const codCharge = Number(parcel.cod_charge) || 0;
      const weightCharge = Number(parcel.weight_charge) || 0;
      const totalCharge = Number(parcel.total_charge) || 0;
      const returnCharge = parcel.return_charge_applicable
        ? Number(parcel.return_charge) || 0
        : 0;

      // Payable = Collected Amount - Total Charge - Return Charge
      const payable = collectedAmount - totalCharge - returnCharge;

      // Determine which hub to show (current > destination > origin)
      const hub =
        parcel.currentHub || parcel.destinationHub || parcel.originHub;

      return {
        parcel_id: parcel.id,
        parcel_tx_id: parcel.parcel_tx_id,
        tracking_number: parcel.tracking_number,
        merchant: {
          id: parcel.merchant_id,
          name: merchantInfo.name,
          phone: merchantInfo.phone,
        },
        merchant_invoice_id: parcel.invoice_id || null,
        additional_note:
          parcel.special_instructions || parcel.admin_notes || null,
        customer: {
          id: parcel.customer_id || null,
          name: parcel.customer_name,
          phone: parcel.customer_phone,
          address: parcel.customer_address,
        },
        hub: hub
          ? {
              id: hub.id,
              name: hub.branch_name,
              hub_code: hub.hub_code,
            }
          : null,
        status: parcel.status,
        collected_amount: collectedAmount,
        charge: {
          total: totalCharge,
          breakdown: {
            delivery_charge: deliveryCharge,
            cod_charge: codCharge,
            weight_charge: weightCharge,
          },
        },
        return_charge: returnCharge,
        payable: payable,
        delivered_at: parcel.delivered_at,
        created_at: parcel.created_at,
      };
    });

    // Calculate summary for ALL unpaid parcels (not just current page)
    const allUnpaidParcels = await this.parcelRepository.find({
      where: { paid_to_merchant: false },
    });

    const summary = {
      total_parcels: totalCount,
      total_collected_amount: allUnpaidParcels.reduce(
        (sum, p) => sum + (Number(p.cod_collected_amount) || 0),
        0,
      ),
      total_charge: allUnpaidParcels.reduce(
        (sum, p) => sum + (Number(p.total_charge) || 0),
        0,
      ),
      total_delivery_charge: allUnpaidParcels.reduce(
        (sum, p) => sum + (Number(p.delivery_charge) || 0),
        0,
      ),
      total_cod_charge: allUnpaidParcels.reduce(
        (sum, p) => sum + (Number(p.cod_charge) || 0),
        0,
      ),
      total_weight_charge: allUnpaidParcels.reduce(
        (sum, p) => sum + (Number(p.weight_charge) || 0),
        0,
      ),
      total_return_charge: allUnpaidParcels.reduce(
        (sum, p) =>
          sum + (p.return_charge_applicable ? Number(p.return_charge) || 0 : 0),
        0,
      ),
      total_payable: allUnpaidParcels.reduce((sum, p) => {
        const collected = Number(p.cod_collected_amount) || 0;
        const charge = Number(p.total_charge) || 0;
        const returnCh = p.return_charge_applicable
          ? Number(p.return_charge) || 0
          : 0;
        return sum + (collected - charge - returnCh);
      }, 0),
    };

    return {
      parcels: parcelsList,
      total: totalCount,
      summary,
    };
  }

  /**
   * Get pending invoices list
   * Shows all unpaid/processing invoices with full details
   * Includes: Transaction ID, Date, Total Parcel, Total Amount, Status, Invoice ID,
   * Merchant (Name, Number), Payable Amount, Payment Method
   */
  async getPendingInvoicesList(query: {
    page?: number;
    limit?: number;
    merchantId?: string;
    search?: string;
  }): Promise<{
    invoices: any[];
    total: number;
    summary: any;
  }> {
    const { page = 1, limit = 10, merchantId, search } = query;

    // Build query for pending invoices (UNPAID or PROCESSING)
    const queryBuilder = this.merchantInvoiceRepository
      .createQueryBuilder('invoice')
      .leftJoinAndSelect('invoice.merchant', 'merchant')
      .leftJoinAndSelect('invoice.merchantProfile', 'merchantProfile')
      .leftJoinAndSelect('merchantProfile.user', 'merchantUser')
      .leftJoinAndSelect('invoice.payoutMethod', 'payoutMethod')
      .where('invoice.invoice_status IN (:...statuses)', {
        statuses: [InvoiceStatus.UNPAID, InvoiceStatus.PROCESSING],
      });

    // Apply filters
    if (merchantId) {
      queryBuilder.andWhere('invoice.merchant_id = :merchantId', {
        merchantId,
      });
    }

    if (search) {
      queryBuilder.andWhere(
        '(invoice.invoice_no ILIKE :search OR invoice.transaction_id ILIKE :search OR merchant.full_name ILIKE :search OR merchant.phone ILIKE :search)',
        { search: `%${search}%` },
      );
    }

    // Get total count before pagination
    const totalCount = await queryBuilder.getCount();

    // Apply pagination and ordering
    queryBuilder
      .orderBy('invoice.created_at', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const invoices = await queryBuilder.getMany();

    // Transform invoices to response format
    const invoicesList = invoices.map((invoice) => {
      // Get payment method details
      let paymentMethodInfo: any = null;
      if (invoice.payoutMethod) {
        const pm = invoice.payoutMethod;
        paymentMethodInfo = {
          id: pm.id,
          method_type: pm.method_type,
          is_default: pm.is_default,
          details: this.getPaymentMethodDetails(pm),
        };
      }

      // Get merchant info from merchantProfile or merchant user
      const merchantName =
        invoice.merchantProfile?.user?.full_name ||
        invoice.merchant?.user?.full_name ||
        'N/A';
      const merchantPhone =
        invoice.merchantProfile?.user?.phone ||
        invoice.merchant?.user?.phone ||
        'N/A';

      return {
        invoice_id: invoice.id,
        invoice_no: invoice.invoice_no,
        transaction_id: invoice.transaction_id || invoice.invoice_no,
        date: invoice.created_at,
        merchant: {
          id: invoice.merchant_id,
          profile_id: invoice.merchant_profile_id,
          name: merchantName,
          phone: merchantPhone,
        },
        total_parcel: invoice.total_parcels,
        total_amount: Number(invoice.total_cod_collected),
        status: invoice.invoice_status,
        payable_amount: Number(invoice.payable_amount),
        payment_method: paymentMethodInfo,
        breakdown: {
          total_cod_amount: Number(invoice.total_cod_amount),
          total_cod_collected: Number(invoice.total_cod_collected),
          total_delivery_charges: Number(invoice.total_delivery_charges),
          total_return_charges: Number(invoice.total_return_charges),
          delivered_count: invoice.delivered_count,
          partial_delivery_count: invoice.partial_delivery_count,
          returned_count: invoice.returned_count,
          paid_return_count: invoice.paid_return_count,
        },
      };
    });

    // Calculate summary for ALL pending invoices
    const allPendingInvoices = await this.merchantInvoiceRepository.find({
      where: {
        invoice_status: In([InvoiceStatus.UNPAID, InvoiceStatus.PROCESSING]),
      },
    });

    const summary = {
      total_invoices: totalCount,
      total_unpaid: allPendingInvoices.filter(
        (i) => i.invoice_status === InvoiceStatus.UNPAID,
      ).length,
      total_processing: allPendingInvoices.filter(
        (i) => i.invoice_status === InvoiceStatus.PROCESSING,
      ).length,
      total_parcels: allPendingInvoices.reduce(
        (sum, i) => sum + i.total_parcels,
        0,
      ),
      total_collected_amount: allPendingInvoices.reduce(
        (sum, i) => sum + Number(i.total_cod_collected),
        0,
      ),
      total_delivery_charges: allPendingInvoices.reduce(
        (sum, i) => sum + Number(i.total_delivery_charges),
        0,
      ),
      total_return_charges: allPendingInvoices.reduce(
        (sum, i) => sum + Number(i.total_return_charges),
        0,
      ),
      total_payable: allPendingInvoices.reduce(
        (sum, i) => sum + Number(i.payable_amount),
        0,
      ),
    };

    return {
      invoices: invoicesList,
      total: totalCount,
      summary,
    };
  }

  /**
   * Get merchant payment dashboard
   * Shows: Total Earning, Last Paid at, Available Balance
   */
  async getMerchantPaymentDashboard(merchantUserId: string): Promise<any> {
    // Get user info
    const user = await this.userRepository.findOne({
      where: { id: merchantUserId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Get merchant profile
    const merchant = await this.merchantRepository.findOne({
      where: { user_id: merchantUserId },
    });

    // Get Real-Time Finance Record (The Source of Truth)
    // This record includes the negative balance from Advance Payments
    const finance =
      await this.merchantFinanceService.getOrCreateFinance(merchantUserId);

    // CURRENT LEDGER BALANCE
    // This balance is: (Earnings from Parcels) - (Withdrawals) - (Advance Payments)
    const ledgerBalance = Number(finance.current_balance);

    // Get all invoices for this merchant
    const allInvoices = await this.merchantInvoiceRepository.find({
      where: { merchant_id: merchantUserId },
      relations: ['payoutMethod'],
      order: { created_at: 'DESC' },
    });

    // Separate invoices by status
    const paidInvoices = allInvoices.filter(
      (inv) => inv.invoice_status === InvoiceStatus.PAID,
    );
    const unpaidInvoices = allInvoices.filter(
      (inv) => inv.invoice_status === InvoiceStatus.UNPAID,
    );
    const processingInvoices = allInvoices.filter(
      (inv) => inv.invoice_status === InvoiceStatus.PROCESSING,
    );

    // // Calculate Total Earning (from PAID invoices)
    // const totalEarning = paidInvoices.reduce(
    //   (sum, inv) => sum + Number(inv.payable_amount),
    //   0,
    // );

    // Calculate invoice totals
    const totalEarning = Number(finance.total_earned); // Use lifetime stats from finance entity

    // Calculate amounts in pending invoices
    const invoicedUnpaid = unpaidInvoices.reduce(
      (sum, inv) => sum + Number(inv.payable_amount),
      0,
    );
    const invoicedProcessing = processingInvoices.reduce(
      (sum, inv) => sum + Number(inv.payable_amount),
      0,
    );

    // Get eligible parcels that are NOT yet invoiced
    const eligibleParcels = merchant ? await this.getEligibleParcels(merchant.id) : [];
    const uninvoicedAmount = eligibleParcels.reduce((sum, parcel) => {
      const breakdown =
        this.invoiceCalculationService.calculateParcelBreakdown(parcel);
      return sum + breakdown.net_payable;
    }, 0);

    // Determine "Available Balance" for Withdrawal
    // If we use the Ledger Balance, it naturally accounts for everything.
    // However, pending parcels (uninvoiced) might not be in 'current_balance' yet
    // depending on your specific implementation of 'recordParcelTransaction'.
    // Assuming 'recordParcelTransaction' adds to 'current_balance' (or pending_balance) immediately upon delivery:
    // The safest "Available" is the finance record's current balance
    const availableBalance = ledgerBalance;

    // // Available Balance = uninvoiced + unpaid invoices + processing invoices
    // const availableBalance =
    //   uninvoicedAmount + invoicedUnpaid + invoicedProcessing;

    // Pending Clearance = unpaid + processing invoices
    const pendingClearance = invoicedUnpaid + invoicedProcessing;

    // Get Last Paid info
    const lastPaidInvoice =
      paidInvoices.length > 0
        ? paidInvoices.sort(
            (a, b) =>
              new Date(b.paid_at!).getTime() - new Date(a.paid_at!).getTime(),
          )[0]
        : null;

    // // Get parcel statistics
    // const deliveredStatuses = [
    //   ParcelStatus.DELIVERED,
    //   ParcelStatus.PARTIAL_DELIVERY,
    //   ParcelStatus.EXCHANGE,
    // ];
    // const returnedStatuses = [
    //   ParcelStatus.RETURNED,
    //   ParcelStatus.PAID_RETURN,
    //   ParcelStatus.RETURNED_TO_HUB,
    //   ParcelStatus.RETURN_TO_MERCHANT,
    // ];

    // const deliveredCount = await this.parcelRepository.count({
    //   where: {
    //     merchant_id: merchantUserId,
    //     status: In(deliveredStatuses),
    //   },
    // });

    // const returnedCount = await this.parcelRepository.count({
    //   where: {
    //     merchant_id: merchantUserId,
    //     status: In(returnedStatuses),
    //   },
    // });

    // 7. Get Parcel Statistics
    const deliveredCount = finance.total_parcels_delivered;
    const returnedCount = finance.total_parcels_returned;

    // Get recent payments (last 5 paid invoices)
    const recentPayments = paidInvoices
      .sort(
        (a, b) =>
          new Date(b.paid_at!).getTime() - new Date(a.paid_at!).getTime(),
      )
      .slice(0, 5)
      .map((inv) => ({
        invoice_id: inv.id,
        invoice_no: inv.invoice_no,
        amount: Number(inv.payable_amount),
        paid_at: inv.paid_at,
        payment_reference: inv.payment_reference,
      }));

    return {
      merchant: {
        id: merchant?.id || null,
        user_id: user.id,
        name: user.full_name,
        phone: user.phone,
        email: user.email,
      },

      payment_summary: {
        total_earning: totalEarning,
        available_balance: availableBalance,
        pending_clearance: pendingClearance,
        last_paid_at: lastPaidInvoice?.paid_at || null,
        last_paid_amount: lastPaidInvoice
          ? Number(lastPaidInvoice.payable_amount)
          : null,
      },

      balance_breakdown: {
        uninvoiced_amount: uninvoicedAmount,
        invoiced_unpaid: invoicedUnpaid,
        invoiced_processing: invoicedProcessing,
        ledger_balance: ledgerBalance,
      },

      statistics: {
        total_invoices: allInvoices.length,
        paid_invoices: paidInvoices.length,
        unpaid_invoices: unpaidInvoices.length,
        processing_invoices: processingInvoices.length,
        total_parcels_delivered: deliveredCount,
        total_parcels_returned: returnedCount,
      },

      recent_payments: recentPayments,
    };
  }

  /**
   * Get merchant payment history with pagination and filtering
   */
  async getMerchantPaymentHistory(
    merchantId: string,
    query: {
      page?: number;
      limit?: number;
      from_date?: string;
      to_date?: string;
      status?: InvoiceStatus;
      invoiceId?: string;
    },
  ): Promise<any> {
    const { page = 1, limit = 10, from_date, to_date, status, invoiceId } = query;

    // Build query
    const queryBuilder = this.merchantInvoiceRepository
      .createQueryBuilder('invoice')
      .leftJoinAndSelect('invoice.payoutMethod', 'payoutMethod')
      .leftJoinAndSelect('invoice.paidByUser', 'paidByUser')
      .where('invoice.merchant_id = :merchantId', { merchantId });

    if (invoiceId) {
      queryBuilder.andWhere(invoiceReferenceCondition, { invoiceId });
    }

    // Apply status filter
    if (status) {
      queryBuilder.andWhere('invoice.invoice_status = :status', { status });
    }

    // Apply date filters
    if (from_date) {
      queryBuilder.andWhere('invoice.created_at >= :from_date', { from_date });
    }
    if (to_date) {
      queryBuilder.andWhere('invoice.created_at <= :to_date', { to_date });
    }

    // Get total count
    const total = await queryBuilder.getCount();

    // Apply pagination
    queryBuilder
      .orderBy('invoice.created_at', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const invoices = await queryBuilder.getMany();

    // Transform to response format
    const payments = invoices.map((invoice) => ({
      invoice_id: invoice.id,
      invoice_no: invoice.invoice_no,
      transaction_id: invoice.transaction_id,
      date: invoice.created_at,
      total_parcels: invoice.total_parcels,
      total_cod_collected: Number(invoice.total_cod_collected),
      total_delivery_charges: Number(invoice.total_delivery_charges),
      total_return_charges: Number(invoice.total_return_charges),
      payable_amount: Number(invoice.payable_amount),
      status: invoice.invoice_status,
      paid_at: invoice.paid_at,
      payment_reference: invoice.payment_reference,
      payment_method: invoice.payoutMethod
        ? {
            type: invoice.payoutMethod.method_type,
            details: this.getPaymentMethodDetails(invoice.payoutMethod),
          }
        : null,
    }));

    // Calculate summary for all matching invoices (not just current page)
    const allMatchingInvoices = await this.merchantInvoiceRepository
      .createQueryBuilder('invoice')
      .where('invoice.merchant_id = :merchantId', { merchantId })
      .getMany();

    const summary = {
      total_paid: allMatchingInvoices
        .filter((inv) => inv.invoice_status === InvoiceStatus.PAID)
        .reduce((sum, inv) => sum + Number(inv.payable_amount), 0),
      total_pending: allMatchingInvoices
        .filter((inv) => inv.invoice_status === InvoiceStatus.UNPAID)
        .reduce((sum, inv) => sum + Number(inv.payable_amount), 0),
      total_processing: allMatchingInvoices
        .filter((inv) => inv.invoice_status === InvoiceStatus.PROCESSING)
        .reduce((sum, inv) => sum + Number(inv.payable_amount), 0),
    };

    return {
      payments,
      pagination: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
      summary,
    };
  }

  /**
   * Get admin view of all merchants' payment summary
   * For admin to see overview of merchant payments
   */
  async getAdminMerchantPaymentSummary(query: {
    page?: number;
    limit?: number;
    search?: string;
    has_pending_balance?: boolean;
  }): Promise<any> {
    const { page = 1, limit = 10, search, has_pending_balance } = query;

    // Get all merchants with their user info
    const merchantQueryBuilder = this.merchantRepository
      .createQueryBuilder('merchant')
      .leftJoinAndSelect('merchant.user', 'user');

    if (search) {
      merchantQueryBuilder.andWhere(
        '(user.full_name ILIKE :search OR user.phone ILIKE :search)',
        { search: `%${search}%` },
      );
    }

    const [merchants, totalMerchants] = await merchantQueryBuilder
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    // For each merchant, calculate payment summary
    const merchantSummaries = await Promise.all(
      merchants.map(async (merchant) => {
        // Get invoices for this merchant
        const invoices = await this.merchantInvoiceRepository.find({
          where: { merchant_id: merchant.user_id },
        });

        const paidInvoices = invoices.filter(
          (inv) => inv.invoice_status === InvoiceStatus.PAID,
        );
        const unpaidInvoices = invoices.filter(
          (inv) => inv.invoice_status === InvoiceStatus.UNPAID,
        );
        const processingInvoices = invoices.filter(
          (inv) => inv.invoice_status === InvoiceStatus.PROCESSING,
        );

        const totalEarning = paidInvoices.reduce(
          (sum, inv) => sum + Number(inv.payable_amount),
          0,
        );
        const pendingBalance =
          unpaidInvoices.reduce(
            (sum, inv) => sum + Number(inv.payable_amount),
            0,
          ) +
          processingInvoices.reduce(
            (sum, inv) => sum + Number(inv.payable_amount),
            0,
          );

        // Get eligible parcels not yet invoiced
        const eligibleParcels = await this.getEligibleParcels(merchant.id);
        const uninvoicedAmount = eligibleParcels.reduce((sum, parcel) => {
          const breakdown =
            this.invoiceCalculationService.calculateParcelBreakdown(parcel);
          return sum + breakdown.net_payable;
        }, 0);

        const availableBalance = uninvoicedAmount + pendingBalance;

        // Get last paid date
        const lastPaidInvoice =
          paidInvoices.length > 0
            ? paidInvoices.sort(
                (a, b) =>
                  new Date(b.paid_at!).getTime() -
                  new Date(a.paid_at!).getTime(),
              )[0]
            : null;

        return {
          merchant_id: merchant.id,
          user_id: merchant.user_id,
          name: merchant.user?.full_name || 'N/A',
          phone: merchant.user?.phone || 'N/A',
          total_earning: totalEarning,
          available_balance: availableBalance,
          pending_invoices: unpaidInvoices.length + processingInvoices.length,
          last_paid_at: lastPaidInvoice?.paid_at || null,
          last_paid_amount: lastPaidInvoice
            ? Number(lastPaidInvoice.payable_amount)
            : null,
          uninvoiced_parcels: eligibleParcels.length,
        };
      }),
    );

    // Filter by pending balance if requested
    let filteredSummaries = merchantSummaries;
    if (has_pending_balance) {
      filteredSummaries = merchantSummaries.filter(
        (m) => m.available_balance > 0,
      );
    }

    // Calculate grand totals
    const grandTotals = {
      total_merchants: filteredSummaries.length,
      total_earning: filteredSummaries.reduce(
        (sum, m) => sum + m.total_earning,
        0,
      ),
      total_available_balance: filteredSummaries.reduce(
        (sum, m) => sum + m.available_balance,
        0,
      ),
      total_pending_invoices: filteredSummaries.reduce(
        (sum, m) => sum + m.pending_invoices,
        0,
      ),
    };

    return {
      merchants: filteredSummaries,
      pagination: {
        total: totalMerchants,
        page,
        limit,
        total_pages: Math.ceil(totalMerchants / limit),
      },
      summary: grandTotals,
    };
  }

  /**
   * Helper method to get payment method details based on type
   */
  private getPaymentMethodDetails(payoutMethod: MerchantPayoutMethod): any {
    switch (payoutMethod.method_type) {
      case 'BANK_ACCOUNT':
        return {
          bank_name: payoutMethod.bank_name,
          branch_name: payoutMethod.branch_name,
          account_holder_name: payoutMethod.account_holder_name,
          account_number: payoutMethod.account_number,
          routing_number: payoutMethod.routing_number,
        };
      case 'BKASH':
        return {
          bkash_number: payoutMethod.bkash_number,
          bkash_account_holder_name: payoutMethod.bkash_account_holder_name,
          bkash_account_type: payoutMethod.bkash_account_type,
        };
      case 'NAGAD':
        return {
          nagad_number: payoutMethod.nagad_number,
          nagad_account_holder_name: payoutMethod.nagad_account_holder_name,
          nagad_account_type: payoutMethod.nagad_account_type,
        };
      case 'CASH':
        return { type: 'CASH' };
      default:
        return null;
    }
  }
}
