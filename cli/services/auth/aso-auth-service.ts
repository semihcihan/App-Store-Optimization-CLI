import axios, { type AxiosRequestConfig, type AxiosResponse } from "axios";
import ora from "ora";
import type { Ora } from "ora";
import { logger } from "../../utils/logger";
import { createHash, pbkdf2, randomUUID } from "crypto";
import { execFile } from "child_process";
import { promisify } from "node:util";
import {
  asoCookieStoreService,
  type StoredCookie,
} from "./aso-cookie-store-service";
import {
  asoKeychainService,
  type AppleLoginCredentials,
} from "./aso-keychain-service";
import {
  attachAppleHttpTracing,
  reportAppleContractChange,
  withAppleHttpTraceContext,
} from "../keywords/apple-http-trace";
import { APPLE_POPULARITY_URL, isAppleSignInUrl } from "../../shared/aso-apple-endpoints";
import { ASO_ENV } from "../../shared/aso-env";
import { getAppleRetryAfterMs } from "../../shared/aso-retry-delay";
import { getAsoResilienceConfig } from "../../shared/aso-resilience";
import {
  type AppleRetryCooldown,
  AppleRetryCooldownError,
  getAppleRetryCooldown,
  recordAppleRetryAfter,
} from "../runtime/apple-retry-cooldown";
import type {
  AsoInteractivePrompt,
  AsoInteractivePromptResponse,
} from "../../shared/aso-interactive-prompts";
import {
  promptWithCliAsoPrompt,
  type AsoPromptHandler,
} from "../prompts/aso-prompt-handler";
import { isRetryableTransientStatusCode } from "../../shared/aso-transient-error";
import { getErrorBugsnagMetadata } from "../telemetry/bugsnag-metadata";
import { runAuthProof } from "./aso-auth-proof";

const APPLE_APP_ADS_URL = "https://app-ads.apple.com/cm/app";
const APPLE_SEARCH_ADS_URL = "https://app.searchads.apple.com/cm/app";
const APPLE_IDMSA_BASE_URL = "https://idmsa.apple.com/appleauth/auth";
const APPLE_IDMS_WEB_AUTH_SIGNIN_POST_URL =
  "https://idmsa.apple.com/IDMSWebAuth/signin";
const APPLE_IDMS_WEB_AUTH_SIGNIN_URL =
  "https://idmsa.apple.com/IDMSWebAuth/signin?appIdKey=a01459d797984726ee0914a7097e53fad42b70e1f08d09294d14523a1d4f61e1&rv=1&path=%2Fcm%2Fapp";
const APPLE_AUTH_APP_ID = "4146";
const APPLE_AUTH_CLIENT_ID =
  "a01459d797984726ee0914a7097e53fad42b70e1f08d09294d14523a1d4f61e1";
const APPLE_AUTH_LANGUAGE = "US-EN";
const APPLE_AUTH_PATH = "/cm/app";
const APPLE_WIDGET_CONFIG_URL =
  "https://appstoreconnect.apple.com/olympus/v1/app/config?hostname=itunesconnect.apple.com";
const MAX_SIRP_ITERATIONS = 1_000_000;
const derivePassword = promisify(pbkdf2);
const execFileAsync = promisify(execFile);

export type AsoAuthMode = "auto" | "sirp" | "legacy";
type AppleAuthFailureReason =
  | "invalid_credentials"
  | "two_factor_required"
  | "upgrade_required"
  | "verification_delivery_failed"
  | "account_setup_required"
  | "unknown";

export class AppleAuthResponseError extends Error {
  readonly status: number;
  readonly payload: unknown;
  readonly reason: AppleAuthFailureReason;

  constructor(params: {
    message: string;
    status: number;
    payload: unknown;
    reason: AppleAuthFailureReason;
  }) {
    super(params.message);
    this.name = "AppleAuthResponseError";
    this.status = params.status;
    this.payload = params.payload;
    this.reason = params.reason;
  }
}
export type ReauthUserActionReason =
  | "credentials"
  | "remember_credentials"
  | "two_factor";

export type AsoSignInMethod = "saved-session" | "credentials";

export type ReAuthenticateOptions = {
  onUserActionRequired?: (reason: ReauthUserActionReason) => void;
  onSavedSessionReused?: () => void;
  forcePromptCredentials?: boolean;
  skipSavedSession?: boolean;
  silent?: boolean;
  resetStoredCredentials?: boolean;
  rememberCredentialsByDefault?: boolean;
  promptHandler?: AsoPromptHandler;
};

interface AppleAuthSessionHeaders {
  scnt: string;
  xAppleIdSessionId: string;
}
interface AppleAuthRequestContext {
  frameId: string;
  state: string;
  authAttributes?: string;
}

interface AppleAuthChallengeResponse {
  noTrustedDevices?: boolean;
  trustedDevices?: Array<Record<string, unknown>>;
  securityCode?: {
    length?: number;
    tooManyCodesSent?: boolean;
    tooManyCodesValidated?: boolean;
    securityCodeLocked?: boolean;
  };
  trustedPhoneNumbers?: Array<{
    id: number;
    numberWithDialCode: string;
    pushMode?: string;
  }>;
}
type AppleTrustedPhoneNumber = NonNullable<
  AppleAuthChallengeResponse["trustedPhoneNumbers"]
>[number];

interface AppleSirpInitResponse {
  iteration: number;
  salt: string;
  b: string;
  c: string;
  protocol: "s2k" | "s2k_fo" | string;
  serviceErrors?: unknown;
}

interface AppleWidgetConfigResponse {
  authServiceKey?: string;
}

interface AppleAuthErrorPayload {
  serviceErrors?: Array<{ code?: string; title?: string; message?: string }>;
  service_errors?: Array<{ code?: string; title?: string; message?: string }>;
  validationErrors?: Array<{ code?: string; title?: string; message?: string }>;
  authType?: string;
  hasError?: boolean;
  [key: string]: unknown;
}

const SUPPORTED_AUTH_TYPES = new Set(["sa", "hsa", "non-sa", "hsa2"]);
const APPLE_INVALID_CREDENTIAL_CODES = new Set(["-20101"]);
const APPLE_TWO_FACTOR_DELIVERY_FAILURE_CODES = new Set(["-28248"]);

interface RubySirpResult {
  ok: boolean;
  error?: string;
  m1_hex?: string;
  m2_hex?: string;
  a_public_hex?: string;
}

interface ParsedSetCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

function normalizeSameSite(
  value: string | undefined
): "Strict" | "Lax" | "None" | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "strict") return "Strict";
  if (normalized === "lax") return "Lax";
  if (normalized === "none") return "None";
  return undefined;
}

function parseExpiresToUnixSeconds(value: string | undefined): number {
  if (!value) return -1;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return -1;
  return Math.floor(parsed / 1000);
}

function parseSetCookieHeader(
  rawSetCookie: string,
  requestHost: string
): ParsedSetCookie | null {
  const parts = rawSetCookie.split(";").map((part) => part.trim());
  const [nameValue, ...attributes] = parts;
  if (!nameValue || !nameValue.includes("=")) return null;

  const separatorIndex = nameValue.indexOf("=");
  const name = nameValue.slice(0, separatorIndex).trim();
  const value = nameValue.slice(separatorIndex + 1).trim();
  if (!name) return null;

  let domain = requestHost;
  let path = "/";
  let expires = -1;
  let httpOnly = false;
  let secure = false;
  let sameSite: "Strict" | "Lax" | "None" | undefined;

  for (const attribute of attributes) {
    const lowerAttribute = attribute.toLowerCase();
    if (lowerAttribute === "httponly") {
      httpOnly = true;
      continue;
    }
    if (lowerAttribute === "secure") {
      secure = true;
      continue;
    }

    const attributeSeparatorIndex = attribute.indexOf("=");
    if (attributeSeparatorIndex < 0) continue;
    const key = attribute
      .slice(0, attributeSeparatorIndex)
      .trim()
      .toLowerCase();
    const rawAttributeValue = attribute
      .slice(attributeSeparatorIndex + 1)
      .trim();

    if (key === "domain" && rawAttributeValue) {
      domain = rawAttributeValue.startsWith(".")
        ? rawAttributeValue.slice(1)
        : rawAttributeValue;
      continue;
    }
    if (key === "path" && rawAttributeValue) {
      path = rawAttributeValue;
      continue;
    }
    if (key === "expires") {
      expires = parseExpiresToUnixSeconds(rawAttributeValue);
      continue;
    }
    if (key === "samesite") {
      sameSite = normalizeSameSite(rawAttributeValue);
    }
  }

  return { name, value, domain, path, expires, httpOnly, secure, sameSite };
}

