import { SelectQueryBuilder } from 'typeorm';
import {
  CodStatus,
  HubConfirmationStatus,
  Parcel,
  ParcelStatus,
} from './entities/parcel.entity';

export const riderCashStatuses = [
  ParcelStatus.DELIVERED,
  ParcelStatus.PARTIAL_DELIVERY,
  ParcelStatus.EXCHANGE,
  ParcelStatus.PAID_RETURN,
];

const confirmableStatuses = [
  ...riderCashStatuses,
  ParcelStatus.RETURNED,
  ParcelStatus.DELIVERY_RESCHEDULED,
  ParcelStatus.RETURN_TO_MERCHANT,
  ParcelStatus.CANCELLED,
];

export const riderCashActionSql =
  'COALESCE(parcel.rider_action_status, parcel.status::text)';

// Callers also scope the query to the current Hub and assigned Rider.
export function riderCashConfirmationCondition(
  query: SelectQueryBuilder<Parcel>,
) {
  query.setParameters({
    confirmableStatuses,
    legacyCashStatuses: riderCashStatuses,
    pendingCashConfirmation: HubConfirmationStatus.PENDING,
  });
  return `(parcel.cod_cleared_at IS NULL AND (
    (parcel.hub_confirmation_status = :pendingCashConfirmation
      AND ${riderCashActionSql} IN (:...confirmableStatuses)
      AND (parcel.rider_action_rider_id IS NULL OR parcel.rider_action_rider_id = parcel.assigned_rider_id))
    OR (parcel.hub_confirmation_status IS NULL AND parcel.status IN (:...legacyCashStatuses))
  ))`;
}

export function canConfirmRiderCash(parcel: Parcel) {
  if (parcel.cod_cleared_at) return false;
  if (parcel.hub_confirmation_status === HubConfirmationStatus.PENDING) {
    return (
      confirmableStatuses.includes(
        parcel.rider_action_status || parcel.status,
      ) &&
      (!parcel.rider_action_rider_id ||
        parcel.rider_action_rider_id === parcel.assigned_rider_id)
    );
  }
  return (
    !parcel.hub_confirmation_status && riderCashStatuses.includes(parcel.status)
  );
}

export function riderCashAction(parcel: Parcel) {
  return parcel.hub_confirmation_status === HubConfirmationStatus.PENDING
    ? parcel.rider_action_status || parcel.status
    : parcel.status;
}

export function expectedRiderCash(parcel: Parcel) {
  return riderCashStatuses.includes(riderCashAction(parcel)) &&
    parcel.cod_status !== CodStatus.REFUNDED
    ? Number(parcel.cod_collected_amount ?? 0)
    : 0;
}
