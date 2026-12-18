import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { JwtPayload } from '../common/interfaces/jwt-payload.interface';
import { UserRole } from '../common/enums/user-role.enum';
import { MerchantProfile } from '../merchant/entities/merchant-profile.entity';
import { Rider } from '../riders/entities/rider.entity';
import { Staff } from '../staff/entities/staff.entity';
import { HubExpense } from '../hubs/entities/hub-expense.entity';
import { HubTransferRecord } from '../hubs/entities/hub-transfer-record.entity';

type FileReference = object;

const MERCHANT_FILE_FIELDS = [
  'profile_img_url',
  'nid_front_url',
  'nid_back_url',
  'trade_license_url',
  'tin_certificate_url',
  'bin_certificate_url',
] as const;

const RIDER_FILE_FIELDS = [
  'photo',
  'nid_front_photo',
  'nid_back_photo',
  'license_front_photo',
  'license_back_photo',
  'parent_nid_front_photo',
  'parent_nid_back_photo',
] as const;

const STAFF_FILE_FIELDS = [
  'photo',
  'nid_front_photo',
  'nid_back_photo',
  'license_front_photo',
  'license_back_photo',
  'parent_nid_front_photo',
  'parent_nid_back_photo',
] as const;

@Injectable()
export class UploadAccessService {
  constructor(
    @InjectRepository(MerchantProfile)
    private merchantProfileRepository: Repository<MerchantProfile>,
    @InjectRepository(Rider)
    private riderRepository: Repository<Rider>,
    @InjectRepository(Staff)
    private staffRepository: Repository<Staff>,
    @InjectRepository(HubExpense)
    private hubExpenseRepository: Repository<HubExpense>,
    @InjectRepository(HubTransferRecord)
    private hubTransferRepository: Repository<HubTransferRecord>,
  ) {}

  private normalizeStoredReference(value: string): string | null {
    const trimmed = value.trim();
    if (!trimmed) return null;

    if (/^https?:\/\//i.test(trimmed)) {
      try {
        return decodeURIComponent(new URL(trimmed).pathname.replace(/^\/+/, ''));
      } catch {
        return null;
      }
    }

    try {
      return decodeURIComponent(trimmed.replace(/^\/+/, ''));
    } catch {
      return null;
    }
  }

  private referencesFile(
    records: Array<FileReference | null | undefined>,
    fields: readonly string[],
    fileKey: string,
  ): boolean {
    return records.some((record) =>
      fields.some((field) => {
        const value = record
          ? (record as Record<string, unknown>)[field]
          : undefined;
        return (
          typeof value === 'string' &&
          this.normalizeStoredReference(value) === fileKey
        );
      }),
    );
  }

  async canReadFile(user: JwtPayload, fileKey: string): Promise<boolean> {
    if (user.role === UserRole.ADMIN) return true;

    if (user.role === UserRole.MERCHANT) {
      if (!user.merchantId) return false;
      const profile = await this.merchantProfileRepository.findOne({
        where: { merchant_id: user.merchantId },
      });
      return this.referencesFile([profile], MERCHANT_FILE_FIELDS, fileKey);
    }

    if (user.role === UserRole.RIDER) {
      if (!user.riderId) return false;
      const rider = await this.riderRepository.findOne({
        where: { id: user.riderId },
      });
      return this.referencesFile([rider], RIDER_FILE_FIELDS, fileKey);
    }

    if (user.role === UserRole.STAFF) {
      const staff = await this.staffRepository.findOne({
        where: { user_id: user.userId },
      });
      return this.referencesFile([staff], STAFF_FILE_FIELDS, fileKey);
    }

    if (user.role === UserRole.HUB_MANAGER) {
      if (!user.hubId) return false;
      const [riders, expenses, transfers] = await Promise.all([
        this.riderRepository.find({
          where: { hub_id: user.hubId },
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
        }),
        this.hubExpenseRepository.find({
          where: { hub_id: user.hubId },
          select: { id: true, hub_id: true, proof_file_url: true },
        }),
        this.hubTransferRepository.find({
          where: { hub_id: user.hubId },
          select: { id: true, hub_id: true, proof_file_url: true },
        }),
      ]);

      return (
        this.referencesFile(riders, RIDER_FILE_FIELDS, fileKey) ||
        this.referencesFile(expenses, ['proof_file_url'], fileKey) ||
        this.referencesFile(transfers, ['proof_file_url'], fileKey)
      );
    }

    return false;
  }
}
