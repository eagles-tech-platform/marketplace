// Minimal fetch wrapper for the new Express/MongoDB backend.
// Auth model: a short-lived access token is kept IN MEMORY ONLY and sent as
// `Authorization: Bearer`. A long-lived refresh token lives in an HttpOnly
// cookie (path /api/auth) that JavaScript can never read. When the access
// token expires, one shared /auth/refresh call mints a new one and the failed
// request is retried once.

const apiUrl = (import.meta.env.VITE_API_BASE_URL ?? "").trim().replace(/\/+$/, "");

export const API_BASE_URL = apiUrl
  ? `${apiUrl.endsWith("/api") ? apiUrl : `${apiUrl}/api`}`
  : "/api";
/**
 * Builds a query string, safely dropping undefined/null/empty values.
 * `new URLSearchParams({ foo: undefined })` does NOT drop undefined —
 * it stringifies it to the literal text "undefined", which then gets
 * sent to the backend as a real (wrong) filter value. Always use this
 * instead of constructing URLSearchParams directly from an object that
 * might contain optional fields.
 */
function buildQueryString(params: Record<string, string | number | undefined | null>): string {
  const entries = Object.entries(params).filter(
    ([, v]) => v !== undefined && v !== null && v !== ""
  ) as [string, string | number][];
  if (entries.length === 0) return "";
  const qs = new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString();
  return `?${qs}`;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---- access token (memory only; never localStorage) ----
let accessToken: string | null = null;
const tokenListeners = new Set<(token: string | null) => void>();

export function getAccessToken() {
  return accessToken;
}
export function setAccessToken(token: string | null) {
  accessToken = token;
  tokenListeners.forEach((fn) => fn(token));
}
export function onAccessTokenChange(fn: (token: string | null) => void) {
  tokenListeners.add(fn);
  return () => tokenListeners.delete(fn);
}

let refreshInFlight: Promise<string | null> | null = null;

/** Exchanges the refresh cookie for a new access token. Concurrent callers share one request. */
export function refreshAccessToken(): Promise<string | null> {
  if (!refreshInFlight) {
    refreshInFlight = (async () => {
      try {
        const call = () =>
          fetch(`${API_BASE_URL}/auth/refresh`, {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
          });
        let res = await call();
        if (res.status === 409) {
          // Another tab rotated the cookie a moment ago; it now holds the new token. Retry once.
          await new Promise((r) => setTimeout(r, 400));
          res = await call();
        }
        if (!res.ok) {
          setAccessToken(null);
          return null;
        }
        const body = (await res.json().catch(() => ({}))) as { accessToken?: string };
        setAccessToken(body.accessToken ?? null);
        return body.accessToken ?? null;
      } catch {
        // Network error: keep the current token, the caller will surface the failure
        return null;
      } finally {
        refreshInFlight = null;
      }
    })();
  }
  return refreshInFlight;
}

const RETRY_CODES = new Set(["ACCESS_TOKEN_EXPIRED", "ACCESS_TOKEN_INVALID", "AUTHENTICATION_REQUIRED", "INVALID_SESSION"]);
// These never need a refresh-and-retry (they are how you get or drop a session).
const NO_RETRY_PATHS = ["/auth/login", "/auth/verify-2fa", "/auth/refresh", "/auth/logout", "/auth/register"];

async function request<T>(path: string, options: RequestInit = {}, isRetry = false): Promise<T> {
  const { headers, ...rest } = options;
  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...rest,
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      ...(headers || {}),
    },
  });

  const isJson = res.headers.get("content-type")?.includes("application/json");
  const body = isJson ? await res.json().catch(() => ({})) : undefined;

  if (!res.ok) {
    if (
      res.status === 401 &&
      !isRetry &&
      RETRY_CODES.has(body?.code) &&
      !NO_RETRY_PATHS.some((p) => path.startsWith(p))
    ) {
      const fresh = await refreshAccessToken();
      if (fresh) return request<T>(path, options, true);
    }
    throw new ApiError(body?.message || "Something went wrong. Please try again.", res.status, body?.code);
  }
  return body as T;
}