function hostMatchesDomain(host: string, cookieDomain: string): boolean {
  const normalizedHost = host.toLowerCase();
  const normalizedDomain = cookieDomain.toLowerCase();
  return (
    normalizedHost === normalizedDomain ||
    normalizedHost.endsWith(`.${normalizedDomain}`)
  );
}

function nowInSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildSirpDerivedPassword(
  rawPassword: string,
  salt: Buffer,
  iterations: number,
  protocol: string
): Promise<Buffer> {
  if (protocol !== "s2k" && protocol !== "s2k_fo") {
    throw new Error(`Unsupported SIRP protocol '${protocol}'`);
  }
  const sha = createHash("sha256").update(rawPassword).digest();
  const input =
    protocol === "s2k_fo" ? Buffer.from(sha.toString("hex"), "utf8") : sha;
  return derivePassword(input, salt, iterations, 32, "sha256");
}

function hexToBase64(hexValue: string): string {
  return Buffer.from(hexValue, "hex").toString("base64");
}

function base64ToHex(base64Value: string): string {
  return Buffer.from(base64Value, "base64").toString("hex");
}

function normalizeHex(hex: string): string {
  const normalized = hex.toLowerCase();
  return normalized.length % 2 === 1 ? `0${normalized}` : normalized;
}

