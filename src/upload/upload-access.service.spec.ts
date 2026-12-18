import { UploadAccessService } from './upload-access.service';
import { UserRole } from '../common/enums/user-role.enum';

describe('UploadAccessService file ownership', () => {
  const merchantProfileRepository = { findOne: jest.fn() };
  const riderRepository = { findOne: jest.fn(), find: jest.fn() };
  const staffRepository = { findOne: jest.fn() };
  const hubExpenseRepository = { find: jest.fn() };
  const hubTransferRepository = { find: jest.fn() };
  let service: UploadAccessService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new UploadAccessService(
      merchantProfileRepository as any,
      riderRepository as any,
      staffRepository as any,
      hubExpenseRepository as any,
      hubTransferRepository as any,
    );
  });

  it('allows a merchant to read a file referenced by that merchant profile', async () => {
    merchantProfileRepository.findOne.mockResolvedValue({
      nid_front_url:
        'https://bucket.s3.ap-south-1.amazonaws.com/merchants/nid/file.png?signature=expired',
    });

    await expect(
      service.canReadFile(
        { role: UserRole.MERCHANT, merchantId: 'merchant-a' } as any,
        'merchants/nid/file.png',
      ),
    ).resolves.toBe(true);
    expect(merchantProfileRepository.findOne).toHaveBeenCalledWith({
      where: { merchant_id: 'merchant-a' },
    });
  });

  it('denies a merchant when the key is not referenced by that merchant', async () => {
    merchantProfileRepository.findOne.mockResolvedValue({
      nid_front_url: 'merchants/nid/another-file.png',
    });

    await expect(
      service.canReadFile(
        { role: UserRole.MERCHANT, merchantId: 'merchant-a' } as any,
        'merchants/nid/file.png',
      ),
    ).resolves.toBe(false);
  });

  it('allows a rider to read only a key referenced by their rider record', async () => {
    riderRepository.findOne.mockResolvedValue({
      id: 'rider-a',
      nid_front_photo: 'riders/nid/file.png',
    });

    await expect(
      service.canReadFile(
        { role: UserRole.RIDER, riderId: 'rider-a' } as any,
        'riders/nid/file.png',
      ),
    ).resolves.toBe(true);
    expect(riderRepository.findOne).toHaveBeenCalledWith({
      where: { id: 'rider-a' },
    });
  });

  it('limits hub manager file reads to riders and proofs in their own hub', async () => {
    riderRepository.find.mockResolvedValue([
      { nid_front_photo: 'riders/nid/hub-rider.png' },
    ]);
    hubExpenseRepository.find.mockResolvedValue([]);
    hubTransferRepository.find.mockResolvedValue([]);

    await expect(
      service.canReadFile(
        { role: UserRole.HUB_MANAGER, hubId: 'hub-a' } as any,
        'riders/nid/hub-rider.png',
      ),
    ).resolves.toBe(true);
    expect(riderRepository.find).toHaveBeenCalledWith({
      where: { hub_id: 'hub-a' },
      select: {
        id: true,
        hub_id: true,
        photo: true,
        nid_front_photo: true,
        nid_back_photo: true,
        license_front_photo: true,
        license_back_photo: true,
        parent_nid_front_photo: true,
        parent_nid_back_photo: true,
      },
    });
  });

  it('allows a hub manager to read proof files attached to their own hub records', async () => {
    riderRepository.find.mockResolvedValue([]);
    hubExpenseRepository.find.mockResolvedValue([
      { proof_file_url: 'hubs/transfer-proofs/expense-proof.png' },
    ]);
    hubTransferRepository.find.mockResolvedValue([]);

    await expect(
      service.canReadFile(
        { role: UserRole.HUB_MANAGER, hubId: 'hub-a' } as any,
        'hubs/transfer-proofs/expense-proof.png',
      ),
    ).resolves.toBe(true);
  });

  it('limits staff file reads to the staff record for their user', async () => {
    staffRepository.findOne.mockResolvedValue({
      user_id: 'user-a',
      nid_front_photo: 'staff/nid/file.png',
    });

    await expect(
      service.canReadFile(
        { role: UserRole.STAFF, userId: 'user-a' } as any,
        'staff/nid/file.png',
      ),
    ).resolves.toBe(true);
    expect(staffRepository.findOne).toHaveBeenCalledWith({
      where: { user_id: 'user-a' },
    });
  });

  it('allows administrators to read any supported file without querying owner records', async () => {
    await expect(
      service.canReadFile(
        { role: UserRole.ADMIN } as any,
        'riders/nid/file.png',
      ),
    ).resolves.toBe(true);
    expect(merchantProfileRepository.findOne).not.toHaveBeenCalled();
    expect(riderRepository.find).not.toHaveBeenCalled();
  });
});