export const api = {
  get: <T>(path: string) => request<T>(path, { method: "GET" }),
  post: <T>(path: string, data?: unknown) =>
    request<T>(path, { method: "POST", body: data ? JSON.stringify(data) : undefined }),
  patch: <T>(path: string, data?: unknown) =>
    request<T>(path, { method: "PATCH", body: data ? JSON.stringify(data) : undefined }),
  delete: <T>(path: string) => request<T>(path, { method: "DELETE" }),
};

// --- Types matching backend's user.toSafeJSON() ---
export type AuthUser = {
  id: string;
  name: string;
  email: string;
  phoneNumber?: string;
  activeRole: "customer" | "provider" | "admin";
  canBeCustomer: boolean;
  canBeProvider: boolean;
  isAdmin: boolean;
  state?: string;
  city?: string;
  category?: string;
  niche?: string;
  yearsOfExperience?: string;
  providerApprovalStatus: string;
  isVerifiedBadge: boolean;
  hasPayoutAccount?: boolean;
  isActive?: boolean;
  avatar?: string;
  trialBookingsRemaining: number;
  isEmailVerified: boolean;
  twoFactorEnabled: boolean;
  createdAt: string;
};

/** Saves the access token from a login-style response (if present). */
function storeToken<T extends { accessToken?: string }>(res: T): T {
  if (res.accessToken) setAccessToken(res.accessToken);
  return res;
}

export const authApi = {
  register: (payload: Record<string, unknown>) =>
    api.post<{ message: string; user: AuthUser; emailSent: boolean }>("/auth/register", payload),
  verifyEmail: (token: string, email: string) =>
    api.get<{ message: string }>(`/auth/verify-email?token=${encodeURIComponent(token)}&email=${encodeURIComponent(email)}`),
  resendVerification: (email: string) => api.post<{ message: string }>("/auth/resend-verification", { email }),
  login: (email: string, password: string) =>
    api.post<{ message: string; user?: AuthUser; requiresTwoFactor?: boolean; email?: string; accessToken?: string }>("/auth/login", { email, password },).then(storeToken),
  verifyTwoFactor: (email: string, otp: string) =>
    api.post<{ message: string; user: AuthUser; accessToken?: string }>("/auth/verify-2fa", { email, otp }).then(storeToken),
  toggleTwoFactor: () => api.post<{ message: string; twoFactorEnabled: boolean }>("/auth/toggle-2fa"),
  logout: () =>
    api.post<{ message: string }>("/auth/logout").finally(() => setAccessToken(null)),
  logoutAll: () =>
    api.post<{ message: string }>("/auth/logout-all").finally(() => setAccessToken(null)),
  me: () => api.get<{ user: AuthUser }>("/auth/me"),
  switchRole: (role: "customer" | "provider") =>
    api.post<{ message: string; user: AuthUser }>("/auth/switch-role", { role }),
  forgotPassword: (email: string) => api.post<{ message: string }>("/auth/forgot-password", { email }),
  resetPassword: (token: string, email: string, newPassword: string) =>
    api.post<{ message: string }>("/auth/reset-password", { token, email, newPassword }).then((r) => {
      setAccessToken(null); return r;
    }),     // every session was revoked server-side
  updateAvatar: (avatar: string) => api.patch<{ message: string; user: AuthUser }>("/auth/avatar", { avatar }),
  changePassword: (currentPassword: string, newPassword: string) =>
    api.post<{ message: string; accessToken?: string }>("/auth/change-password", { currentPassword, newPassword }).then(storeToken), // other devices are signed out; this one gets a fresh token
  sessions: () => api.get<{ sessions: SessionItem[] }>("/auth/sessions"),
  revokeSession: (id: string) => api.delete<{ message: string }>(`/auth/sessions/${id}`),
  updateProfile: (payload: { name: string; phoneNumber?: string; state?: string; city?: string }) =>
    api.patch<{ message: string; user: AuthUser }>("/auth/update-profile", payload),
};

export type SessionItem = {
  id: string;
  ip: string;
  userAgent: string;
  lastSeenAt: string;
  createdAt: string;
  isCurrent: boolean;
};

