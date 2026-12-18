import { ParcelStatus } from './entities/parcel.entity';

export const MERCHANT_ACTIVE_PARCEL_STATUSES = [
  ParcelStatus.ASSIGNED_TO_RIDER,
  ParcelStatus.IN_HUB,
  ParcelStatus.IN_TRANSIT,
  ParcelStatus.DELIVERY_RESCHEDULED,
] as const;

export type MerchantActiveParcelStatus =
  (typeof MERCHANT_ACTIVE_PARCEL_STATUSES)[number];
