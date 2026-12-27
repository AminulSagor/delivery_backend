import type { ParcelTrackingEvent } from './entities/parcel-tracking-event.entity';
import { Parcel, ParcelStatus } from './entities/parcel.entity';
import { ParcelTrackingActorType as Actor, ParcelTrackingEventType as Event } from './parcel-tracking.types';

export type TimelineAudience =
  | { role: 'ADMIN' | 'MERCHANT' | 'CUSTOMER' }
  | { role: 'HUB'; hubId: string };

type Stage =
  | 'Created'
  | 'Picked Up'
  | 'At Hub'
  | 'Transferred'
  | 'Assigned'
  | 'Out for Delivery'
  | 'Attempted'
  | 'Rescheduled'
  | 'Returning'
  | 'Returned'
  | 'Delivered'
  | 'Partial Delivery'
  | 'Exchange'
  | 'Cancelled';
type Badge = 'Transfer' | 'Failed' | 'Reschedule' | 'Return';
type EventDisplay = {
  title: string;
  stage?: Stage;
  badge?: Badge;
  internal?: boolean;
};

const events: Record<Event, EventDisplay> = {
  [Event.PARCEL_CREATED]: { title: 'Parcel created', stage: 'Created' },
  [Event.PARCEL_DETAILS_UPDATED]: { title: 'Parcel information updated' },
  [Event.PICKUP_REQUEST_LINKED]: {
    title: 'Pickup request created',
    internal: true,
  },
  [Event.PICKED_UP]: { title: 'Parcel picked up', stage: 'Picked Up' },
  [Event.HUB_RECEIVED]: { title: 'Parcel received at hub', stage: 'At Hub' },
  [Event.HUB_TRANSFER_STARTED]: {
    title: 'Dispatched to another hub',
    stage: 'Transferred',
    badge: 'Transfer',
  },
  [Event.HUB_TRANSFER_RECEIVED]: {
    title: 'Received at destination hub',
    stage: 'Transferred',
    badge: 'Transfer',
  },
  [Event.HUB_CHANGED]: { title: 'Hub updated', internal: true },
  [Event.RIDER_ASSIGNED]: { title: 'Assigned for delivery', stage: 'Assigned' },
  [Event.RIDER_TRANSFERRED]: {
    title: 'Reassigned to another rider',
    stage: 'Assigned',
  },
  [Event.RIDER_UNASSIGNED]: { title: 'Rider unassigned', internal: true },
  [Event.RIDER_ACCEPTED]: {
    title: 'Rider accepted the parcel',
    internal: true,
  },
  [Event.THIRD_PARTY_ASSIGNED]: {
    title: 'Assigned to delivery partner',
    stage: 'Assigned',
  },
  [Event.OUT_FOR_PICKUP]: { title: 'Out for pickup' },
  [Event.OUT_FOR_DELIVERY]: {
    title: 'Out for delivery',
    stage: 'Out for Delivery',
  },
  [Event.DELIVERY_COMPLETED]: { title: 'Parcel delivered', stage: 'Delivered' },
  [Event.PARTIAL_DELIVERY]: {
    title: 'Parcel partially delivered',
    stage: 'Partial Delivery',
  },
  [Event.EXCHANGE_COMPLETED]: {
    title: 'Exchange completed',
    stage: 'Exchange',
  },
  [Event.DELIVERY_FAILED]: {
    title: 'Delivery attempt failed',
    stage: 'Attempted',
    badge: 'Failed',
  },
  [Event.DELIVERY_RESCHEDULED]: {
    title: 'Delivery rescheduled',
    stage: 'Rescheduled',
    badge: 'Reschedule',
  },
  [Event.RETURN_INITIATED]: {
    title: 'Return initiated',
    stage: 'Returning',
    badge: 'Return',
  },
  [Event.PAID_RETURN_INITIATED]: {
    title: 'Paid return initiated',
    stage: 'Returning',
    badge: 'Return',
  },
  [Event.RETURNED_TO_HUB]: {
    title: 'Parcel returned to hub',
    stage: 'Returning',
    badge: 'Return',
  },
  [Event.RETURN_TO_MERCHANT]: {
    title: 'Returning to merchant',
    stage: 'Returning',
    badge: 'Return',
  },
  [Event.RETURN_PARCEL_CREATED]: {
    title: 'Return parcel created',
    stage: 'Returning',
    badge: 'Return',
  },
  [Event.REDELIVERY_PREPARED]: {
    title: 'Parcel prepared for another delivery attempt',
  },
  [Event.ISSUE_REPORTED]: { title: 'Delivery issue reported', internal: true },
  [Event.ISSUE_RESOLVED]: { title: 'Delivery issue resolved', internal: true },
  [Event.ISSUE_REOPENED]: { title: 'Delivery issue reopened', internal: true },
  [Event.ISSUE_CLEARED]: { title: 'Delivery issue cleared', internal: true },
  [Event.CANCELLED]: { title: 'Parcel cancelled', stage: 'Cancelled' },
  [Event.STATUS_CHANGED]: { title: 'Parcel status updated' },
};