export type PlatformStats = {
  totalProviders: number;
  totalCustomers: number;
  totalServices: number;
  completedBookings: number;
  avgRating: number;
  satisfactionRate: number;
  totalCategories: number;
  totalNiches: number;
  totalStates: number;
  providersByCategory: Record<string, number>;
};

export const metaApi = {
  locations: () => api.get<{ nigerianStates: string[]; internationalCountries: string[] }>("/meta/locations"),
  categories: () => api.get<{ categories: Array<{ name: string; slug: string; niches: { name: string; slug: string }[] }> }>("/meta/categories"),
  stats: () => api.get<PlatformStats>("/meta/stats"),
};

// --- Services ---
export type ServiceItem = {
  _id: string;
  provider: string | { _id: string; name: string; avatar?: string; isVerifiedBadge?: boolean; state?: string; city?: string };
  title: string;
  category: string;
  niche: string;
  description: string;
  price: number;
  priceType: "fixed" | "hourly" | "negotiable";
  images: string[];
  isActive: boolean;
  rating: number;
  reviewCount: number;
  createdAt: string;
};

export const serviceApi = {
  list: (params?: { search?: string; category?: string; niche?: string }) => {
    const qs = buildQueryString(params || {});
    return api.get<{ services: ServiceItem[] }>(`/services${qs}`);
  },
  getOne: (id: string) => api.get<{ service: ServiceItem }>(`/services/${id}`),
  mine: () => api.get<{ services: ServiceItem[] }>("/services/mine"),
  create: (payload: Partial<ServiceItem>) => api.post<{ message: string; service: ServiceItem }>("/services", payload),
  update: (id: string, payload: Partial<ServiceItem>) =>
    api.patch<{ message: string; service: ServiceItem }>(`/services/${id}`, payload),
  remove: (id: string) => api.delete<{ message: string }>(`/services/${id}`),
};

// --- Bookings ---
export type BookingStatus = "pending" | "confirmed" | "in_progress" | "completed" | "cancelled";
export type BookingItem = {
  _id: string;
  service: { _id: string; title: string; category: string; niche: string; price: number; images: string[] };
  customer: { _id: string; name: string; avatar?: string };
  provider: { _id: string; name: string; avatar?: string; isVerifiedBadge?: boolean };
  type: "one_time" | "ongoing";
  status: BookingStatus;
  paymentStatus: "unpaid" | "paid";
  isTrialBooking: boolean;
  price: number;
  notes: string;
  createdAt: string;
};

export const bookingApi = {
  create: (payload: { serviceId: string; type: "one_time" | "ongoing"; notes?: string }) =>
    api.post<{ message: string; booking: BookingItem }>("/bookings", payload),
  mine: (status?: BookingStatus) =>
    api.get<{ bookings: BookingItem[] }>(`/bookings/mine${status ? `?status=${status}` : ""}`),
  updateStatus: (id: string, status: BookingStatus) =>
    api.patch<{ message: string; booking: BookingItem }>(`/bookings/${id}/status`, { status }),
};

// --- Notifications ---
export type NotificationItem = {
  _id: string;
  type: string;
  title: string;
  message: string;
  link: string;
  isRead: boolean;
  createdAt: string;
};

export const notificationApi = {
  mine: () => api.get<{ notifications: NotificationItem[]; unreadCount: number }>("/notifications/mine"),
  markRead: (id: string) => api.patch<{ message: string }>(`/notifications/${id}/read`),
  markAllRead: () => api.patch<{ message: string }>("/notifications/read-all"),
};

// --- Provider verification (video call + portfolio badge) ---
export type VerificationStatus = "submitted" | "call_scheduled" | "call_completed" | "awaiting_payment" | "approved" | "rejected";

export type VerificationRequestItem = {
  _id: string;
  provider: string | { _id: string; name: string; email: string; avatar?: string; category?: string; niche?: string };
  workImages: string[];
  notes: string;
  preferredSlots: string[];
  scheduledCallAt?: string;
  callMeetingLink?: string;
  callCompletedAt?: string;
  badgeFeePaid: boolean;
  status: VerificationStatus;
  adminNotes: string;
  createdAt: string;
};

