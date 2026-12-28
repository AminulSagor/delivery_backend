import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  JoinColumn,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';
import { Merchant } from '../../merchant/entities/merchant.entity';
import { Store } from '../../stores/entities/store.entity';
import { CoverageArea } from '../../coverage-areas/entities/coverage-area.entity';
import { Customer } from '../../customer/entities/customer.entity';
import { PickupRequest } from '../../pickup-requests/entities/pickup-request.entity';
import { Rider } from '../../riders/entities/rider.entity';
import { Hub } from '../../hubs/entities/hub.entity';
import { ParcelType } from '../../common/enums/parcel-type.enum';
import { DeliveryType } from '../../common/enums/delivery-type.enum';
import { DeliveryProvider } from '../../common/enums/delivery-provider.enum';
import { FinancialStatus } from '../../common/enums/financial-status.enum';
import { ThirdPartyProvider } from '../../third-party-providers/entities/third-party-provider.entity';
import type { ParcelTrackingContext } from '../parcel-tracking.types';
import type { ParcelTrackingEvent } from './parcel-tracking-event.entity';

export enum ParcelStatus {
  PENDING = 'PENDING',
  PICKED_UP = 'PICKED_UP',
  IN_HUB = 'IN_HUB',
  ASSIGNED_TO_RIDER = 'ASSIGNED_TO_RIDER',
  ASSIGNED_TO_THIRD_PARTY = 'ASSIGNED_TO_THIRD_PARTY',
  OUT_FOR_DELIVERY = 'OUT_FOR_DELIVERY',
  OUT_FOR_PICKUP = 'OUT_FOR_PICKUP',
  IN_TRANSIT = 'IN_TRANSIT',
  DELIVERED = 'DELIVERED',
  PARTIAL_DELIVERY = 'PARTIAL_DELIVERY',
  EXCHANGE = 'EXCHANGE',
  FAILED_DELIVERY = 'FAILED_DELIVERY',
  RETURNED_TO_HUB = 'RETURNED_TO_HUB',
  CANCELLED = 'CANCELLED',
  RETURNED = 'RETURNED',
  PAID_RETURN = 'PAID_RETURN',
  RETURN_TO_MERCHANT = 'RETURN_TO_MERCHANT',
  DELIVERY_RESCHEDULED = 'DELIVERY_RESCHEDULED',
}

export enum ParcelIssueType {
  INCORRECT_PHONE = 'INCORRECT_PHONE',
  WRONG_ADDRESS = 'WRONG_ADDRESS',
  INCORRECT_ADDRESS = 'INCORRECT_ADDRESS',
  NOT_AVAILABLE = 'NOT_AVAILABLE',
  PARCEL_DAMAGED = 'DAMAGED',
  FRAUD = 'FRAUD',
  COD_AMOUNT_MISMATCH = 'COD_AMOUNT_MISMATCH',
  CUSTOMER_REFUSED_TO_PAY = 'CUSTOMER_REFUSED_TO_PAY',
  OTHER = 'OTHER',
}
/**
 * Rider-selectable delivery outcome statuses
 * These are the statuses a rider can select when completing a delivery
 */

export const RIDER_DELIVERY_STATUSES = [
  ParcelStatus.DELIVERED,
  ParcelStatus.PARTIAL_DELIVERY,
  ParcelStatus.EXCHANGE,
  ParcelStatus.DELIVERY_RESCHEDULED,
  ParcelStatus.PAID_RETURN,
  ParcelStatus.RETURNED,
] as const;

export type RiderDeliveryStatus = (typeof RIDER_DELIVERY_STATUSES)[number];

/**
 * Statuses that always require a reason (regardless of amount match)
 */
export const REASON_REQUIRED_STATUSES = [
  ParcelStatus.PARTIAL_DELIVERY,
  ParcelStatus.EXCHANGE,
  ParcelStatus.DELIVERY_RESCHEDULED,
  ParcelStatus.PAID_RETURN,
  ParcelStatus.RETURNED,
] as const;

