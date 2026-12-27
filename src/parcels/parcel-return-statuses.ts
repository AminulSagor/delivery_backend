import { ParcelStatus } from './entities/parcel.entity';

export const COMPLETED_PARCEL_STATUSES = [
  ParcelStatus.DELIVERED,
  ParcelStatus.PARTIAL_DELIVERY,
  ParcelStatus.EXCHANGE,
  ParcelStatus.PAID_RETURN,
  ParcelStatus.RETURNED,
  ParcelStatus.RETURN_TO_MERCHANT,
];

export const UNPROCESSED_DELIVERY_OUTCOMES = [
  ParcelStatus.PARTIAL_DELIVERY,
  ParcelStatus.EXCHANGE,
  ParcelStatus.PAID_RETURN,
  ParcelStatus.RETURNED,
];

export const RETURN_TO_MERCHANT_SOURCE_STATUSES = [
  ...UNPROCESSED_DELIVERY_OUTCOMES,
  ParcelStatus.RETURNED_TO_HUB,
];