const statusChanges: Partial<Record<ParcelStatus, EventDisplay>> = {
  [ParcelStatus.PENDING]: { title: 'Parcel pending' },
  [ParcelStatus.IN_TRANSIT]: { title: 'Parcel in transit' },
};

const merchantReasons = new Set([
  Event.DELIVERY_FAILED,
  Event.DELIVERY_RESCHEDULED,
  Event.RETURN_INITIATED,
  Event.PAID_RETURN_INITIATED,
]);

function isHandover(parcel: Parcel, event: ParcelTrackingEvent) {
  return (
    parcel.is_return_parcel &&
    event.event_type === Event.RETURN_TO_MERCHANT &&
    (event.source === 'RIDER_RETURN_TASK' ||
      (event.source === 'LEGACY_BACKFILL' &&
        parcel.rider_action_status === ParcelStatus.RETURN_TO_MERCHANT &&
        !!parcel.completed_at))
  );
}

type TimelineEntry = { parcel: Parcel; event: ParcelTrackingEvent };

function getEventDisplay(
  parcel: Parcel,
  event: ParcelTrackingEvent,
): EventDisplay {
  if (isHandover(parcel, event)) {
    return {
      title: 'Returned to merchant',
      stage: 'Returned',
      badge: 'Return',
    };
  }
  if (
    event.event_type === Event.RETURN_TO_MERCHANT &&
    event.related_parcel_id
  ) {
    return { title: 'Return journey opened', stage: 'Returning', badge: 'Return' };
  }
  if (event.event_type === Event.STATUS_CHANGED && event.to_status) {
    return statusChanges[event.to_status] ?? events[Event.STATUS_CHANGED];
  }
  return events[event.event_type] ?? { title: 'Parcel updated' };
}

const actorPanels: Record<Actor, string> = {
  [Actor.ADMIN]: 'Admin',
  [Actor.HUB]: 'Hub',
  [Actor.MERCHANT]: 'Merchant',
  [Actor.RIDER]: 'Rider',
  [Actor.SYSTEM]: 'System',
  [Actor.CARRYBEE]: 'Carrybee',
  [Actor.THIRD_PARTY]: 'Delivery partner',
};

function getEventDetails(event: ParcelTrackingEvent, staff: boolean, riderPhones: ReadonlyMap<string, string>) {
  const details: string[] = [];
  if (event.from_hub_name && event.to_hub_name) {
    details.push(`${event.from_hub_name} → ${event.to_hub_name}`);
  } else {
    const hub = event.to_hub_name || event.hub_name || event.from_hub_name;
    if (hub) details.push(hub);
  }
  if (staff && event.rider_name) {
    const phone = event.rider_id ? riderPhones.get(event.rider_id) : undefined;
    details.push(`Rider: ${event.rider_name}${phone ? ` · ${phone}` : ''}`);
  }
  if (staff && event.actor_name) {
    const panel = actorPanels[event.actor_type];
    details.push(`Updated by ${event.actor_name}${panel ? ` (${panel})` : ''}`);
  }
  const reason = event.metadata?.reason;
  if (
    (staff || merchantReasons.has(event.event_type)) &&
    typeof reason === 'string' &&
    reason.trim()
  ) {
    details.push(`Reason: ${reason.trim()}`);
  }
  return details;
}

