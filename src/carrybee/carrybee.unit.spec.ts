import { DeliveryProvider } from '../common/enums/delivery-provider.enum';
import { UserRole } from '../common/enums/user-role.enum';
import { ParcelStatus } from '../parcels/entities/parcel.entity';
import { CarrybeeController } from './carrybee.controller';
import { CarrybeeService } from './carrybee.service';

describe('CarrybeeService (unit)', () => {
  const assignmentStoreId = '1000';

  function setup() {
    const mockStore: any = {
      id: 'store-1',
      business_name: 'Parcel Store',
      business_address: 'Addr',
      phone_number: '01700000004',
      carrybee_city_id: 1,
      carrybee_zone_id: 1,
      carrybee_area_id: 1,
      district: 'D1',
      thana: 'T1',
      area: 'A1',
      is_carrybee_synced: false,
      carrybee_store_id: null,
      merchant: { user: { full_name: 'Merchant Test' } },
    };

    const mockParcel: any = {
      id: 'parcel-1',
      merchant_id: 'm1',
      store: mockStore,
      tracking_number: 'T123',
      delivery_area: 'Area X',
      customer_name: 'Alice',
      customer_phone: '01700000005',
      customer_address: 'Customer address here',
      product_weight: 1.5,
      cod_amount: 0,
      is_cod: false,
      status: ParcelStatus.IN_HUB,
      current_hub_id: 'hub-1',
      delivery_coverage_area: { city_id: 1, zone_id: 1, area_id: 1 },
    };

    const mockProvider = {
      id: 'prov-1',
      provider_code: 'CARRYBEE',
      is_active: true,
    };

    const parcelRepository: any = {
      findOne: jest.fn().mockResolvedValue(mockParcel),
      save: jest.fn().mockResolvedValue(true),
    };

    const storeRepository: any = {
      save: jest.fn().mockImplementation((s: any) => Promise.resolve(s)),
      findOne: jest.fn(),
    };

    const merchantRepository: any = { findOne: jest.fn() };
    const providerRepository: any = {
      findOne: jest.fn().mockResolvedValue(mockProvider),
    };
    const coverageAreaRepository: any = {};

    const mockCarrybeeApi: any = {
      formatPhoneForCarrybee: (p: string) => p,
      // first call returns empty, second call returns created store
      getStores: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValue([{ id: 'cb_store_1', name: 'Parcel Store' }]),
      createStore: jest.fn().mockResolvedValue({ success: true }),
      convertWeightToGrams: jest.fn((kg: number) =>
        Math.round(Number(kg) * 1000),
      ),
      mapDeliveryType: jest.fn((t: any) => t || 1),
      createOrder: jest.fn().mockResolvedValue({
        consignment_id: 'cons-1',
        delivery_fee: '50',
        cod_fee: 0,
      }),
    };

    const config = { get: jest.fn().mockReturnValue(assignmentStoreId) };
    const hubRepository = {
      findOne: jest.fn().mockResolvedValue({ third_party_enabled: true }),
    };
    const service = new CarrybeeService(
      config as any,
      storeRepository,
      merchantRepository,
      parcelRepository,
      providerRepository,
      coverageAreaRepository,
      mockCarrybeeApi,
      hubRepository as any,
    );

    return {
      config,
      mockCarrybeeApi,
      mockParcel,
      mockProvider,
      mockStore,
      parcelRepository,
      service,
      storeRepository,
    };
  }

  it('assigns a single parcel using the configured Carrybee store', async () => {
    const { mockCarrybeeApi, mockParcel, parcelRepository, service } = setup();

    const result = await service.assignParcelToCarrybee(
      mockParcel.id,
      {} as any,
      'hub-1',
    );

    expect(result.carrybee_consignment_id).toBe('cons-1');
    expect(mockCarrybeeApi.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({ store_id: assignmentStoreId }),
    );
    expect(parcelRepository.save).toHaveBeenCalled();
  });

  it('uses the stored merchant destination for a return parcel', async () => {
    const { mockCarrybeeApi, mockParcel, service } = setup();
    Object.assign(mockParcel, {
      is_return_parcel: true,
      recipient_carrybee_city_id: 14,
      recipient_carrybee_zone_id: 4,
    });

    await service.assignParcelToCarrybee(mockParcel.id, {}, 'hub-1');

    expect(mockCarrybeeApi.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({ city_id: 14, zone_id: 4, area_id: undefined }),
    );
  });

  it('rejects single assignment of a return with an incomplete merchant destination', async () => {
    const { mockCarrybeeApi, mockParcel, parcelRepository, service } = setup();
    Object.assign(mockParcel, {
      is_return_parcel: true,
      recipient_carrybee_city_id: 14,
      recipient_carrybee_zone_id: null,
    });

    await expect(
      service.assignParcelToCarrybee(mockParcel.id, {}, 'hub-1'),
    ).rejects.toThrow('Return parcel is missing');
    expect(mockCarrybeeApi.createOrder).not.toHaveBeenCalled();
    expect(parcelRepository.save).not.toHaveBeenCalled();
  });

  it('bulk assigns a parcel whose merchant store has no Carrybee mapping', async () => {
    const {
      mockCarrybeeApi,
      mockParcel,
      mockProvider,
      mockStore,
      parcelRepository,
      service,
      storeRepository,
    } = setup();
    Object.assign(mockStore, {
      carrybee_city_id: null,
      carrybee_zone_id: null,
      carrybee_area_id: null,
    });
    mockParcel.delivery_coverage_area = {
      city_id: 11,
      zone_id: 22,
      area_id: 33,
    };
    mockParcel.special_instructions = 'Ring the bell';

    const result = await service.assignParcelsToCarrybee(
      { parcel_ids: [mockParcel.id], provider_id: mockProvider.id },
      'hub-1',
    );

    expect(result).toEqual({
      success: [
        {
          parcel_id: mockParcel.id,
          tracking_number: 'T123',
          consignment_id: 'cons-1',
          delivery_fee: '50',
        },
      ],
      failed: [],
    });
    expect(mockCarrybeeApi.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        store_id: assignmentStoreId,
        city_id: 11,
        zone_id: 22,
        area_id: 33,
        special_instruction: expect.stringContaining(
          '[ Store : Parcel Store ]',
        ),
      }),
    );
    expect(mockCarrybeeApi.getStores).not.toHaveBeenCalled();
    expect(mockCarrybeeApi.createStore).not.toHaveBeenCalled();
    expect(storeRepository.save).not.toHaveBeenCalled();
    expect(parcelRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        status: ParcelStatus.ASSIGNED_TO_THIRD_PARTY,
        delivery_provider: DeliveryProvider.CARRYBEE,
        third_party_provider_id: mockProvider.id,
        carrybee_consignment_id: 'cons-1',
        carrybee_delivery_fee: 50,
        carrybee_cod_fee: 0,
      }),
    );
  });

  it('returns per-parcel results for a mixed batch with a mapped store', async () => {
    const {
      mockCarrybeeApi,
      mockParcel,
      mockProvider,
      mockStore,
      parcelRepository,
      service,
      storeRepository,
    } = setup();
    Object.assign(mockStore, {
      carrybee_store_id: '2000',
      is_carrybee_synced: true,
    });
    const rejectedParcel = { ...mockParcel, id: 'parcel-2' };
    parcelRepository.findOne.mockResolvedValueOnce(rejectedParcel);
    mockCarrybeeApi.createOrder.mockRejectedValueOnce(
      new Error('Provider rejected the order'),
    );
    const controller = new CarrybeeController(service, {} as never);

    const result = await controller.assignParcelsToCarrybee(
      {
        parcel_ids: [rejectedParcel.id, mockParcel.id],
        provider_id: mockProvider.id,
      },
      { role: UserRole.HUB_MANAGER, hubId: 'hub-1' },
    );

    expect(result).toMatchObject({
      success: true,
      data: {
        success: [{ parcel_id: mockParcel.id }],
        failed: [
          {
            parcel_id: rejectedParcel.id,
            reason: 'Provider rejected the order',
          },
        ],
      },
      message: 'Processed 2 parcels. Success: 1, Failed: 1',
    });
    expect(mockCarrybeeApi.createOrder).toHaveBeenCalledTimes(2);
    expect(
      mockCarrybeeApi.createOrder.mock.calls.map(([order]) => order.store_id),
    ).toEqual([assignmentStoreId, assignmentStoreId]);
    expect(parcelRepository.save).toHaveBeenCalledTimes(1);
    expect(parcelRepository.save).toHaveBeenCalledWith(mockParcel);
    expect(rejectedParcel.status).toBe(ParcelStatus.IN_HUB);
    expect(storeRepository.save).not.toHaveBeenCalled();
  });

  it.each([
    [
      'foreign hub',
      { current_hub_id: 'hub-2' },
      'Parcel does not belong to your hub',
    ],
    [
      'invalid status',
      { status: ParcelStatus.DELIVERED },
      'Invalid status: DELIVERED. Must be IN_HUB.',
    ],
    [
      'rider assignment',
      { assigned_rider_id: 'rider-1' },
      'Already assigned to a rider',
    ],
    [
      'Carrybee assignment',
      { delivery_provider: DeliveryProvider.CARRYBEE },
      'Already assigned to Carrybee',
    ],
    [
      'missing recipient location',
      { delivery_coverage_area: null },
      'Missing Carrybee location IDs',
    ],
    [
      'return without a merchant destination',
      { is_return_parcel: true, recipient_carrybee_zone_id: 4 },
      'Return parcel is missing the merchant store’s Carrybee city or zone ID.',
    ],
  ])(
    'rejects %s before calling Carrybee',
    async (_scenario, values, reason) => {
      const {
        mockCarrybeeApi,
        mockParcel,
        mockProvider,
        parcelRepository,
        service,
      } = setup();
      Object.assign(mockParcel, values);

      const result = await service.assignParcelsToCarrybee(
        { parcel_ids: [mockParcel.id], provider_id: mockProvider.id },
        'hub-1',
      );

      expect(result).toEqual({
        success: [],
        failed: [{ parcel_id: mockParcel.id, reason }],
      });
      expect(mockCarrybeeApi.createOrder).not.toHaveBeenCalled();
      expect(parcelRepository.save).not.toHaveBeenCalled();
    },
  );

  it('rejects bulk assignment when the configured pickup store is missing', async () => {
    const {
      config,
      mockCarrybeeApi,
      mockParcel,
      mockProvider,
      parcelRepository,
      service,
    } = setup();
    config.get.mockReturnValue(undefined);

    const result = await service.assignParcelsToCarrybee(
      { parcel_ids: [mockParcel.id], provider_id: mockProvider.id },
      'hub-1',
    );

    expect(result).toEqual({
      success: [],
      failed: [
        {
          parcel_id: mockParcel.id,
          reason: 'CARRYBEE_ASSIGNMENT_STORE_ID is not configured',
        },
      ],
    });
    expect(mockCarrybeeApi.createOrder).not.toHaveBeenCalled();
    expect(parcelRepository.save).not.toHaveBeenCalled();
  });

  it('still syncs a merchant store when requested explicitly', async () => {
    const { mockCarrybeeApi, mockStore, service, storeRepository } = setup();
    storeRepository.findOne.mockResolvedValue(mockStore);

    await expect(service.syncStoreById(mockStore.id)).resolves.toEqual({
      store_id: mockStore.id,
      carrybee_store_id: 'cb_store_1',
      is_carrybee_synced: true,
    });
    expect(mockCarrybeeApi.createStore).toHaveBeenCalledTimes(1);
    expect(storeRepository.save).toHaveBeenCalledWith(mockStore);
    expect(mockCarrybeeApi.createOrder).not.toHaveBeenCalled();
  });
});