export const verificationApi = {
  submit: (payload: { workImages: string[]; notes?: string; preferredSlots?: string[] }) =>
    api.post<{ message: string; request: VerificationRequestItem }>("/verification/requests", payload),
  mine: () => api.get<{ request: VerificationRequestItem | null }>("/verification/requests/me"),
  payBadgeFee: (id: string) =>
    api.post<{ message: string; request: VerificationRequestItem }>(`/verification/requests/${id}/pay-badge-fee`),
  // admin
  list: (status?: VerificationStatus) =>
    api.get<{ requests: VerificationRequestItem[] }>(`/verification/requests${status ? `?status=${status}` : ""}`),
  scheduleCall: (id: string, scheduledCallAt: string, callMeetingLink?: string) =>
    api.patch<{ message: string; request: VerificationRequestItem }>(`/verification/requests/${id}/schedule-call`, {
      scheduledCallAt,
      callMeetingLink,
    }),
  completeCall: (id: string) =>
    api.patch<{ message: string; request: VerificationRequestItem }>(`/verification/requests/${id}/complete-call`),
  decide: (id: string, decision: "approve" | "reject", adminNotes?: string, requireBadgeFee?: boolean) =>
    api.patch<{ message: string; request: VerificationRequestItem }>(`/verification/requests/${id}/decide`, {
      decision,
      adminNotes,
      requireBadgeFee,
    }),
};

// --- Payments ---
export type PaymentPurpose = "provider_slot" | "recommendation_fee" | "booking_payment" | "verification_badge";
export type PaymentGateway = "paystack" | "flutterwave";

export type PaymentItem = {
  _id: string;
  purpose: PaymentPurpose;
  provider: PaymentGateway | "bank_transfer";
  amount: number;
  currency: string;
  status: "pending" | "success" | "not_paid" | "failed" | "refunded";
  reference: string;
};

export type Bank = { name: string; code: string };

export const paymentApi = {
  initialize: (payload: { purpose: PaymentPurpose; gateway: PaymentGateway; bookingId?: string; recommendationRequestId?: string }) =>
    api.post<{ message: string; simulated?: boolean; checkoutUrl?: string; reference?: string; payment: PaymentItem }>(
      "/payments/initialize",
      payload,
    ),
  verify: (reference: string) => api.get<{ payment: PaymentItem }>(`/payments/verify/${reference}`),
  earnings: () =>
    api.get<{
      transactions: Array<{ id: string; date: string; customer: string; service: string; amount: number; fee: number; net: number; status: string }>;
      totalEarnings: number;
      totalFees: number;
      monthlyOverview: Array<{ month: string; earnings: number; jobs: number }>;
    }>("/payments/earnings"),
  banks: (gateway: PaymentGateway) => api.get<{ banks: Bank[] }>(`/payments/banks?gateway=${gateway}`),
  addPayoutAccount: (payload: { gateway: PaymentGateway; bankCode: string; bankName: string; accountNumber: string }) =>
    api.post<{ message: string; user: AuthUser }>("/payments/payout-account", payload),
  requestWithdrawal: (payload: { amount: number; note?: string }) =>
    api.post<{ message: string; withdrawal: WithdrawalItem }>("/payments/withdrawals", payload),
  myWithdrawals: () => api.get<{ withdrawals: WithdrawalItem[] }>("/payments/withdrawals/mine"),
  // admin
  listWithdrawals: (status?: string) =>
    api.get<{ withdrawals: WithdrawalItem[] }>(`/payments/withdrawals${status ? `?status=${status}` : ""}`),
  decideWithdrawal: (id: string, decision: "paid" | "reject", reason?: string) =>
    api.patch<{ message: string; withdrawal: WithdrawalItem }>(`/payments/withdrawals/${id}/decide`, { decision, reason }),
};

export type WithdrawalItem = {
  _id: string;
  user: string | { _id: string; name: string; email: string };
  amount: number;
  status: "pending" | "success" | "failed";
  reference: string;
  meta?: { note?: string; adminReason?: string };
  createdAt: string;
};