async function computeSirpWithRubyOracle(params: {
  aHex: string;
  username: string;
  encryptedPasswordHex: string;
  saltHex: string;
  bHex: string;
}): Promise<RubySirpResult> {
  const rubyScript = `
require "json"
gem_name = ENV.fetch("ASO_SIRP_RUBY_GEM", ["f", "a", "s", "t", "l", "a", "n", "e", "-", "s", "i", "r", "p"].join)
require gem_name

input = JSON.parse(STDIN.read)
client = SIRP::Client.new(2048)
a = input.fetch("a_hex").to_i(16)
client.instance_variable_set(:@a, a)
n = client.N
g = client.g
a_public_hex = client.send(:num_to_hex, client.send(:calc_A, a, n, g))
client.instance_variable_set(:@A, a_public_hex)

m1 = client.process_challenge(
  input.fetch("username"),
  input.fetch("encrypted_password_hex"),
  input.fetch("salt_hex"),
  input.fetch("b_hex"),
  is_password_encrypted: true
)

if m1 == false
  puts({ ok: false, error: "process_challenge_false", a_public_hex: a_public_hex }.to_json)
  exit 0
end

puts({
  ok: true,
  a_public_hex: a_public_hex,
  m1_hex: m1,
  m2_hex: client.H_AMK
}.to_json)
`;

  const result = execFileAsync("ruby", ["-e", rubyScript], {
    encoding: "utf8",
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  // The process can fail before it reads stdin. The exec result handles that error.
  result.child.stdin?.on("error", () => {});
  result.child.stdin?.end(
    JSON.stringify({
      a_hex: params.aHex,
      username: params.username,
      encrypted_password_hex: params.encryptedPasswordHex,
      salt_hex: params.saltHex,
      b_hex: params.bHex,
    })
  );
  const { stdout } = await result;
  return JSON.parse(stdout) as RubySirpResult;
}

function collectAppleServiceErrors(
  payload: unknown
): Array<{ code?: string; title?: string; message?: string }> {
  const parsed =
    typeof payload === "string" ? tryParseJsonString(payload) : payload;
  if (!parsed || typeof parsed !== "object") return [];
  const typed = parsed as AppleAuthErrorPayload;
  const buckets = [
    typed.serviceErrors,
    typed.service_errors,
    typed.validationErrors,
  ];
  return buckets.flatMap((bucket) => (Array.isArray(bucket) ? bucket : []));
}

function payloadHasAppleServiceErrorCode(
  payload: unknown,
  codes: Set<string>
): boolean {
  return collectAppleServiceErrors(payload).some((error) => {
    if (typeof error.code !== "string") return false;
    return codes.has(error.code.trim());
  });
}

export function summarizeAppleErrorPayload(payload: unknown): string {
  if (!payload || typeof payload !== "object") {
    return String(payload);
  }
  const typed = payload as AppleAuthErrorPayload;
  const firstError = collectAppleServiceErrors(payload)[0];
  const code = firstError?.code || "unknown";
  const title = firstError?.title || "unknown";
  const message = firstError?.message || "unknown";
  const hasError = typed.hasError === true ? "true" : "false";
  const authType =
    typeof typed.authType === "string" ? typed.authType : "unknown";
  return `hasError=${hasError} authType=${authType} code=${code} title=${title} message=${message}`;
}

function getFirstAppleServiceError(
  payload: unknown
): { code?: string; title?: string; message?: string } | undefined {
  return collectAppleServiceErrors(payload)[0];
}

function tryParseJsonString(value: string): unknown {
  const trimmed = value.trim();
  if (
    !(
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    )
  ) {
    return value;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function payloadIncludesInvalidTrue(payload: unknown): boolean {
  if (
    typeof payload === "string" &&
    /invalid\s*=\s*["']true["']/i.test(payload)
  ) {
    return true;
  }
  const parsed =
    typeof payload === "string" ? tryParseJsonString(payload) : payload;
  if (!parsed || typeof parsed !== "object") return false;
  const typed = parsed as Record<string, unknown>;
  if (typed.invalid === true) return true;
  if (typeof typed.invalid === "string") {
    return typed.invalid.toLowerCase() === "true";
  }
  return false;
}

function payloadAuthType(payload: unknown): string | null {
  const parsed =
    typeof payload === "string" ? tryParseJsonString(payload) : payload;
  if (!parsed || typeof parsed !== "object") return null;
  const authType = (parsed as Record<string, unknown>).authType;
  if (typeof authType !== "string") return null;
  return authType.trim().toLowerCase() || null;
}

function responseHasItctxCookie(response: AxiosResponse): boolean {
  const setCookie = (response.headers as Record<string, unknown> | undefined)?.[
    "set-cookie"
  ];
  if (Array.isArray(setCookie)) {
    return setCookie.some((entry) =>
      /^\s*itctx=/i.test(String(entry))
    );
  }
  if (setCookie !== undefined && setCookie !== null) {
    return /^\s*itctx=/i.test(String(setCookie));
  }
  return false;
}

function quoteDesCookieValue(cookieHeader: string): string {
  return cookieHeader.replace(
    /(^|;\s*)(DES[^=;]*)=([^;]*)/g,
    (match, prefix: string, name: string, value: string) => {
      const trimmedValue = value.trim();
      if (!trimmedValue || /^".*"$/.test(trimmedValue)) return match;
      return `${prefix}${name}="${trimmedValue}"`;
    }
  );
}

function payloadIndicatesInvalidCredentials(payload: unknown): boolean {
  if (payloadHasAppleServiceErrorCode(payload, APPLE_INVALID_CREDENTIAL_CODES)) {
    return true;
  }
  const errors = collectAppleServiceErrors(payload);
  if (errors.length === 0) return false;
  const combinedText = errors
    .flatMap((error) => [error.title || "", error.message || ""])
    .join(" ")
    .toLowerCase();
  return (
    (combinedText.includes("invalid") &&
      (combinedText.includes("password") ||
        combinedText.includes("credential") ||
        combinedText.includes("apple id") ||
        combinedText.includes("account"))) ||
    combinedText.includes("incorrect password") ||
    combinedText.includes("account name or password") ||
    combinedText.includes("check the account information you entered")
  );
}

function inferAppleAuthFailureReason(
  status: number,
  payload: unknown
): AppleAuthFailureReason {
  if (status === 409) return "two_factor_required";
  if (status === 412) return "upgrade_required";
  if (
    status === 401 &&
    payloadHasAppleServiceErrorCode(payload, APPLE_INVALID_CREDENTIAL_CODES)
  ) {
    return "invalid_credentials";
  }
  if (payloadIndicatesInvalidCredentials(payload)) return "invalid_credentials";
  return "unknown";
}

function isUnknownAuthContractDrift(
  error: unknown
): error is AppleAuthResponseError {
  return (
    error instanceof AppleAuthResponseError &&
    error.reason === "unknown" &&
    !isRetryableTransientStatusCode(error.status)
  );
}

function reportSirpFallbackContractDrift(params: {
  error: AppleAuthResponseError;
  recoveryOutcome: "recovered" | "unresolved";
}): void {
  const recovered = params.recoveryOutcome === "recovered";
  const appleApi = getErrorBugsnagMetadata(params.error)?.appleApi as
    | { operation?: string }
    | undefined;
  const endpoint = appleApi?.operation === "sirp-init"
    ? `${APPLE_IDMSA_BASE_URL}/signin/init`
    : `${APPLE_IDMSA_BASE_URL}/signin/complete`;
  reportAppleContractChange({
    provider: "apple-auth",
    operation: "sirp-fallback",
    endpoint,
    statusCode: params.error.status,
    expectedContract:
      "Apple sign-in response maps to a known authentication outcome",
    actualSignal: `unknown_reason status=${params.error.status} bodyType=${typeof params.error.payload}`,
    context: {
      authMethod: "sirp",
      payloadSummary: summarizeAppleErrorPayload(params.error.payload),
    },
    error: params.error,
    isTerminal: !recovered,
    driftKind: "sirp_unknown_failure_reason",
    recoveryOutcome: params.recoveryOutcome,
    fallbackSource: "legacy-auth",
  });
}

export function getTwoFactorVerificationErrorMessage(payload: unknown): string {
  const error = getFirstAppleServiceError(payload);
  if (!error) return "Verification failed. Please try again.";
  if (error.message?.trim()) return error.message.trim();
  if (error.title?.trim()) return error.title.trim();
  return "Verification failed. Please try again.";
}

export function isRetryableTwoFactorCodeError(payload: unknown): boolean {
  const errors = collectAppleServiceErrors(payload);
  if (errors.length === 0) return false;

  const combinedText = errors
    .flatMap((error) => [error.title || "", error.message || ""])
    .join(" ")
    .toLowerCase();

  if (
    combinedText.includes("too many") ||
    combinedText.includes("locked") ||
    combinedText.includes("try again later") ||
    combinedText.includes("expired") ||
    combinedText.includes("rate limit")
  ) {
    return false;
  }
  return (
    combinedText.includes("verification code") ||
    combinedText.includes("security code")
  );
}

export function isInvalidAppleCredentialsError(error: unknown): boolean {
  if (error instanceof AppleAuthResponseError) {
    return error.reason === "invalid_credentials";
  }
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return (
    message.includes("invalid apple id credentials") ||
    message.includes("invalid credentials")
  );
}

function logWithSpinnerPause(
  spinner: Ora | undefined,
  level: "warn" | "info",
  message: string
): void {
  const wasSpinning = spinner?.isSpinning === true;
  if (wasSpinning) spinner.stop();
  if (level === "warn") logger.warn(message);
  else logger.info(message);
  if (wasSpinning) spinner.start();
}

function hasInteractiveTerminal(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

class CookieJar {
  private readonly byKey = new Map<string, StoredCookie>();

  private cookieKey(
    cookie: Pick<StoredCookie, "name" | "domain" | "path">
  ): string {
    return `${cookie.name}|${cookie.domain.toLowerCase()}|${cookie.path || "/"}`;
  }

  constructor(seed: StoredCookie[] = []) {
    for (const cookie of seed) this.byKey.set(this.cookieKey(cookie), cookie);
  }

  updateFromResponse(url: string, response: AxiosResponse): void {
    const host = new URL(url).hostname;
    const setCookieHeader = response.headers["set-cookie"];
    if (!Array.isArray(setCookieHeader)) return;
    for (const rawCookie of setCookieHeader) {
      const parsed = parseSetCookieHeader(rawCookie, host);
      if (parsed) this.byKey.set(this.cookieKey(parsed), parsed);
    }
  }

  toCookieHeaderFor(url: string): string {
    const target = new URL(url);
    const targetHost = target.hostname.toLowerCase();
    const targetPath = target.pathname || "/";
    const isHttps = target.protocol === "https:";
    const now = nowInSeconds();

    const validCookies = Array.from(this.byKey.values()).filter((cookie) => {
      if (cookie.expires > 0 && cookie.expires < now) return false;
      if (!hostMatchesDomain(targetHost, cookie.domain)) return false;
      const path = cookie.path || "/";
      if (targetPath !== path && !targetPath.startsWith(path.endsWith("/") ? path : `${path}/`)) return false;
      if (cookie.secure && !isHttps) return false;
      return true;
    });

    return validCookies
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
  }

  toStoredCookies(): StoredCookie[] {
    return Array.from(this.byKey.values());
  }
}

const appleAuthHttpClient = axios.create();
attachAppleHttpTracing(appleAuthHttpClient, "apple-auth");

class AsoAuthHttpClient {
  constructor(private readonly jar: CookieJar) {}

  async request<T = unknown>(
    config: AxiosRequestConfig & {
      cookieHeaderMutator?: (cookieHeader: string) => string;
      allowRetryAfterResponse?: boolean;
    }
  ): Promise<AxiosResponse<T> & { retryCooldown?: AppleRetryCooldown }> {
    const { allowRetryAfterResponse, ...axiosConfig } = config;
    const headers = { ...(config.headers || {}) } as Record<string, string>;
    const rawCookieHeader = config.url
      ? this.jar.toCookieHeaderFor(config.url)
      : "";
    const cookieHeader = config.cookieHeaderMutator
      ? config.cookieHeaderMutator(rawCookieHeader)
      : rawCookieHeader;
    if (cookieHeader) headers.Cookie = cookieHeader;
    let requestUrl = config.url ? new URL(config.url, config.baseURL) : null;
    let blockedRedirect: AppleRetryCooldownError | undefined;
    const requestConfig: AxiosRequestConfig = {
      ...axiosConfig,
      headers,
      timeout: config.timeout ?? 30000,
      validateStatus: () => true,
      beforeRedirect: (options, responseDetails, requestDetails) => {
        config.beforeRedirect?.(options, responseDetails, requestDetails);
        if (typeof options.href !== "string") return;
        requestUrl = new URL(options.href);
        const active = getAppleRetryCooldown(`auth:${requestUrl.host}`);
        if (active) {
          blockedRedirect = new AppleRetryCooldownError(active.statusCode, active.retryAt);
          throw blockedRedirect;
        }
      },
    };

    try {
      const active = requestUrl && getAppleRetryCooldown(`auth:${requestUrl.host}`);
      if (active) throw new AppleRetryCooldownError(active.statusCode, active.retryAt);
      const response = await appleAuthHttpClient.request<T>(requestConfig);
      const finalUrl = response.request?.res?.responseUrl;
      const responseUrl = typeof finalUrl === "string" && finalUrl
        ? new URL(finalUrl, requestUrl ?? undefined)
        : requestUrl;
      const cooldown = responseUrl
        ? await recordAppleRetryAfter(
          `auth:${responseUrl.host}`,
          response.status,
          response.headers as Record<string, unknown>
        )
        : null;
      if (cooldown && !allowRetryAfterResponse) {
        throw new AppleRetryCooldownError(cooldown.statusCode, cooldown.retryAt);
      }
      if (config.url) this.jar.updateFromResponse(config.url, response);
      return cooldown ? Object.assign(response, { retryCooldown: cooldown }) : response;
    } catch (error) {
      const failure = blockedRedirect ?? error;
      throw withAppleHttpTraceContext(failure, {
        provider: "apple-auth",
        operation: "request",
        ...(failure instanceof AppleRetryCooldownError && { isTerminal: true }),
        context: {
          method: String(requestConfig.method || "get").toUpperCase(),
          url: requestConfig.url || "",
        },
      });
    }
  }
}

export class AsoAuthEngine {
  private widgetKey: string | null = null;
  private authRequestContext: AppleAuthRequestContext | null = null;

  constructor(
    private readonly client: AsoAuthHttpClient,
    private readonly mode: AsoAuthMode = "auto",
    private readonly spinner?: Ora,
    private readonly onUserActionRequired?: (
      reason: ReauthUserActionReason
    ) => void,
    private readonly promptUser?: (
      prompt: AsoInteractivePrompt
    ) => Promise<AsoInteractivePromptResponse>
  ) {}

  private markUserActionRequired(reason: ReauthUserActionReason): void {
    this.onUserActionRequired?.(reason);
  }

  private async requestPrompt(
    prompt: AsoInteractivePrompt
  ): Promise<AsoInteractivePromptResponse> {
    if (this.promptUser) {
      return this.promptUser(prompt);
    }
    return promptWithCliAsoPrompt(prompt, { spinner: this.spinner });
  }

  private withAppleAuthTrace(
    error: unknown,
    operation: string,
    context: Record<string, unknown> = {}
  ): Error {
    return withAppleHttpTraceContext(error, {
      provider: "apple-auth",
      operation,
      context,
    });
  }

  async ensureAuthenticated(credentials: AppleLoginCredentials): Promise<void> {
    this.widgetKey = await this.resolveWidgetKey();
    this.authRequestContext = await this.bootstrapAuthRequestContext();

    if (this.mode === "sirp") {
      const response = await this.requestSirpSignIn(credentials);
      await this.handlePostLoginResponse(response);
      return;
    }
    if (this.mode === "legacy") {
      await this.loginWithLegacy(credentials);
      return;
    }

    let response: AxiosResponse;
    try {
      response = await this.requestSirpSignIn(credentials);
      if (response.status !== 200 && response.status !== 409) {
        await this.handlePostLoginResponse(response);
      }
    } catch (error) {
      if (!isUnknownAuthContractDrift(error)) {
        throw error;
      }
      logger.debug(
        `[aso-auth] SIRP failed, falling back to legacy: ${String(error)}`
      );
      try {
        await this.loginWithLegacy(credentials, { maxAttempts: 1 });
      } catch (fallbackError) {
        reportSirpFallbackContractDrift({
          error,
          recoveryOutcome: "unresolved",
        });
        throw fallbackError;
      }
      reportSirpFallbackContractDrift({
        error,
        recoveryOutcome: "recovered",
      });
      return;
    }
    await this.handlePostLoginResponse(response);
  }

  private async requestSirpSignIn(
    credentials: AppleLoginCredentials
  ): Promise<AxiosResponse> {
    logger.debug("[aso-auth] Starting SIRP login");
    const { aHex, aPublicHex } = await runAuthProof("sirpPublicKey", null);

    const initResponse = await this.client.request<AppleSirpInitResponse>({
      method: "post",
      url: `${APPLE_IDMSA_BASE_URL}/signin/init`,
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        ...this.buildAuthContextHeaders(),
        Accept: "application/json, text/javascript",
      },
      data: {
        a: hexToBase64(aPublicHex),
        accountName: credentials.appleId,
        protocols: ["s2k", "s2k_fo"],
      },
      cookieHeaderMutator: quoteDesCookieValue,
    });
    if (initResponse.status !== 200) {
      throw this.withAppleAuthTrace(
        new AppleAuthResponseError({
          message: `SIRP init failed with status ${initResponse.status}`,
          status: initResponse.status,
          payload: initResponse.data,
          reason: inferAppleAuthFailureReason(
            initResponse.status,
            initResponse.data
          ),
        }),
        "sirp-init",
        {
          status: initResponse.status,
        }
      );
    }
    const body = initResponse.data;
    logger.debug(
      `[aso-auth] SIRP init succeeded with protocol=${body?.protocol ?? "unknown"} iteration=${body?.iteration ?? "unknown"}`
    );
    if (!body || body.serviceErrors) {
      const reason = inferAppleAuthFailureReason(initResponse.status, body);
      throw this.withAppleAuthTrace(
        new AppleAuthResponseError({
          message: "SIRP init returned service errors",
          status: initResponse.status,
          payload: body,
          reason,
        }),
        "sirp-init",
        {
          status: initResponse.status,
        }
      );
    }

    if (
      !Number.isInteger(body.iteration) ||
      body.iteration <= 0 ||
      body.iteration > MAX_SIRP_ITERATIONS ||
      typeof body.salt !== "string" ||
      !body.salt ||
      typeof body.b !== "string" ||
      !body.b ||
      typeof body.c !== "string" ||
      !body.c ||
      (body.protocol !== "s2k" && body.protocol !== "s2k_fo")
    ) {
      throw this.withAppleAuthTrace(
        new AppleAuthResponseError({
          message: "SIRP init returned an unsupported challenge payload",
          status: initResponse.status,
          payload: body,
          reason: "unknown",
        }),
        "sirp-init",
        { status: initResponse.status }
      );
    }

    const salt = Buffer.from(body.salt, "base64");
    const saltHex = salt.toString("hex");
    const bHex = base64ToHex(body.b);
    const encryptedPassword = await buildSirpDerivedPassword(
      credentials.password,
      salt,
      body.iteration,
      body.protocol
    );
    const encryptedPasswordHex = encryptedPassword.toString("hex");
    const { m1Hex, m2Hex } = await runAuthProof("sirpProof", {
      aHex,
      aPublicHex,
      username: credentials.appleId,
      encryptedPasswordHex,
      saltHex,
      bHex,
    });

    let finalM1Base64 = hexToBase64(m1Hex);
    let finalM2Base64 = hexToBase64(m2Hex);
    if (ASO_ENV.sirpRubyOracle) {
      try {
        const ruby = await computeSirpWithRubyOracle({
          aHex,
          username: credentials.appleId,
          encryptedPasswordHex,
          saltHex,
          bHex,
        });
        if (!ruby.ok || !ruby.m1_hex || !ruby.m2_hex) {
          logger.debug(
            "[aso-auth] Ruby SIRP oracle did not return proofs."
          );
        } else {
          const sameM1 = normalizeHex(ruby.m1_hex) === normalizeHex(m1Hex);
          const sameM2 = normalizeHex(ruby.m2_hex) === normalizeHex(m2Hex);
          const sameA =
            normalizeHex(ruby.a_public_hex || "") === normalizeHex(aPublicHex);
          logger.debug(
            `[aso-auth] Ruby oracle compare: sameA=${sameA} sameM1=${sameM1} sameM2=${sameM2}`
          );
          if (ASO_ENV.sirpUseRubyProof) {
            finalM1Base64 = hexToBase64(normalizeHex(ruby.m1_hex));
            finalM2Base64 = hexToBase64(normalizeHex(ruby.m2_hex));
            logger.debug("[aso-auth] Using Ruby oracle m1/m2 proofs");
          }
        }
      } catch {
        logger.debug("[aso-auth] Ruby SIRP oracle process failed.");
      }
    }

    const hashcash = await this.fetchHashcash();
    const completeResponse = await this.client.request({
      method: "post",
      url: `${APPLE_IDMSA_BASE_URL}/signin/complete?isRememberMeEnabled=true`,
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        ...this.buildAuthContextHeaders(),
        Accept: "application/json, text/javascript",
        ...(hashcash ? { "X-Apple-HC": hashcash } : {}),
      },
      data: {
        accountName: credentials.appleId,
        c: body.c,
        m1: finalM1Base64,
        m2: finalM2Base64,
        rememberMe: true,
      },
      cookieHeaderMutator: quoteDesCookieValue,
    });
    logger.debug(`[aso-auth] SIRP complete status=${completeResponse.status}`);
    if (completeResponse.status >= 400) {
      logger.debug(
        `[aso-auth] SIRP complete error payload: ${summarizeAppleErrorPayload(
          completeResponse.data
        )}`
      );
    }

    return completeResponse;
  }

  private async loginWithLegacy(
    credentials: AppleLoginCredentials,
    options?: { maxAttempts?: number }
  ): Promise<void> {
    logger.debug("[aso-auth] Starting legacy login");
    const response = await this.requestLegacyWithRetry(
      credentials,
      options?.maxAttempts ?? 3
    );

    await this.handlePostLoginResponse(response);
  }

  private async requestLegacyWithRetry(
    credentials: AppleLoginCredentials,
    maxAttempts: number
  ): Promise<AxiosResponse> {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const hashcash = await this.fetchHashcash();
      const response = await this.client.request({
        method: "post",
        url: `${APPLE_IDMSA_BASE_URL}/signin`,
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
          "X-Apple-Widget-Key": this.requireWidgetKey(),
          Accept: "application/json, text/javascript",
          ...(hashcash ? { "X-Apple-HC": hashcash } : {}),
        },
        cookieHeaderMutator: quoteDesCookieValue,
        allowRetryAfterResponse: true,
        data: {
          accountName: credentials.appleId,
          password: credentials.password,
          rememberMe: true,
        },
      });

      const authType = payloadAuthType(response.data);
      const isDeterministicFailure =
        payloadIncludesInvalidTrue(response.data) ||
        (response.status === 412 &&
          authType !== null &&
          SUPPORTED_AUTH_TYPES.has(authType)) ||
        responseHasItctxCookie(response);
      const shouldRetry =
        !isDeterministicFailure &&
        (response.status === 429 ||
          response.status === 500 ||
          response.status === 502 ||
          response.status === 503 ||
          response.status === 504);
      const cooldown = response.retryCooldown;
      const retryAfterMs = cooldown
        ? Math.max(0, cooldown.retryAt - Date.now())
        : getAppleRetryAfterMs(
            response.status,
            response.headers as Record<string, unknown>
          );
      if (
        !shouldRetry ||
        attempt === maxAttempts ||
        (retryAfterMs != null && retryAfterMs > getAsoResilienceConfig().maxDelayMs)
      ) {
        if (cooldown) {
          throw this.withAppleAuthTrace(
            new AppleRetryCooldownError(cooldown.statusCode, cooldown.retryAt),
            "signin-legacy",
            { status: cooldown.statusCode }
          );
        }
        if (response.status >= 400) {
          logger.debug(
            `[aso-auth] Legacy login error payload: ${summarizeAppleErrorPayload(
              response.data
            )}`
          );
        }
        return response;
      }

      const backoffMs = retryAfterMs ?? 1000 * 2 ** (attempt - 1);
      logger.debug(
        `[aso-auth] Legacy login transient status=${response.status}; retrying in ${backoffMs}ms (attempt ${attempt}/${maxAttempts})`
      );
      await sleep(backoffMs);
    }

    throw new Error("Legacy login retry exhausted");
  }

  private async handlePostLoginResponse(
    response: AxiosResponse
  ): Promise<void> {
    if (response.status >= 400 && responseHasItctxCookie(response)) {
      throw this.withAppleAuthTrace(
        new AppleAuthResponseError({
          message:
            "Apple ID is not enabled for App Store Connect. Sign in on the web once and verify account access.",
          status: response.status,
          payload: response.data,
          reason: "account_setup_required",
        }),
        "signin-complete",
        {
          status: response.status,
        }
      );
    }

    if (response.status === 409) {
      const headers = this.extractSessionHeaders(response);
      const latestHeaders = await this.handleTwoFactor(headers);
      await this.establishAppAdsSession(latestHeaders);
      return;
    }
    if (response.status === 200) {
      await this.establishAppAdsSession();
      return;
    }

    if (payloadIncludesInvalidTrue(response.data)) {
      throw this.withAppleAuthTrace(
        new AppleAuthResponseError({
          message: "Invalid Apple ID credentials",
          status: response.status,
          payload: response.data,
          reason: "invalid_credentials",
        }),
        "signin-complete",
        {
          status: response.status,
        }
      );
    }

    const authType = payloadAuthType(response.data);
    if (response.status === 412 && authType && SUPPORTED_AUTH_TYPES.has(authType)) {
      throw this.withAppleAuthTrace(
        new AppleAuthResponseError({
          message:
            "Apple ID requires acknowledging privacy statement or 2FA upgrade in the web UI",
          status: response.status,
          payload: response.data,
          reason: "upgrade_required",
        }),
        "signin-complete",
        {
          status: response.status,
          authType,
        }
      );
    }

    const reason = inferAppleAuthFailureReason(response.status, response.data);
    const bodyType = typeof response.data;
    throw this.withAppleAuthTrace(
      new AppleAuthResponseError({
        message: `Apple login failed with status ${response.status} (responseType=${bodyType})`,
        status: response.status,
        payload: response.data,
        reason,
      }),
      "signin-complete",
      {
        status: response.status,
      }
    );
  }

  private async fetchHashcash(): Promise<string | undefined> {
    const response = await this.client.request({
      method: "get",
      url: `${APPLE_IDMSA_BASE_URL}/signin`,
      params: { widgetKey: this.requireWidgetKey() },
    });

    const bitsValue = response.headers["x-apple-hc-bits"];
    const challenge = response.headers["x-apple-hc-challenge"];
    const bits = typeof bitsValue === "string" ? Number(bitsValue) : Number.NaN;

    if (typeof challenge !== "string" || !challenge || !Number.isInteger(bits) || bits <= 0) {
      return undefined;
    }
    if (bits > 160) {
      throw new Error("Unsupported Apple sign-in proof challenge.");
    }
    return runAuthProof("hashcash", { bits, challenge });
  }

  private extractSessionHeaders(
    response: AxiosResponse
  ): AppleAuthSessionHeaders {
    const scnt = response.headers.scnt;
    const xAppleIdSessionId = response.headers["x-apple-id-session-id"];
    if (!scnt || !xAppleIdSessionId) {
      reportAppleContractChange({
        provider: "apple-auth",
        operation: "extract-session-headers",
        endpoint: APPLE_IDMSA_BASE_URL,
        statusCode: response.status,
        expectedContract:
          "Auth responses include scnt and x-apple-id-session-id headers",
        actualSignal: `missing_headers scnt=${Boolean(scnt)} xAppleIdSessionId=${Boolean(
          xAppleIdSessionId
        )}`,
        isTerminal: true,
        dedupeKey: "apple-auth-missing-session-headers",
      });
      throw new Error("Missing Apple session headers required for 2FA");
    }
    return {
      scnt: String(scnt),
      xAppleIdSessionId: String(xAppleIdSessionId),
    };
  }

  private twoFactorHeaders(
    sessionHeaders: AppleAuthSessionHeaders
  ): Record<string, string> {
    return {
      "X-Apple-Id-Session-Id": sessionHeaders.xAppleIdSessionId,
      ...this.buildAuthContextHeaders(),
      Accept: "application/json",
      scnt: sessionHeaders.scnt,
    };
  }

  private twoFactorHeadersMinimal(
    sessionHeaders: AppleAuthSessionHeaders
  ): Record<string, string> {
    return {
      "X-Apple-Id-Session-Id": sessionHeaders.xAppleIdSessionId,
      ...this.buildAuthContextHeaders(),
      Accept: "application/json",
      scnt: sessionHeaders.scnt,
    };
  }

  private buildAuthContextHeaders(): Record<string, string> {
    const context = this.authRequestContext;
    return {
      "X-Apple-App-Id": APPLE_AUTH_APP_ID,
      "X-Apple-Locale": APPLE_AUTH_LANGUAGE,
      "X-Apple-OAuth-Client-Id": APPLE_AUTH_CLIENT_ID,
      "X-Apple-OAuth-Client-Type": "firstPartyAuth",
      "X-Apple-OAuth-Redirect-URI": "https://idmsa.apple.com",
      "X-Apple-OAuth-Response-Mode": "web_message",
      "X-Apple-OAuth-Response-Type": "code",
      "X-Apple-OAuth-State": context?.state || "",
      "X-Apple-Frame-Id": context?.frameId || "",
      "X-Apple-Trusted-Domain": "https://idmsa.apple.com",
      "X-Apple-Privacy-Consent": "true",
      "X-Apple-Privacy-Consent-Accepted": "true",
      ...(context?.authAttributes
        ? { "X-Apple-Auth-Attributes": context.authAttributes }
        : {}),
      "X-Apple-Widget-Key": this.requireWidgetKey(),
    };
  }

  private requireWidgetKey(): string {
    return this.widgetKey || ASO_ENV.appleWidgetKeyFallback;
  }

  private async bootstrapAuthRequestContext(): Promise<AppleAuthRequestContext> {
    const frameId = `daw-${randomUUID()}`;
    const response = await this.client.request({
      method: "get",
      url: `${APPLE_IDMSA_BASE_URL}/authorize/signin`,
      params: {
        frame_id: frameId,
        language: APPLE_AUTH_LANGUAGE,
        skVersion: "7",
        iframeId: frameId,
        client_id: APPLE_AUTH_CLIENT_ID,
        redirect_uri: "https://idmsa.apple.com",
        response_type: "code",
        response_mode: "web_message",
        state: frameId,
        authVersion: "latest",
      },
      headers: {
        Referer: APPLE_IDMS_WEB_AUTH_SIGNIN_URL,
      },
    });
    const authAttributes = response.headers["x-apple-auth-attributes"];
    logger.debug(
      `[aso-auth] Auth context bootstrap status=${response.status} authAttributes=${authAttributes ? "yes" : "no"}`
    );
    return {
      frameId,
      state: frameId,
      authAttributes:
        typeof authAttributes === "string" ? authAttributes : undefined,
    };
  }

  private async resolveWidgetKey(): Promise<string> {
    const appleWidgetKey = ASO_ENV.appleWidgetKey;
    if (appleWidgetKey) {
      logger.debug("[aso-auth] Using widget key from ASO_APPLE_WIDGET_KEY");
      return appleWidgetKey;
    }

    try {
      const response = await this.client.request<AppleWidgetConfigResponse>({
        method: "get",
        url: APPLE_WIDGET_CONFIG_URL,
        headers: {
          Accept: "application/json",
        },
      });

      const authServiceKey = response.data?.authServiceKey?.trim();
      if (response.status === 200 && authServiceKey) {
        logger.debug(
          "[aso-auth] Loaded widget key from App Store Connect config"
        );
        return authServiceKey;
      }

      if (response.status === 200 && !authServiceKey) {
        reportAppleContractChange({
          provider: "apple-auth",
          operation: "widget-config",
          endpoint: APPLE_WIDGET_CONFIG_URL,
          statusCode: response.status,
          expectedContract:
            "Widget config response includes non-empty authServiceKey",
          actualSignal: "missing_auth_service_key",
          isTerminal: false,
          driftKind: "widget_config_auth_service_key_missing",
          recoveryOutcome: "recovered",
          fallbackSource: "packaged-widget-key",
        });
      }

      logger.debug(
        `[aso-auth] Failed to load widget key dynamically (status=${response.status}); using fallback`
      );
      return ASO_ENV.appleWidgetKeyFallback;
    } catch (error) {
      logger.debug(
        `[aso-auth] Widget key lookup failed; using fallback. error=${String(error)}`
      );
      return ASO_ENV.appleWidgetKeyFallback;
    }
  }

  private mergeSessionHeaders(
    sessionHeaders: AppleAuthSessionHeaders,
    response: AxiosResponse
  ): AppleAuthSessionHeaders {
    const scnt = response.headers.scnt;
    const xAppleIdSessionId = response.headers["x-apple-id-session-id"];
    return {
      scnt: scnt ? String(scnt) : sessionHeaders.scnt,
      xAppleIdSessionId: xAppleIdSessionId
        ? String(xAppleIdSessionId)
        : sessionHeaders.xAppleIdSessionId,
    };
  }

  private mergeTrustedPhoneNumbers(
    ...sources: Array<AppleAuthChallengeResponse | undefined>
  ): AppleTrustedPhoneNumber[] {
    const merged = new Map<number, AppleTrustedPhoneNumber>();
    for (const source of sources) {
      const numbers = source?.trustedPhoneNumbers || [];
      for (const phone of numbers) merged.set(phone.id, phone);
    }
    return Array.from(merged.values());
  }

  private async handleTwoFactor(
    sessionHeaders: AppleAuthSessionHeaders
  ): Promise<AppleAuthSessionHeaders> {
    this.markUserActionRequired("two_factor");
    if (!this.promptUser && !hasInteractiveTerminal()) {
      throw new Error(
        "Interactive terminal is required to complete Apple two-factor authentication. Run 'aso auth' in a terminal and retry."
      );
    }
    logger.debug("[aso-auth] 2FA challenge detected");
    if (this.spinner)
      this.spinner.text = "Fetching 2FA verification methods...";
    const challengeResponse =
      await this.client.request<AppleAuthChallengeResponse>({
        method: "get",
        url: APPLE_IDMSA_BASE_URL,
        headers: this.twoFactorHeadersMinimal(sessionHeaders),
      });
    const latestHeadersFromChallenge = this.mergeSessionHeaders(
      sessionHeaders,
      challengeResponse
    );

    let body = challengeResponse.data || {};
    let phoneNumbers = body.trustedPhoneNumbers || [];
    if (phoneNumbers.length === 0) {
      const challengeRetry =
        await this.client.request<AppleAuthChallengeResponse>({
          method: "get",
          url: APPLE_IDMSA_BASE_URL,
          headers: this.twoFactorHeaders(latestHeadersFromChallenge),
        });
      body = challengeRetry.data || body;
      phoneNumbers = this.mergeTrustedPhoneNumbers(
        challengeResponse.data || {},
        challengeRetry.data || {}
      );
    }
    const noTrustedDevices = body.noTrustedDevices === true;
    const hasTrustedDevices =
      Array.isArray(body.trustedDevices) && body.trustedDevices.length > 0;
    const codeLength =
      typeof body.securityCode?.length === "number" &&
      Number.isFinite(body.securityCode.length) &&
      body.securityCode.length > 0
        ? body.securityCode.length
        : 6;
    logger.debug(
      `[aso-auth] 2FA methods: trusted-device + ${
        phoneNumbers.length > 0 ? `sms(${phoneNumbers.length})` : "no-sms"
      }`
    );
    let method: "trusteddevice" | "phone" = "trusteddevice";
    let selectedPhone:
      | Pick<AppleTrustedPhoneNumber, "id" | "numberWithDialCode">
      | undefined;
    let shouldRequestPhoneCode = true;

    if (noTrustedDevices && phoneNumbers.length === 1) {
      method = "phone";
      selectedPhone = phoneNumbers[0];
      shouldRequestPhoneCode = false;
    } else if (noTrustedDevices && phoneNumbers.length > 1) {
      method = "phone";
    } else {
      const methodChoices: Array<{
        name: string;
        value: "trusteddevice" | "phone";
      }> = [];
      if (hasTrustedDevices || !noTrustedDevices) {
        methodChoices.push({
          name: "Trusted device code (default)",
          value: "trusteddevice",
        });
      }
      if (phoneNumbers.length > 0) {
        methodChoices.push({
          name: "SMS / phone verification",
          value: "phone",
        });
      }
      if (methodChoices.length === 0) {
        if (
          payloadHasAppleServiceErrorCode(
            body,
            APPLE_TWO_FACTOR_DELIVERY_FAILURE_CODES
          )
        ) {
          throw this.withAppleAuthTrace(
            new AppleAuthResponseError({
              message: getTwoFactorVerificationErrorMessage(body),
              status: challengeResponse.status,
              payload: body,
              reason: "verification_delivery_failed",
            }),
            "2fa-method-selection",
            {
              status: challengeResponse.status,
              noTrustedDevices,
              trustedPhoneCount: phoneNumbers.length,
              hasTrustedDevices,
              failureCode: "-28248",
            }
          );
        }
        reportAppleContractChange({
          provider: "apple-auth",
          operation: "2fa-method-selection",
          endpoint: APPLE_IDMSA_BASE_URL,
          statusCode: challengeResponse.status,
          expectedContract:
            "2FA challenge returns at least one supported verification method",
          actualSignal: "no_supported_2fa_methods",
          context: {
            noTrustedDevices,
            trustedPhoneCount: phoneNumbers.length,
            hasTrustedDevices,
          },
          isTerminal: true,
          dedupeKey: "apple-auth-2fa-no-supported-methods",
        });
        throw this.withAppleAuthTrace(
          new Error("No supported 2FA verification methods were returned."),
          "2fa-method-selection"
        );
      }
      if (methodChoices.length === 1) {
        method = methodChoices[0].value;
      } else {
        const promptResult = await this.requestPrompt({
          kind: "two_factor_method",
          title: "Choose Verification Method",
          message: "Choose 2FA verification method:",
          choices: methodChoices.map((choice) => ({
            label: choice.name,
            value: choice.value,
          })),
        });
        if (promptResult.kind !== "two_factor_method") {
          throw new Error("Unexpected 2FA method prompt response.");
        }
        method =
          promptResult.value === "phone" ? "phone" : "trusteddevice";
      }
    }

    let verifyPath = "/verify/trusteddevice/securitycode";
    let codePromptMessage = `Enter ${codeLength}-digit trusted-device code:`;
    if (method === "phone") {
      if (!selectedPhone) {
        const phonePromptResult = await this.requestPrompt({
          kind: "trusted_phone",
          title: "Choose Verification Number",
          message: "Send verification code to:",
          choices: phoneNumbers.map((phone) => ({
            label: phone.numberWithDialCode,
            value: String(phone.id),
          })),
        });
        if (phonePromptResult.kind !== "trusted_phone") {
          throw new Error("Unexpected trusted phone prompt response.");
        }
        const selectedPhoneId = Number(phonePromptResult.value);
        selectedPhone = phoneNumbers.find((phone) => phone.id === selectedPhoneId);
        if (!selectedPhone) {
          throw new Error("Selected verification phone is no longer available.");
        }
      }

      const phoneId = selectedPhone.id as number;
      const mode = "sms";
      if (shouldRequestPhoneCode) {
        if (this.spinner)
          this.spinner.text = "Requesting SMS verification code...";
        const sendCodeResponse = await this.client.request({
          method: "put",
          url: `${APPLE_IDMSA_BASE_URL}/verify/phone`,
          headers: {
            ...this.twoFactorHeaders(latestHeadersFromChallenge),
            "Content-Type": "application/json",
          },
          data: { phoneNumber: { id: phoneId }, mode },
        });
        if (sendCodeResponse.status < 200 || sendCodeResponse.status >= 300) {
          logger.debug(
            `[aso-auth] 2FA SMS send error payload: ${summarizeAppleErrorPayload(
              sendCodeResponse.data
            )}`
          );
          throw this.withAppleAuthTrace(
            new Error(
              `2FA SMS send failed with status ${sendCodeResponse.status}`
            ),
            "2fa-send-code",
            {
              status: sendCodeResponse.status,
            }
          );
        }
        logger.debug(
          `[aso-auth] 2FA SMS requested for phoneId=${phoneId} status=${sendCodeResponse.status}`
        );
      }

      verifyPath = "/verify/phone/securitycode";
      codePromptMessage = `Enter ${codeLength}-digit code sent to ${selectedPhone.numberWithDialCode}:`;
    }
    let verifyResponse: AxiosResponse | undefined;
    let codePromptError: string | undefined;
    while (true) {
      const codeResponse = await this.requestPrompt({
        kind: "verification_code",
        title: "Enter Verification Code",
        message: codePromptMessage,
        digits: codeLength,
        errorMessage: codePromptError,
      });
      if (codeResponse.kind !== "verification_code") {
        throw new Error("Unexpected verification code prompt response.");
      }
      const code = codeResponse.code.trim();
      const verifyBody =
        method === "phone"
          ? {
              securityCode: { code },
              phoneNumber: { id: selectedPhone?.id as number },
              mode: "sms",
            }
          : {
              securityCode: { code },
            };

      if (this.spinner) this.spinner.text = "Verifying 2FA code...";
      verifyResponse = await this.client.request({
        method: "post",
        url: `${APPLE_IDMSA_BASE_URL}${verifyPath}`,
        headers: {
          ...this.twoFactorHeaders(latestHeadersFromChallenge),
          "Content-Type": "application/json",
        },
        data: verifyBody,
      });

      if (verifyResponse.status >= 200 && verifyResponse.status < 300) {
        break;
      }

      const isRetryableCodeError = isRetryableTwoFactorCodeError(
        verifyResponse.data
      );
      const verifyErrorMessage = getTwoFactorVerificationErrorMessage(
        verifyResponse.data
      );
      if (isRetryableCodeError) {
        logger.debug(
          `[aso-auth] 2FA verify error payload: ${summarizeAppleErrorPayload(
            verifyResponse.data
          )}`
        );
        codePromptError = verifyErrorMessage;
        logWithSpinnerPause(
          this.spinner,
          "warn",
          `${verifyErrorMessage} Please try again.`
        );
        continue;
      }

      codePromptError = undefined;

      logger.debug(
        `[aso-auth] 2FA verify error payload: ${summarizeAppleErrorPayload(
          verifyResponse.data
        )}`
      );
      throw this.withAppleAuthTrace(
        new Error(
          `2FA verification failed with status ${verifyResponse.status}: ${verifyErrorMessage}`
        ),
        "2fa-verify-code",
        {
          status: verifyResponse.status,
        }
      );
    }

    if (
      !verifyResponse ||
      verifyResponse.status < 200 ||
      verifyResponse.status >= 300
    ) {
      throw this.withAppleAuthTrace(
        new Error("2FA verification failed"),
        "2fa-verify-code",
        {
          status: verifyResponse?.status,
        }
      );
    }

    if (this.spinner)
      this.spinner.text = "Establishing trusted Apple session...";
    const verifiedHeaders = this.mergeSessionHeaders(latestHeadersFromChallenge, verifyResponse);
    const trustResponse = await this.client.request({
      method: "get",
      url: `${APPLE_IDMSA_BASE_URL}/2sv/trust`,
      headers: this.twoFactorHeaders(verifiedHeaders),
    });
    if (trustResponse.status < 200 || trustResponse.status >= 300) {
      logger.debug(
        `[aso-auth] 2FA trust error payload: ${summarizeAppleErrorPayload(
          trustResponse.data
        )}`
      );
      throw this.withAppleAuthTrace(
        new Error(`2FA trust failed with status ${trustResponse.status}`),
        "2fa-trust",
        {
          status: trustResponse.status,
        }
      );
    }
    if (this.spinner) this.spinner.text = "2FA verification successful.";
    return this.mergeSessionHeaders(verifiedHeaders, trustResponse);
  }

  private async followSingleRedirectHop(url: string): Promise<{
    status: number;
    nextUrl?: string;
    responseUrl: string;
  }> {
    const response = await this.client.request({
      method: "get",
      url,
      maxRedirects: 0,
    });
    const locationHeader = response.headers.location;
    const nextUrl =
      typeof locationHeader === "string"
        ? new URL(locationHeader, url).toString()
        : undefined;
    const responseUrl =
      (response.request?.res?.responseUrl as string | undefined) || url;
    return {
      status: response.status,
      nextUrl,
      responseUrl,
    };
  }

  private async performWebAuthHandoff(
    sessionHeaders: AppleAuthSessionHeaders
  ): Promise<{ sessionHeaders: AppleAuthSessionHeaders; nextUrl: string }> {
    const iframeId = this.authRequestContext?.frameId || `daw-${randomUUID()}`;

    const signinPageResponse = await this.client.request({
      method: "get",
      url: APPLE_IDMS_WEB_AUTH_SIGNIN_URL,
      maxRedirects: 0,
    });
    const latestSessionHeaders = this.mergeSessionHeaders(
      sessionHeaders,
      signinPageResponse
    );
    const formBody = new URLSearchParams({
      rememberMe: "false",
      grantCode: "",
      iframeId,
      requestUri: "/signin",
      appIdKey: APPLE_AUTH_CLIENT_ID,
      language: APPLE_AUTH_LANGUAGE,
      path: APPLE_AUTH_PATH,
      rv: "1",
      scnt: latestSessionHeaders.scnt,
    }).toString();

    const webAuthResponse = await this.client.request({
      method: "post",
      url: APPLE_IDMS_WEB_AUTH_SIGNIN_POST_URL,
      maxRedirects: 0,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://idmsa.apple.com",
        Referer: "https://idmsa.apple.com/",
      },
      data: formBody,
    });
    logger.debug(
      `[aso-auth] WebAuth handoff status=${webAuthResponse.status} location=${String(
        webAuthResponse.headers.location || "unknown"
      )}`
    );
    if (webAuthResponse.status < 300 || webAuthResponse.status >= 400) {
      throw this.withAppleAuthTrace(
        new Error(
          `WebAuth handoff failed with status ${webAuthResponse.status}`
        ),
        "webauth-handoff",
        {
          status: webAuthResponse.status,
        }
      );
    }

    const location = String(webAuthResponse.headers.location || "");
    if (!location.includes("searchads.apple.com")) {
      reportAppleContractChange({
        provider: "apple-auth",
        operation: "webauth-handoff",
        endpoint: APPLE_IDMS_WEB_AUTH_SIGNIN_POST_URL,
        statusCode: webAuthResponse.status,
        expectedContract:
          "WebAuth handoff redirects to a searchads.apple.com destination",
        actualSignal: `unexpected_redirect_destination hasLocation=${Boolean(
          location
        )}`,
        context: {
          iframeId,
        },
        isTerminal: true,
        dedupeKey: "apple-auth-webauth-unexpected-location",
      });
      throw this.withAppleAuthTrace(
        new Error(
          `WebAuth handoff redirected to unexpected location: ${location || "unknown"}`
        ),
        "webauth-handoff",
        {
          status: webAuthResponse.status,
          location: location || "unknown",
        }
      );
    }
    return {
      sessionHeaders: this.mergeSessionHeaders(
        latestSessionHeaders,
        webAuthResponse
      ),
      nextUrl: location,
    };
  }

  async establishAppAdsSession(
    sessionHeaders?: AppleAuthSessionHeaders,
    { maxAttempts = 5 }: { maxAttempts?: number } = {}
  ): Promise<void> {
    let lastFinalUrl = "";
    let latestSessionHeaders = sessionHeaders;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let startUrl = APPLE_APP_ADS_URL;
      if (latestSessionHeaders) {
        const handoff = await this.performWebAuthHandoff(latestSessionHeaders);
        latestSessionHeaders = handoff.sessionHeaders;
        startUrl = handoff.nextUrl;
      } else {
        await this.client.request({
          method: "get",
          url: APPLE_IDMS_WEB_AUTH_SIGNIN_URL,
          maxRedirects: 10,
        });
      }

      let currentUrl = startUrl;
      let resolved = false;
      for (let hop = 1; hop <= 6; hop += 1) {
        const hopResult = await this.followSingleRedirectHop(currentUrl);
        logger.debug(
          `[aso-auth] App Ads hop ${hop}: status=${hopResult.status} url=${currentUrl} next=${hopResult.nextUrl || "none"}`
        );
        if (
          hopResult.status >= 200 &&
          hopResult.status < 300 &&
          hopResult.responseUrl.includes("app-ads.apple.com")
        ) {
          lastFinalUrl = hopResult.responseUrl;
          resolved = true;
          break;
        }
        if (!hopResult.nextUrl) {
          lastFinalUrl = hopResult.responseUrl;
          break;
        }
        currentUrl = hopResult.nextUrl;
        lastFinalUrl = currentUrl;
      }
      if (resolved) {
        return;
      }

      logger.debug(
        `[aso-auth] App Ads session not ready yet (attempt ${attempt}/${maxAttempts}). finalUrl=${lastFinalUrl || "unknown"}`
      );
      if (attempt < maxAttempts) await sleep(1000);
    }

    throw this.withAppleAuthTrace(
      new Error(
        `Session redirected to Apple login, app-ads auth is not established (finalUrl=${lastFinalUrl || "unknown"})`
      ),
      "establish-app-ads-session",
      {
        finalUrl: lastFinalUrl || "unknown",
      }
    );
  }
}

