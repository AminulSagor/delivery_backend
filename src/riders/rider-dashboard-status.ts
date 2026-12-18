import { ParcelStatus } from '../parcels/entities/parcel.entity';

export enum RiderDashboardStatus {
  ALL = 'all',
  ON_DUTY = 'on_duty',
  BREAK = 'break',
  LEAVE = 'leave',
}

export const RIDER_DASHBOARD_STATUS_LABELS = {
  [RiderDashboardStatus.ALL]: 'All',
  [RiderDashboardStatus.ON_DUTY]: 'On Duty',
  [RiderDashboardStatus.BREAK]: 'Break',
  [RiderDashboardStatus.LEAVE]: 'Leave',
};

export const RIDER_DASHBOARD_ACTIVE_ASSIGNMENT_STATUSES = [
  ParcelStatus.ASSIGNED_TO_RIDER,
  ParcelStatus.OUT_FOR_DELIVERY,
  ParcelStatus.IN_TRANSIT,
  ParcelStatus.DELIVERY_RESCHEDULED,
];