// --- Chat ---
export type ChatParticipant = { _id: string; name: string; avatar?: string; activeRole?: string; isVerifiedBadge?: boolean };
export type ChatRoomItem = {
  _id: string;
  participants: ChatParticipant[];
  lastMessage: string;
  lastMessageAt?: string;
  unreadCount: number;
  updatedAt: string;
};
export type ChatMessageItem = {
  _id: string;
  chatRoom: string;
  sender: string;
  content: string;
  attachmentUrl: string;
  readBy: string[];
  createdAt: string;
};
export const chatApi = {
  rooms: () => api.get<{ rooms: ChatRoomItem[] }>("/chat/rooms"),
  getOrCreateRoom: (otherUserId: string) => api.post<{ room: ChatRoomItem }>("/chat/rooms", { otherUserId }),
  messages: (roomId: string) => api.get<{ messages: ChatMessageItem[] }>(`/chat/rooms/${roomId}/messages`),
  sendMessage: (roomId: string, payload: { content?: string; attachmentUrl?: string }) =>
    api.post<{ message: string; data: ChatMessageItem }>(`/chat/rooms/${roomId}/messages`, payload),
};

// --- Reviews ---
export type ReviewItem = {
  _id: string;
  booking: string;
  service: string | { _id: string; title: string };
  provider: string | { _id: string; name: string };
  customer: { _id: string; name: string; avatar?: string };
  rating: number;
  comment: string;
  providerReply: string;
  createdAt: string;
};

export const reviewApi = {
  featured: () => api.get<{ reviews: ReviewItem[] }>("/reviews/featured"),
  create: (payload: { bookingId: string; rating: number; comment?: string }) =>
    api.post<{ message: string; review: ReviewItem }>("/reviews", payload),
  byService: (serviceId: string) => api.get<{ reviews: ReviewItem[] }>(`/reviews/service/${serviceId}`),
  mine: () => api.get<{ reviews: ReviewItem[]; ratingAvg: number; ratingCount: number }>("/reviews/mine"),
  reply: (id: string, reply: string) => api.patch<{ message: string; review: ReviewItem }>(`/reviews/${id}/reply`, { reply }),
  eligibleBookings: () => api.get<{ bookingIds: string[] }>("/reviews/eligible-bookings"),
  // admin
  adminList: () => api.get<{ reviews: ReviewItem[] }>("/reviews/admin/all"),
  remove: (id: string) => api.delete<{ message: string }>(`/reviews/${id}`),
};

// --- Admin ---
export type LoginAttemptItem = {
  _id: string;
  email: string;
  user?: { _id: string; name: string; email: string };
  success: boolean;
  reason: string;
  ip: string;
  userAgent: string;
  createdAt: string;
};

export const adminApi = {
  providerApplications: (status = "pending") =>
    api.get<{ applications: AuthUser[] }>(`/admin/provider-applications?status=${status}`),
  decideProviderApplication: (id: string, decision: "approve" | "reject", reason?: string) =>
    api.patch<{ message: string; applicant: AuthUser }>(`/admin/provider-applications/${id}/decide`, { decision, reason }),
  users: (params?: { role?: string; search?: string }) => {
    const qs = buildQueryString(params || {});
    return api.get<{ users: AuthUser[] }>(`/admin/users${qs}`);
  },
  updateUserStatus: (id: string, isActive: boolean) =>
    api.patch<{ message: string; user: AuthUser }>(`/admin/users/${id}/status`, { isActive }),
  loginActivity: () =>
    api.get<{ attempts: LoginAttemptItem[]; suspiciousIps: { ip: string; failedAttempts: number }[] }>("/admin/login-activity"),
  dashboardSummary: () =>
    api.get<{
      totalUsers: number;
      totalCustomers: number;
      totalProviders: number;
      totalAdmins: number;
      totalRevenue: number;
      pendingApprovalsCount: number;
      activeBookingsCount: number;
      recentActivity: { text: string; date: string; link: string }[];
      topCategories: { name: string; bookings: number; revenue: number }[];
    }>("/admin/dashboard-summary"),
  payments: () =>
    api.get<{
      payments: Array<{ _id: string; user?: { name: string; email: string }; purpose: string; provider: string; amount: number; status: string; reference: string; createdAt: string }>;
      summary: { totalRevenue: number; totalPayouts: number; pendingPayouts: number; totalFees: number };
    }>("/admin/payments"),
  bookings: (status?: string) =>
    api.get<{
      bookings: Array<{ _id: string; customer?: { name: string }; provider?: { name: string }; service?: { title: string }; price: number; status: string; createdAt: string }>;
    }>(`/admin/bookings${status ? `?status=${status}` : ""}`),
  sendBroadcast: (payload: { title: string; message: string; target: "all" | "customers" | "providers"; link?: string }) =>
    api.post<{ message: string; broadcast: unknown }>("/admin/notifications/broadcast", payload),
  broadcastHistory: () =>
    api.get<{ broadcasts: Array<{ _id: string; title: string; message: string; target: string; recipientCount: number; sentBy?: { name: string }; createdAt: string }> }>(
      "/admin/notifications/history"
    ),
};

