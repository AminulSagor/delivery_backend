import { ParcelStatus } from './entities/parcel.entity';

export const PARCEL_RECEIPT_STATUSES: readonly ParcelStatus[] = [
  ParcelStatus.PENDING,
  ParcelStatus.OUT_FOR_PICKUP,
  ParcelStatus.PICKED_UP,
];