function parcelReference(parcel: Parcel, isCustomer: boolean) {
  return {
    ...(isCustomer ? {} : { id: parcel.id }),
    parcel_id: parcel.parcel_tx_id || parcel.tracking_number,
    tracking_number: parcel.tracking_number,
  };
}

export function buildParcelTimeline(
  parcel: Parcel,
  linkedReturns: Parcel[],
  entries: TimelineEntry[],
  audience: TimelineAudience,
  riderPhones: ReadonlyMap<string, string> = new Map(),
) {
  const isCustomer = audience.role === 'CUSTOMER';
  const staff = audience.role === 'ADMIN' || audience.role === 'HUB';
  const parcelOrder = new Map(
    [parcel, ...linkedReturns].map(({ id }, index) => [id, index]),
  );
  const visible = entries
    .filter(({ event }) => event.is_public !== false || staff)
    .map((entry) => ({
      ...entry,
      display: getEventDisplay(entry.parcel, entry.event),
    }))
    .filter(({ display }) => staff || !display.internal)
    .filter(({ event }) =>
      Number.isFinite(new Date(event.occurred_at).getTime()),
    )
    .sort(
      (a, b) =>
        new Date(a.event.occurred_at).getTime() -
          new Date(b.event.occurred_at).getTime() ||
        (parcelOrder.get(a.parcel.id) ?? 0) -
          (parcelOrder.get(b.parcel.id) ?? 0) ||
        new Date(a.event.created_at ?? a.event.occurred_at).getTime() -
          new Date(b.event.created_at ?? b.event.occurred_at).getTime() ||
        a.event.id.localeCompare(b.event.id),
    );

  const seen = new Set<string>();
  const timeline = visible.filter(({ event }) => {
    if (seen.has(event.id)) return false;
    seen.add(event.id);
    return true;
  });
  const latestReturn = parcel.is_return_parcel ? parcel : linkedReturns.at(-1);
  const returnComplete =
    !!latestReturn &&
    timeline.some(
      ({ parcel: owner, event }) =>
        owner.id === latestReturn.id && isHandover(owner, event),
    );
  const returnHistory = timeline.some(
    ({ display }) => display.stage === 'Returning',
  );
  const returnProgress = returnComplete
    ? 'Returned to Merchant'
    : latestReturn || returnHistory
      ? latestReturn
        ? 'Return in Progress'
        : 'Return Initiated'
      : null;
  const reference = parcelReference(parcel, isCustomer);
  return {
    parcel_id: reference.parcel_id,
    current_status: parcel.status,
    is_return_parcel: parcel.is_return_parcel,
    return_progress: returnProgress,
    return_charge:
      audience.role === 'MERCHANT' && Number(parcel.return_charge) > 0
        ? Number(parcel.return_charge)
        : undefined,
    related_returns: linkedReturns.map((linked) =>
      parcelReference(linked, isCustomer),
    ),
    events: timeline.map(({ parcel: owner, event, display }, index) => ({
      id: isCustomer ? `event-${index + 1}` : event.id,
      sequence: index + 1,
      occurred_at: event.occurred_at,
      title:
        staff &&
        event.event_type !== Event.RETURN_TO_MERCHANT &&
        event.event_type !== Event.RETURN_PARCEL_CREATED
          ? event.title || display.title
          : display.title,
      stage: display.stage,
      badge: display.badge,
      details: isCustomer ? [] : getEventDetails(event, staff, riderPhones),
      is_return: !!owner.is_return_parcel,
      is_legacy_backfill: event.source === 'LEGACY_BACKFILL',
    })),
  };
}