// --- Feedback ---
export type FeedbackRole = "customer" | "provider" | "admin";
export type FeedbackCategory = "general" | "bug" | "feature" | "account" | "payment" | "safety" | "other";

export type FeedbackItem = {
  _id: string;
  user: string | { _id: string; name: string; email: string; avatar?: string; activeRole?: FeedbackRole };
  userRole: FeedbackRole;
  category: FeedbackCategory;
  subject: string;
  message: string;
  status: "open" | "replied" | "closed";
  adminReply: string;
  createdAt: string;
};

export const feedbackApi = {
  create: (payload: { subject: string; message: string; category?: FeedbackCategory }) =>
    api.post<{ message: string; feedback: FeedbackItem }>("/feedback", payload),
  mine: () => api.get<{ feedback: FeedbackItem[] }>("/feedback/mine"),
  list: (filters?: { status?: string; role?: string; category?: string }) => {
    const params = new URLSearchParams();
    if (filters?.status && filters.status !== "all") params.set("status", filters.status);
    if (filters?.role && filters.role !== "all") params.set("role", filters.role);
    if (filters?.category && filters.category !== "all") params.set("category", filters.category);
    const query = params.toString();
    return api.get<{ feedback: FeedbackItem[] }>(`/feedback${query ? `?${query}` : ""}`);
  },
  reply: (id: string, reply: string) => api.patch<{ message: string; feedback: FeedbackItem }>(`/feedback/${id}/reply`, { reply }),
  close: (id: string) => api.patch<{ message: string; feedback: FeedbackItem }>(`/feedback/${id}/close`),
};

// --- Blog / Posts ---
export type PostComment = { _id: string; author: { _id: string; name: string; avatar?: string }; content: string; createdAt: string };
export type PostItem = {
  _id: string;
  author: { _id: string; name: string; avatar?: string; email?: string };
  title: string;
  content: string;
  coverImage: string;
  status: "pending" | "approved" | "rejected";
  likes: string[];
  comments: PostComment[];
  createdAt: string;
};

export const postApi = {
  list: () => api.get<{ posts: PostItem[] }>("/posts"),
  mine: () => api.get<{ posts: PostItem[] }>("/posts/mine"),
  getOne: (id: string) => api.get<{ post: PostItem }>(`/posts/${id}`),
  create: (payload: { title: string; content: string; coverImage?: string }) =>
    api.post<{ message: string; post: PostItem }>("/posts", payload),
  toggleLike: (id: string) => api.post<{ liked: boolean; likeCount: number }>(`/posts/${id}/like`),
  comment: (id: string, content: string) => api.post<{ message: string; comments: PostComment[] }>(`/posts/${id}/comments`, { content }),
  remove: (id: string) => api.delete<{ message: string }>(`/posts/${id}`),
  // admin
  adminList: (status?: string) => api.get<{ posts: PostItem[] }>(`/posts/admin/all${status ? `?status=${status}` : ""}`),
  moderate: (id: string, decision: "approve" | "reject") =>
    api.patch<{ message: string; post: PostItem }>(`/posts/${id}/moderate`, { decision }),
};

