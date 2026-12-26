import { planDetails, type PlanId } from '../plans';
import type { Receipt } from '../utils/acceptThis';

export type AccountAgreements = { reference: string; receipts: Receipt[] };

export interface AppUser { // Renamed from User to AppUser
  id: string;            // UUID string
  google_id?: string;
  email: string;
  name: string;
  picture?: string;
  last_login?: Date;
  role: 'user' | 'admin' | 'guest';
  blocked: boolean;
  created_at: Date;
  updated_at: Date;
  signup_agreements?: AccountAgreements | null;
  plan_id?: PlanId;
  special_occasion_credits?: number;
  max_messages_per_month?: number;
  max_reactions_per_month?: number;
  current_messages_this_month?: number;
  reactions_received_this_month?: number; // Added
  last_usage_reset_date?: Date;
  max_reactions_per_message?: number;
  moderate_images?: boolean;
  moderate_videos?: boolean;
}

export function accountDetails(user: AppUser) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    picture: user.picture,
    googleId: user.google_id,
    lastLogin: user.last_login ? new Date(user.last_login).toISOString() : null,
    role: user.role,
    createdAt: user.created_at ? new Date(user.created_at).toISOString() : null,
    updatedAt: user.updated_at ? new Date(user.updated_at).toISOString() : null,
    blocked: user.blocked,
    ...planDetails(user),
    moderateImages: user.moderate_images ?? false,
    moderateVideos: user.moderate_videos ?? false
  };
}