export class AsoAuthService {
  private savedSessionRefresh: Promise<CookieJar | null> | null = null;
  private credentialSignIn: Promise<string> | null = null;

  constructor(private readonly cookieStore = asoCookieStoreService) {}

  async getCookieHeader(targetUrl = APPLE_SEARCH_ADS_URL): Promise<string> {
    const jar = new CookieJar(await this.cookieStore.loadCookies());
    return jar.toCookieHeaderFor(targetUrl);
  }

  async isAppAdsSignInRequired(): Promise<boolean> {
    const jar = new CookieJar(await this.cookieStore.loadCookies());
    try {
      const client = new AsoAuthHttpClient(jar);
      let currentUrl = APPLE_APP_ADS_URL;
      const visited = new Set<string>();
      while (visited.size < 6 && !visited.has(currentUrl)) {
        visited.add(currentUrl);
        const response = await client.request({
          method: "get",
          url: currentUrl,
          maxRedirects: 0,
          timeout: 5000,
          // Apple can close the connection after returning 503 for popularity.
          httpsAgent: false,
        });
        if (isAppleSignInUrl(response.request?.res?.responseUrl)) return true;
        const location = response.headers.location;
        if (response.status < 300 || response.status >= 400 || typeof location !== "string") return false;
        const next = new URL(location, currentUrl);
        if (isAppleSignInUrl(next.href)) return true;
        if (next.origin !== new URL(APPLE_APP_ADS_URL).origin &&
            next.origin !== new URL(APPLE_SEARCH_ADS_URL).origin) return false;
        currentUrl = next.href;
      }
      return false;
    } catch {
      // An inconclusive check leaves the original popularity failure in place.
      return false;
    }
  }