// --- Recommendations ---
export type MatchedProvider = {
  provider: {
    _id: string;
    name: string;
    avatar?: string;
    category?: string;
    niche?: string;
    state?: string;
    city?: string;
    isVerifiedBadge?: boolean;
    ratingAvg?: number;
    ratingCount?: number;
  };
  score: number;
};

export type RecommendationRequestItem = {
  _id: string;
  category: string;
  niche: string;
  state: string;
  budget?: number;
  notes: string;
  status: "pending_payment" | "matched";
  matchedProviders: MatchedProvider[];
  createdAt: string;
};

export const recommendationApi = {
  create: (payload: { category: string; niche: string; state?: string; budget?: number; notes?: string }) =>
    api.post<{ message: string; request: RecommendationRequestItem }>("/recommendations", payload),
  mine: () => api.get<{ requests: RecommendationRequestItem[] }>("/recommendations/mine"),
  getOne: (id: string) => api.get<{ request: RecommendationRequestItem }>(`/recommendations/${id}`),
};

// --- Subscriptions / Founding Member program --- section
export type SubscriptionAudience = "customer" | "provider";
export type BillingInterval = "monthly" | "quarterly" | "annual";
export type SubscriptionGateway = "paystack" | "flutterwave";
export type SubscriptionStatus =
  | "pending"
  | "not_paid"
  | "active"
  | "past_due"
  | "non_renewing"
  | "cancelled"
  | "expired"
  | "founding_free"
  | "none";

export type FoundingStatus = {
  claimed: number;
  totalSlots: number;
  remaining: number;
  firstTierRemaining?: number;
  firstTierLimit?: number;
  secondTierLimit?: number;
};

export type SubscriptionPlan = {
  id: string;
  name: string;
  tier: "basic" | "pro";
  role: "provider" | "customer" | "both";
  features: string[];
  prices: {
    NGN: Record<BillingInterval, number | null>;
    USD: Record<BillingInterval, number | null>;
  };
};

export type MySubscription = {
  _id: string;
  user?: string;
  audience: SubscriptionAudience;
  plan?: { _id: string; name: string; tier: string; features?: string[] };
  interval: BillingInterval;
  currency: "NGN" | "USD";
  amount?: number;
  gateway?: SubscriptionGateway;
  status: SubscriptionStatus;
  autoRenew?: boolean;
  cancelAtPeriodEnd?: boolean;
  currentPeriodStart?: string;
  currentPeriodEnd?: string;
  nextPaymentDate?: string;
  retryCount?: number;
  lastFailureCode?: string;
  isFoundingMember?: boolean;
  foundingMemberNumber?: number;
  freeUntil?: string;
  createdAt?: string;
  updatedAt?: string;
};

export type SubscriptionPayment = {
  _id: string;
  amount: number;
  currency: string;
  provider: SubscriptionGateway;
  status: "pending" | "success" | "not_paid" | "failed" | "refunded";
  reference: string;
  createdAt: string;
  meta?: { subscriptionId?: string; audience?: SubscriptionAudience; interval?: BillingInterval; checkoutUrl?: string };
};

export type BillingCapabilities = {
  recurringEnabled: boolean;
  gateways: {
    paystack: { enabled: boolean; recurring: boolean; currencies: string[] };
    flutterwave: { enabled: boolean; recurring: boolean };
  };
  intervals: BillingInterval[];
  audiences: SubscriptionAudience[];
  mode: "live" | "simulate";
};

export type SubscriptionCheckout = {
  message: string;
  checkoutUrl?: string;
  reference: string;
  subscriptionId: string;
  gateway: SubscriptionGateway;
  currency: string;
  amount: number;
  interval: BillingInterval;
  audience: SubscriptionAudience;
  resumed?: boolean;
  alreadyPaid?: boolean;
};