export enum PaymentStatus {
  UNPAID = 'UNPAID',
  PAID = 'PAID',
  COD_COLLECTED = 'COD_COLLECTED',
}

export enum HubConfirmationStatus {
  PENDING = 'PENDING',
  CONFIRMED = 'CONFIRMED',
}

export enum CodStatus {
  PENDING = 'PENDING',
  COLLECTED = 'COLLECTED',
  REFUNDED = 'REFUNDED',
  NOT_APPLICABLE = 'NOT_APPLICABLE',
}

@Entity('parcels')
@Index(['store_id', 'status'])
@Index(['parcel_tx_id'], { unique: true })
@Index('UQ_parcels_merchant_creation_request', ['merchant_id', 'creation_request_key'], {
  unique: true,
  where: '"creation_request_key" IS NOT NULL',
})
export class Parcel {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid', nullable: true })
  customer_id: string | null;

  @ManyToOne(() => Customer, { nullable: true })
  @JoinColumn({ name: 'customer_id' })
  customer: Customer | null;

  // ===== MERCHANT & STORE INFORMATION =====
  @Column({ type: 'uuid' })
  merchant_id: string;

  @ManyToOne(() => Merchant, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'merchant_id' })
  merchant: Merchant;

  @Column({ type: 'uuid', nullable: true })
  store_id: string | null;

  @ManyToOne(() => Store, { onDelete: 'SET NULL' })
  @JoinColumn({ name: 'store_id' })
  store: Store;

  // ===== PICKUP REQUEST =====
  @Column({ type: 'uuid', nullable: true })
  pickup_request_id: string | null;

  @ManyToOne(() => PickupRequest, (pickupRequest) => pickupRequest.parcels, {
    onDelete: 'SET NULL',
  })
  @JoinColumn({ name: 'pickup_request_id' })
  pickupRequest: PickupRequest | null;

  // ===== TRACKING & IDENTIFICATION =====
  @Column({ type: 'varchar', length: 50, unique: true })
  tracking_number: string;

  @Column({ type: 'varchar', length: 20, unique: true, nullable: true })
  parcel_tx_id: string | null; // Display ID like #139679

  @Column({ type: 'varchar', length: 100, nullable: true })
  merchant_order_id: string | null;

  @Column({ type: 'uuid', nullable: true, select: false })
  creation_request_key: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true, select: false })
  creation_request_fingerprint: string | null;

  // ===== DELIVERY AREA (Merchant's pickup location) =====
  @Column({ type: 'text' })
  delivery_area: string;

  // ===== CUSTOMER INFORMATION =====
  @Column({ type: 'uuid', nullable: true })
  delivery_coverage_area_id: string | null;

  @ManyToOne(() => CoverageArea, { onDelete: 'SET NULL' })
  @JoinColumn({ name: 'delivery_coverage_area_id' })
  delivery_coverage_area: CoverageArea;

  @Column({ type: 'varchar', length: 255 })
  customer_name: string;

  @Column({ type: 'varchar', length: 20 })
  customer_phone: string;

  @Column({ type: 'varchar', length: 20, nullable: true })
  customer_secondary_phone: string | null;

  @Column({ type: 'text' })
  customer_address: string;

  // ===== PARCEL DETAILS =====
  @Column({ type: 'varchar', length: 255, nullable: true })
  product_description: string | null;

  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  product_price: number;

  @Column({ type: 'decimal', precision: 5, scale: 2, default: 0 })
  product_weight: number;

  @Column({ type: 'integer', default: 1 })
  quantity: number;

  @Column({ type: 'smallint', nullable: true })
  parcel_type: ParcelType | null;

  // ===== PRICING & CHARGES =====
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  delivery_charge: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  weight_charge: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  cod_charge: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  total_charge: number;

  @Column({ type: 'boolean', default: false })
  is_cod: boolean; // Auto-set based on cod_amount > 0

  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  cod_amount: number;

  @Column({ type: 'boolean', default: false })
  is_exchange: boolean; // True if this is an exchange parcel

  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  receivable_amount: number; // Amount merchant receives = product_price - total_charge

  // ===== FINANCIAL TRACKING (Enhanced for Invoice System) =====
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  cod_collected_amount: number; // Actual collected (from delivery_verification)

  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  return_charge: number; // Calculated return charge

  @Column({ type: 'boolean', default: true })
  delivery_charge_applicable: boolean;

  @Column({ type: 'boolean', default: false })
  return_charge_applicable: boolean;

  // Financial Status (separate from parcel status)
  // CRITICAL: Must never be NULL - always defaults to PENDING
  @Column({
    type: 'enum',
    enum: FinancialStatus,
    default: FinancialStatus.PENDING,
    nullable: false,
  })
  financial_status: FinancialStatus = FinancialStatus.PENDING;

  // Invoice Linkage (CRITICAL for preventing double payment)
  @Column({ type: 'uuid', nullable: true })
  invoice_id: string | null;

  // Clearance Tracking
  @Column({ type: 'boolean', default: false })
  clearance_required: boolean;

  @Column({ type: 'boolean', default: false })
  clearance_done: boolean;

  @Column({ type: 'uuid', nullable: true })
  clearance_invoice_id: string | null;

  // Enhanced Payment Tracking
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  paid_amount: number | null; // Actual amount paid in invoice

  // ===== PRICE CHANGE TRACKING =====
  @Column({ type: 'boolean', default: false })
  is_price_changed: boolean;

  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  original_product_price: number | null;

  @Column({ type: 'timestamp', nullable: true })
  price_changed_at: Date | null;

  // ===== STATUS & TRACKING =====
  @Column({
    type: 'enum',
    enum: ParcelStatus,
    default: ParcelStatus.PENDING,
  })
  status: ParcelStatus;

  @Column({
    type: 'enum',
    enum: PaymentStatus,
    default: PaymentStatus.UNPAID,
  })
  payment_status: PaymentStatus;

  // ===== MERCHANT PAYMENT TRACKING =====
  @Column({ type: 'boolean', default: false })
  paid_to_merchant: boolean;

  @Column({ type: 'timestamp', nullable: true })
  paid_to_merchant_at: Date | null;

  // ===== COD CLEARANCE TRACKING =====
  @Column({ type: 'timestamp', nullable: true })
  cod_cleared_at: Date | null; // When rider cleared COD with hub manager

  /** COD settlement state, intentionally separate from parcel.status. */
  @Column({ type: 'varchar', length: 20, nullable: true })
  cod_status: CodStatus | null;

  @Column({ type: 'smallint', default: 1 })
  delivery_type: DeliveryType;

  // ===== RIDER ASSIGNMENT =====
  @Column({ type: 'uuid', nullable: true })
  assigned_rider_id: string | null;

  @ManyToOne(() => Rider, (rider) => rider.assignedParcels, {
    onDelete: 'SET NULL',
  })
  @JoinColumn({ name: 'assigned_rider_id' })
  assignedRider: Rider | null;

  @Column({ type: 'timestamp', nullable: true })
  assigned_at: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  rider_accepted_at: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  out_for_delivery_at: Date | null;

  // ===== RESCHEDULE TRACKING =====
  @Column({ type: 'smallint', default: 0 })
  reschedule_count: number;

  /** Latest delivery outcome submitted by a rider. */
  @Column({ type: 'varchar', length: 50, nullable: true })
  rider_action_status: ParcelStatus | null;

  /** Rider who submitted rider_action_status (kept for task history). */
  @Column({ type: 'uuid', nullable: true })
  rider_action_rider_id: string | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  hub_confirmation_status: HubConfirmationStatus | null;

  @Column({ type: 'timestamp', nullable: true })
  rider_action_at: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  hub_confirmed_at: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  completed_at: Date | null;

  // ===== SPECIAL INSTRUCTIONS & NOTES =====
  @Column({ type: 'text', nullable: true })
  special_instructions: string | null;

  @Column({ type: 'text', nullable: true })
  admin_notes: string | null;

  @Column({ type: 'text', nullable: true })
  return_reason: string | null;

  // ===== HUB TRANSFER TRACKING =====
  @Column({ type: 'uuid', nullable: true })
  current_hub_id: string | null;

  @ManyToOne(() => Hub, { onDelete: 'SET NULL' })
  @JoinColumn({ name: 'current_hub_id' })
  currentHub: Hub | null;

  @Column({ type: 'uuid', nullable: true })
  origin_hub_id: string | null;

  @ManyToOne(() => Hub, { onDelete: 'SET NULL' })
  @JoinColumn({ name: 'origin_hub_id' })
  originHub: Hub | null;

  @Column({ type: 'uuid', nullable: true })
  destination_hub_id: string | null;

  @ManyToOne(() => Hub, { onDelete: 'SET NULL' })
  @JoinColumn({ name: 'destination_hub_id' })
  destinationHub: Hub | null;

  @Column({ type: 'boolean', default: false })
  is_inter_hub_transfer: boolean;

  @Column({ type: 'timestamp', nullable: true })
  transferred_at: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  received_at_destination_hub: Date | null;

  @Column({ type: 'text', nullable: true })
  transfer_notes: string | null;

  // ===== THIRD PARTY DELIVERY =====
  @Column({
    type: 'enum',
    enum: DeliveryProvider,
    default: DeliveryProvider.INTERNAL,
  })
  delivery_provider: DeliveryProvider;

  @Column({ type: 'uuid', nullable: true })
  third_party_provider_id: string | null;

  @ManyToOne(() => ThirdPartyProvider, { onDelete: 'SET NULL' })
  @JoinColumn({ name: 'third_party_provider_id' })
  thirdPartyProvider: ThirdPartyProvider | null;

  // ===== ISSUE REPORTING =====
  @Column({
    type: 'enum',
    enum: ParcelIssueType,
    nullable: true,
  })
  issue_type: ParcelIssueType | null;

  @Column({ type: 'text', nullable: true })
  issue_description: string | null;

  @Column({ type: 'uuid', nullable: true })
  issue_reported_by_id: string | null; // ID of Rider or User who reported it

  @Column({ type: 'timestamp', nullable: true })
  issue_reported_at: Date | null;

  @Column({ type: 'boolean', default: false })
  is_issue_resolved: boolean;

  // ===== CARRYBEE SPECIFIC =====
  @Column({ type: 'varchar', length: 100, nullable: true })
  carrybee_consignment_id: string | null;

  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  carrybee_delivery_fee: number | null;

  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  carrybee_cod_fee: number | null;

  @Column({ type: 'timestamp', nullable: true })
  assigned_to_carrybee_at: Date | null;

  // Recipient/Delivery location for Carrybee
  @Column({ type: 'int', nullable: true })
  recipient_carrybee_city_id: number | null;

  @Column({ type: 'int', nullable: true })
  recipient_carrybee_zone_id: number | null;

  @Column({ type: 'int', nullable: true })
  recipient_carrybee_area_id: number | null;

  // ===== RETURN PARCEL TRACKING =====
  @Column({ type: 'uuid', nullable: true })
  original_parcel_id: string | null;

  @ManyToOne(() => Parcel, { onDelete: 'SET NULL' })
  @JoinColumn({ name: 'original_parcel_id' })
  originalParcel: Parcel | null;

  returnParcels: Parcel[];

  @Column({ type: 'boolean', default: false })
  is_return_parcel: boolean;

  tracking_events: ParcelTrackingEvent[];

  /**
   * Per-operation context consumed by ParcelTrackingSubscriber. It is not a
   * database column and therefore never changes the parcel response or schema.
   */
  tracking_context?: ParcelTrackingContext;

  // ===== TIMESTAMPS =====
  @Column({ type: 'timestamp', nullable: true })
  picked_up_at: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  received_at: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  delivered_at: Date | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
