import { ParcelTrackingEvent } from './entities/parcel-tracking-event.entity';
import { Parcel, ParcelStatus } from './entities/parcel.entity';
import { buildParcelTimeline } from './parcel-timeline';
import { ParcelTrackingActorType as Actor, ParcelTrackingEventType as Event } from './parcel-tracking.types';
import { ParcelTrackingService } from './services/parcel-tracking.service';

const occurredAt = new Date('2026-10-16T09:00:00.000Z');

function event(
  id: string,
  event_type: Event,
  fields: Partial<ParcelTrackingEvent> = {},
) {
  return Object.assign(new ParcelTrackingEvent(), {
    id,
    title: 'Internal event',
    event_type,
    occurred_at: occurredAt,
    created_at: occurredAt,
    is_public: true,
    ...fields,
  });
}

const forward = Object.assign(new Parcel(), {
  id: 'private-forward-id',
  parcel_tx_id: 'MS161026A042',
  tracking_number: 'TRACK-FORWARD',
  merchant_id: 'merchant-1',
  status: ParcelStatus.PAID_RETURN,
  is_return_parcel: false,
  return_charge: 60,
});
const linkedReturn = Object.assign(new Parcel(), {
  id: 'private-return-id',
  parcel_tx_id: 'MR201026A042',
  tracking_number: 'TRACK-RETURN',
  merchant_id: forward.merchant_id,
  status: ParcelStatus.IN_TRANSIT,
  is_return_parcel: true,
});

describe('role-scoped parcel timeline', () => {
  it('shows the rider phone and recorded panel only to authorized staff', () => {
    const assignment = event('assignment', Event.RIDER_ASSIGNED, {
      actor_name: 'Fixture Manager',
      actor_type: Actor.HUB,
      rider_name: 'Fixture Rider',
      rider_id: 'rider-1',
    });
    const entries = [{ parcel: forward, event: assignment }];
    const contacts = new Map([['rider-1', '01700000001']]);
    expect(buildParcelTimeline(forward, [], entries, { role: 'ADMIN' }, contacts).events[0].details)
      .toEqual(['Rider: Fixture Rider · 01700000001', 'Updated by Fixture Manager (Hub)']);
    expect(buildParcelTimeline(forward, [], entries, { role: 'MERCHANT' }, contacts).events[0].details).toEqual([]);
    expect(buildParcelTimeline(forward, [], entries, { role: 'CUSTOMER' }, contacts).events[0].details).toEqual([]);
  });
  it('returns a customer allowlist and keeps repeated transfer events', () => {
    const metadata = { privateNote: 'private-note', reason: 'private reason' };
    const events = [
      event('d', Event.ISSUE_REPORTED, { metadata }),
      event('c', Event.HUB_TRANSFER_STARTED, {
        actor_name: 'private staff',
        metadata,
      }),
      event('b', Event.HUB_TRANSFER_STARTED, {
        from_hub_name: 'private hub',
        metadata,
      }),
      event('a', Event.PARCEL_CREATED, { source: 'LEGACY_BACKFILL' }),
      event('hidden', Event.PICKED_UP, { is_public: false }),
    ].map((entry) => ({ parcel: forward, event: entry }));

    const result = buildParcelTimeline(forward, [linkedReturn], events, {
      role: 'CUSTOMER',
    });
    expect(
      result.events.map(({ sequence, title }) => [sequence, title]),
    ).toEqual([
      [1, 'Parcel created'],
      [2, 'Dispatched to another hub'],
      [3, 'Dispatched to another hub'],
    ]);
    expect(result.events[0].is_legacy_backfill).toBe(true);
    expect(result.related_returns).toEqual([
      { parcel_id: 'MR201026A042', tracking_number: 'TRACK-RETURN' },
    ]);
    expect(JSON.stringify(result)).not.toMatch(
      /private|Internal event|return_charge/,
    );
  });

  it('keeps the original outcome and completes a return only after handover', () => {
    const created = event('z', Event.RETURN_TO_MERCHANT, {
      related_parcel_id: linkedReturn.id,
    });
    const transfer = event('a', Event.HUB_TRANSFER_STARTED, {
      from_hub_name: 'Delivery Hub',
      to_hub_name: 'Merchant Hub',
    });
    const initial = [
      { parcel: forward, event: created },
      { parcel: linkedReturn, event: transfer },
    ];
    const audience = { role: 'MERCHANT' } as const;

    expect(
      buildParcelTimeline(forward, [linkedReturn], initial, audience),
    ).toMatchObject({
      current_status: ParcelStatus.PAID_RETURN,
      return_progress: 'Return in Progress',
      return_charge: 60,
      events: [
        { title: 'Return journey opened', stage: 'Returning' },
        { details: ['Delivery Hub → Merchant Hub'], is_return: true },
      ],
    });

    const handover = event('c', Event.RETURN_TO_MERCHANT, {
      source: 'RIDER_RETURN_TASK',
    });
    expect(
      buildParcelTimeline(
        forward,
        [linkedReturn],
        [
          ...initial,
          { parcel: linkedReturn, event: handover },
          { parcel: linkedReturn, event: handover },
        ],
        audience,
      ),
    ).toMatchObject({
      current_status: ParcelStatus.PAID_RETURN,
      return_progress: 'Returned to Merchant',
      events: [
        expect.any(Object),
        expect.any(Object),
        { title: 'Returned to merchant' },
      ],
    });
  });

  it('loads linked Hub history only through the current Hub or its store scope', async () => {
    const root = Object.assign(new Parcel(), forward, {
      returnParcels: [linkedReturn],
    });
    const parcelRepository = { find: jest.fn().mockResolvedValue([]) };
    const eventRepository = { find: jest.fn().mockResolvedValue([]) };
    const service = new ParcelTrackingService(
      eventRepository as never,
      parcelRepository as never,
    );
    const result = await service.timelineFor(root, {
      role: 'HUB',
      hubId: 'hub-1',
    });

    expect(parcelRepository.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: [
          expect.objectContaining({
            merchant_id: 'merchant-1',
            current_hub_id: 'hub-1',
          }),
          expect.objectContaining({
            merchant_id: 'merchant-1',
            store: { hub_id: 'hub-1' },
          }),
        ],
      }),
    );
    expect(eventRepository.find).toHaveBeenCalledWith({
      where: [{ parcel_id: root.id, is_public: false }],
    });
    expect(result.related_returns).toEqual([]);
    expect(result.events).toEqual([]);
  });
});