  private async reuseSavedAppAdsSession(mode: "silent" | "sign-in"): Promise<CookieJar | null> {
    const startedAt = Date.now();
    const session = await this.cookieStore.loadSession();
    if (!session?.cookies.length) return null;

    const jar = new CookieJar(session.cookies);
    const engine = new AsoAuthEngine(new AsoAuthHttpClient(jar), ASO_ENV.authMode);
    let phase: "establish-session" | "save-cookies" = "establish-session";
    try {
      await engine.establishAppAdsSession(undefined, mode === "silent" ? { maxAttempts: 1 } : undefined);
      phase = "save-cookies";
      const storedCookies = jar.toStoredCookies();
      if (
        !(await this.cookieStore.saveCookiesIfCurrent(storedCookies, session.version))
      ) {
        return new CookieJar(await this.cookieStore.loadCookies());
      }
      logger.debug(`[aso-auth] Reused existing session with ${storedCookies.length} cookies`);
      return jar;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const status = error instanceof AppleRetryCooldownError
        ? error.statusCode
        : error instanceof AppleAuthResponseError
          ? error.status
          : axios.isAxiosError(error) ? error.response?.status : undefined;
      logger.debug("[aso-auth] Saved session renewal failed", {
        mode,
        phase,
        durationMs: Date.now() - startedAt,
        errorCode: typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : undefined,
        status: typeof status === "number" ? status : undefined,
      });
      if (error instanceof AppleRetryCooldownError) throw error;
      return null;
    }
  }

