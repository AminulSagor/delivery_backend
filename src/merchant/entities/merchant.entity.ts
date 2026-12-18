import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  JoinColumn,
  CreateDateColumn,
  UpdateDateColumn,
  OneToOne,
  Check,
  Unique,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';
import { MerchantStatus } from '../../common/enums/merchant-status.enum';
import { MerchantProfile } from './merchant-profile.entity';

@Entity('merchants')
@Unique('UQ_merchants_merchant_user_id', ['merchant_user_id'])
@Check(
  'CHK_merchants_merchant_user_id',
  '"merchant_user_id" BETWEEN 100000 AND 999999',
)
export class Merchant {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({
    type: 'integer',
    default: () => "nextval('merchant_user_id_seq'::regclass)",
    update: false,
  })
  merchant_user_id: number;

  @Column({ type: 'uuid' })
  user_id: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'user_id' })
  user: User;

  @OneToOne(() => MerchantProfile, (profile) => profile.merchant, {
    cascade: true, // Allows saving profile automatically when saving merchant
  })
  merchant_profile: MerchantProfile;

  @Column({ type: 'varchar', length: 255 })
  thana: string;

  @Column({ type: 'varchar', length: 255 })
  district: string;

  @Column({ type: 'text', nullable: true })
  full_address: string | null;

  @Column({ type: 'varchar', length: 50, nullable: true })
  secondary_number: string | null;

  @Column({
    type: 'enum',
    enum: MerchantStatus,
    default: MerchantStatus.PENDING,
  })
  status: MerchantStatus;

  /**
   * If true, all advance payment actions (create/update/pay/approve) are disabled for this merchant.
   * Normal finance flow continues.
   */
  @Column({ type: 'boolean', default: true })
  is_advance_payment_disabled: boolean;

  @Column({ type: 'timestamp', nullable: true })
  approved_at: Date;

  @Column({ type: 'uuid', nullable: true })
  approved_by: string;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'approved_by' })
  approver: User;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
