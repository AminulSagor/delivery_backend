import { ConflictException } from '@nestjs/common';
import { MerchantService } from './merchant.service';

describe('MerchantService.update account identity', () => {
  const merchant = {
    id: 'merchant-1',
    user_id: 'user-1',
    user: {
      id: 'user-1',
      full_name: 'Old Name',
      phone: '01700000000',
      email: 'old@example.com',
    },
  };
  const merchantRepository = {
    findOne: jest.fn(),
    save: jest.fn(),
  };
  const usersService = {
    findByPhone: jest.fn(),
    findByEmail: jest.fn(),
    update: jest.fn(),
  };

  function createService() {
    return new MerchantService(
      merchantRepository as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      usersService as any,
      {} as any,
      {} as any,
      {} as any,
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    merchantRepository.findOne.mockResolvedValue({ ...merchant, user: { ...merchant.user } });
    merchantRepository.save.mockImplementation(async (value) => value);
    usersService.findByPhone.mockResolvedValue(null);
    usersService.findByEmail.mockResolvedValue(null);
    usersService.update.mockImplementation(async (_id, updates) => ({
      ...merchant.user,
      ...updates,
    }));
  });

  it('updates name, phone, and email on the linked login user', async () => {
    const service = createService();

    await service.update('merchant-1', {
      full_name: 'New Name',
      phone: '01800000000',
      email: 'new@example.com',
    });

    expect(usersService.update).toHaveBeenCalledWith('user-1', {
      full_name: 'New Name',
      phone: '01800000000',
      email: 'new@example.com',
    });
  });

  it('rejects a phone number that belongs to another account', async () => {
    usersService.findByPhone.mockResolvedValue({ id: 'user-2' });
    const service = createService();

    await expect(
      service.update('merchant-1', { phone: '01800000000' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(usersService.update).not.toHaveBeenCalled();
  });

  it('rejects an email address that belongs to another account', async () => {
    usersService.findByEmail.mockResolvedValue({ id: 'user-2' });
    const service = createService();

    await expect(
      service.update('merchant-1', { email: 'taken@example.com' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(usersService.update).not.toHaveBeenCalled();
  });
});