  async refreshSavedAppAdsSession(targetUrl: string, rejectedCookieHeader: string): Promise<string | null> {
    const currentCookieHeader = await this.getCookieHeader(targetUrl);
    if (currentCookieHeader && currentCookieHeader !== rejectedCookieHeader) {
      return currentCookieHeader;
    }
    this.savedSessionRefresh ??= this.reuseSavedAppAdsSession("silent")
      .finally(() => { this.savedSessionRefresh = null; });
    const jar = await this.savedSessionRefresh;
    return jar?.toCookieHeaderFor(targetUrl) || null;
  }

  async reAuthenticate(options?: ReAuthenticateOptions): Promise<string> {
    if (this.credentialSignIn) return this.credentialSignIn;
    if (!options?.skipSavedSession && !options?.forcePromptCredentials && !options?.resetStoredCredentials) {
      const jar = await this.reuseSavedAppAdsSession("sign-in");
      const cookieHeader = jar?.toCookieHeaderFor(APPLE_POPULARITY_URL);
      if (cookieHeader) {
        options?.onSavedSessionReused?.();
        logger.info("Apple authentication successful.");
        return cookieHeader;
      }
    }

    this.credentialSignIn ??= this.authenticateWithCredentials(options)
      .finally(() => { this.credentialSignIn = null; });
    return this.credentialSignIn;
  }