export const subscriptionApi = {
  foundingStatus: () => api.get<FoundingStatus>("/subscriptions/founding-status"),

  plans: (state?: string) =>
    api.get<{ currency: "NGN" | "USD"; intervals: BillingInterval[]; plans: SubscriptionPlan[] }>(
      `/subscriptions/plans${state ? `?state=${encodeURIComponent(state)}` : ""}`
    ),

  capabilities: () => api.get<BillingCapabilities>("/subscriptions/capabilities"),

  mine: () =>
    api.get<{ subscriptions: MySubscription[]; subscription: MySubscription | null }>("/subscriptions/mine"),

  history: () => api.get<{ payments: SubscriptionPayment[] }>("/subscriptions/history"),

  subscribe: (payload: {
    planId: string;
    interval: BillingInterval;
    gateway: SubscriptionGateway;
    audience: SubscriptionAudience;
    consent: true;
  }) => api.post<SubscriptionCheckout>("/subscriptions/subscribe", payload),

  verify: (reference: string, transactionId?: string, callbackStatus?: string) => {
    const params = new URLSearchParams();
    if (transactionId) params.set("transaction_id", transactionId);
    if (callbackStatus) params.set("status", callbackStatus);
    const query = params.toString();
    return api.get<{ status: "success" | "pending" | "not_paid" | "failed"; payment?: SubscriptionPayment; subscription?: MySubscription }>(
      `/subscriptions/verify/${encodeURIComponent(reference)}${query ? `?${query}` : ""}`
    );
  },

  cancel: (id: string) =>
    api.post<{ message: string; subscription: MySubscription }>(`/subscriptions/${encodeURIComponent(id)}/cancel`),

  retry: (id: string) =>
    api.post<{ message: string }>(`/subscriptions/${encodeURIComponent(id)}/retry`),
};


// --- Help Center & Contact (public support system) ---
export type Category = { id: string; label: string; description: string; count: number };
export type ArticleSummary = { _id: string; title: string; slug: string; category: string; summary: string; featured?: boolean };
export type Article = ArticleSummary & { content: string; updatedAt: string };
export type TicketStatus = "open" | "in_progress" | "resolved";
export type Reply = { by: "staff" | "customer"; message: string; at: string };
export type TrackedTicket = { ticketId: string; subject: string; topic: string; status: TicketStatus; message: string; createdAt: string; replies: Reply[] };
export type AdminTicket = TrackedTicket & { _id: string; name: string; email: string; phone?: string };
export type ContactInput = { name: string; email: string; phone?: string; topic: string; subject: string; message: string; website?: string };

export const supportApi = {
  categories: () => api.get<Category[]>("/help/categories"),
  articles: (p: { q?: string; category?: string; featured?: boolean }) =>
    api.get<ArticleSummary[]>(`/help/articles${buildQueryString({ q: p.q, category: p.category, featured: p.featured ? "true" : undefined })}`),
  article: (slug: string) =>
    api.get<{ article: Article; related: ArticleSummary[] }>(`/help/articles/${encodeURIComponent(slug)}`),
  feedback: (slug: string, helpful: boolean) =>
    api.post<{ ok: true }>(`/help/articles/${encodeURIComponent(slug)}/feedback`, { helpful }),
  createTicket: (payload: ContactInput) => api.post<{ ticketId: string }>("/contact", payload),
  track: (ticketId: string, email: string) => api.post<TrackedTicket>("/contact/track", { ticketId, email }),
  customerReply: (ticketId: string, email: string, message: string) =>
    api.post<TrackedTicket>("/contact/reply", { ticketId, email, message }),
};

// Admin only. Named supportAdminApi because you already have an `adminApi`.
export const supportAdminApi = {
  stats: () => api.get<Record<TicketStatus | "total", number>>("/admin/support/stats"),
  tickets: (p: { status?: string; q?: string; page?: number }) =>
    api.get<{ items: AdminTicket[]; total: number; page: number; pages: number }>(`/admin/support/tickets${buildQueryString(p)}`),
  setStatus: (id: string, status: TicketStatus) => api.patch<AdminTicket>(`/admin/support/tickets/${id}/status`, { status }),
  reply: (id: string, message: string) => api.post<AdminTicket>(`/admin/support/tickets/${id}/reply`, { message }),
};