  private async authenticateWithCredentials(options?: ReAuthenticateOptions): Promise<string> {
    const spinner = options?.silent ? undefined : ora("Authenticating with Apple Search Ads...").start();
    try {
      const authMode = ASO_ENV.authMode;
      const promptUser = async (
        prompt: AsoInteractivePrompt
      ): Promise<AsoInteractivePromptResponse> => {
        if (options?.promptHandler) {
          return options.promptHandler.prompt(prompt);
        }
        return promptWithCliAsoPrompt(prompt, { spinner });
      };
      const authenticateWith = async (
        credentials: AppleLoginCredentials
      ): Promise<string> => {
        const jar = new CookieJar(await this.cookieStore.loadCookies());
        const client = new AsoAuthHttpClient(jar);
        const mode: AsoAuthMode = authMode;
        const engine = new AsoAuthEngine(
          client,
          mode,
          spinner,
          options?.onUserActionRequired,
          options?.promptHandler || hasInteractiveTerminal() ? promptUser : undefined
        );
        await engine.ensureAuthenticated(credentials);
        const cookieHeader = jar.toCookieHeaderFor(APPLE_POPULARITY_URL);
        if (!cookieHeader) {
          throw new Error("Apple sign-in did not establish a Search Ads API session. Sign in to Apple Search Ads in a browser, verify account access, then retry 'aso auth'.");
        }

        if (spinner) spinner.text = "Saving refreshed Apple session...";
        const storedCookies = jar.toStoredCookies();
        await this.cookieStore.saveCookies(storedCookies);
        logger.debug(
          `[aso-auth] Saved ${storedCookies.length} cookies using mode=${mode}`
        );
        spinner?.succeed("Apple authentication successful.");
        return cookieHeader;
      };

      const promptForCredentials = async (): Promise<{
        credentials: AppleLoginCredentials;
        shouldRememberCredentials: boolean;
      }> => {
        options?.onUserActionRequired?.("credentials");
        if (!options?.promptHandler && !hasInteractiveTerminal()) {
          throw new Error(
            "Interactive terminal is required to enter Apple credentials. Run 'aso auth' in a terminal and retry."
          );
        }
        const promptedCredentials = await promptUser({
          kind: "apple_credentials",
          title: "Apple Sign In",
          message: "Enter your Apple ID and password to continue.",
        });
        if (promptedCredentials.kind !== "apple_credentials") {
          throw new Error("Unexpected Apple credentials prompt response.");
        }
        const credentials = {
          appleId: promptedCredentials.appleId.trim(),
          password: promptedCredentials.password,
        };
        if (!(await asoKeychainService.isAvailable())) {
          return { credentials, shouldRememberCredentials: false };
        }

        options?.onUserActionRequired?.("remember_credentials");
        const rememberCredentialsResponse = await promptUser({
          kind: "remember_credentials",
          title: "Save Credentials",
          message: "Remember Apple credentials in macOS Keychain?",
          defaultValue: options?.rememberCredentialsByDefault ?? false,
        });
        if (rememberCredentialsResponse.kind !== "remember_credentials") {
          throw new Error("Unexpected remember credentials prompt response.");
        }
        return {
          credentials,
          shouldRememberCredentials: rememberCredentialsResponse.remember,
        };
      };

      if (options?.resetStoredCredentials) {
        await asoKeychainService.clearCredentials();
      }

      const keychainCredentials = options?.forcePromptCredentials
        ? null
        : await asoKeychainService.loadCredentials();
      const promptedCredentials = keychainCredentials
        ? null
        : await promptForCredentials();
      const credentials =
        keychainCredentials ?? promptedCredentials?.credentials;
      if (!credentials) {
        throw new Error("Missing Apple credentials.");
      }

      try {
        const cookieHeader = await authenticateWith(credentials);
        if (promptedCredentials?.shouldRememberCredentials) {
          await asoKeychainService.saveCredentials(promptedCredentials.credentials);
        }
        return cookieHeader;
      } catch (error) {
        if (!keychainCredentials || !isInvalidAppleCredentialsError(error)) {
          throw error;
        }

        logger.debug(
          "[aso-auth] Stored keychain credentials were rejected by Apple. Clearing and prompting again."
        );
        await asoKeychainService.clearCredentials().catch(() => {
          logger.warn("Could not remove rejected Apple credentials from macOS Keychain.");
        });
        const fallbackPromptedCredentials = await promptForCredentials();
        const cookieHeader = await authenticateWith(
          fallbackPromptedCredentials.credentials
        );
        if (fallbackPromptedCredentials.shouldRememberCredentials) {
          await asoKeychainService.saveCredentials(
            fallbackPromptedCredentials.credentials
          );
        }
        return cookieHeader;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      spinner?.fail(`Apple authentication failed: ${message}`);
      throw error;
    }
  }
}

export const asoAuthService = new AsoAuthService();
