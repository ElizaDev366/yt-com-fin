import crypto from "node:crypto";
import fs from "node:fs";

import {
  APPLE_CLIENT_ID,
  APPLE_CLIENT_SECRET,
  APPLE_KEY_ID,
  APPLE_PRIVATE_KEY,
  APPLE_PRIVATE_KEY_PATH,
  APPLE_TEAM_ID,
  AUTH_ALLOWED_PROVIDERS,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
} from "./config.js";

const JWKS_CACHE_MS = 60 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;
const jwksCache = new Map();
const allowedProviderIds = new Set(AUTH_ALLOWED_PROVIDERS);

class OAuthError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "OAuthError";
    this.statusCode = statusCode;
  }
}

function providerDefinition(providerId) {
  if (providerId === "google") {
    return {
      id: "google",
      label: "Google",
      issuer: "https://accounts.google.com",
      alternateIssuers: ["accounts.google.com"],
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      jwksUri: "https://www.googleapis.com/oauth2/v3/certs",
      clientId: GOOGLE_CLIENT_ID,
      clientSecret: () => GOOGLE_CLIENT_SECRET,
      configured: Boolean(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET),
      scope: "openid email profile",
      responseMode: "query",
    };
  }

  if (providerId === "apple") {
    return {
      id: "apple",
      label: "Apple",
      issuer: "https://appleid.apple.com",
      alternateIssuers: [],
      authorizationEndpoint: "https://appleid.apple.com/auth/authorize",
      tokenEndpoint: "https://appleid.apple.com/auth/token",
      jwksUri: "https://appleid.apple.com/auth/keys",
      clientId: APPLE_CLIENT_ID,
      clientSecret: appleClientSecret,
      configured: Boolean(APPLE_CLIENT_ID && hasAppleClientSecretConfig()),
      scope: "openid email name",
      responseMode: "form_post",
    };
  }

  return null;
}

export function enabledOAuthProviders() {
  return ["google", "apple"]
    .map(providerDefinition)
    .filter((provider) => provider?.configured && allowedProviderIds.has(provider.id))
    .map((provider) => ({
      id: provider.id,
      label: provider.label,
    }));
}

export function oauthProvider(providerId) {
  const provider = providerDefinition(providerId);
  if (!provider?.configured || !allowedProviderIds.has(provider.id)) {
    throw new OAuthError("That sign-in provider is not configured.", 404);
  }
  return provider;
}

export function oauthAuthorizationUrl(providerId, { redirectUri, state, nonce }) {
  const provider = oauthProvider(providerId);
  const url = new URL(provider.authorizationEndpoint);
  url.searchParams.set("client_id", provider.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", provider.scope);
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  if (provider.responseMode !== "query") url.searchParams.set("response_mode", provider.responseMode);
  return url.toString();
}

export async function exchangeAuthorizationCode(providerId, { code, redirectUri, nonce, profile = null }) {
  const provider = oauthProvider(providerId);
  const clientSecret = provider.clientSecret();
  if (!clientSecret) throw new OAuthError(`${provider.label} sign-in is missing its client secret.`, 500);

  const response = await fetch(provider.tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: provider.clientId,
      client_secret: clientSecret,
      code,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
    }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new OAuthError(payload?.error_description || payload?.error || `${provider.label} token exchange failed.`);
  }
  if (!payload.id_token) throw new OAuthError(`${provider.label} did not return an ID token.`);

  const claims = await verifyIdToken(providerId, payload.id_token, { nonce });
  return normalizeOAuthProfile(provider, claims, profile);
}

export function decodeJwtPayload(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new OAuthError("Invalid ID token.");
  return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
}

export async function verifyIdToken(providerId, token, { nonce }) {
  const provider = oauthProvider(providerId);
  const [encodedHeader, encodedPayload, encodedSignature] = String(token || "").split(".");
  if (!encodedHeader || !encodedPayload || !encodedSignature) throw new OAuthError("Invalid ID token.");

  const header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  if (header.alg !== "RS256") throw new OAuthError("Unsupported ID token signing algorithm.");

  const jwk = await signingKey(provider, header.kid);
  const key = crypto.createPublicKey({ key: jwk, format: "jwk" });
  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(`${encodedHeader}.${encodedPayload}`);
  verifier.end();
  if (!verifier.verify(key, Buffer.from(encodedSignature, "base64url"))) {
    throw new OAuthError("ID token signature verification failed.");
  }

  validateClaims(provider, claims, nonce);
  return claims;
}

async function signingKey(provider, keyId) {
  let jwks = await cachedJwks(provider);
  let key = jwks.keys?.find((candidate) => candidate.kid === keyId);
  if (!key) {
    jwksCache.delete(provider.id);
    jwks = await cachedJwks(provider);
    key = jwks.keys?.find((candidate) => candidate.kid === keyId);
  }
  if (!key) throw new OAuthError("Could not find a matching ID token signing key.");
  return key;
}

async function cachedJwks(provider) {
  const cached = jwksCache.get(provider.id);
  if (cached && cached.expiresAt > Date.now()) return cached.jwks;

  const response = await fetch(provider.jwksUri);
  const jwks = await response.json().catch(() => ({}));
  if (!response.ok || !Array.isArray(jwks.keys)) {
    throw new OAuthError(`Could not fetch ${provider.label} signing keys.`, 502);
  }
  jwksCache.set(provider.id, { jwks, expiresAt: Date.now() + JWKS_CACHE_MS });
  return jwks;
}

function validateClaims(provider, claims, nonce) {
  const validIssuers = new Set([provider.issuer, ...provider.alternateIssuers]);
  if (!validIssuers.has(claims.iss)) throw new OAuthError("ID token issuer did not match.");

  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(provider.clientId)) throw new OAuthError("ID token audience did not match.");

  const now = Math.floor(Date.now() / 1000);
  if (Number(claims.exp || 0) < now - CLOCK_SKEW_SECONDS) throw new OAuthError("ID token has expired.");
  if (claims.nbf !== undefined && Number(claims.nbf) > now + CLOCK_SKEW_SECONDS) {
    throw new OAuthError("ID token is not valid yet.");
  }
  if (claims.iat !== undefined && Number(claims.iat) > now + CLOCK_SKEW_SECONDS) {
    throw new OAuthError("ID token issue time is in the future.");
  }
  if (nonce && claims.nonce !== nonce) throw new OAuthError("ID token nonce did not match.");
  if (!claims.sub) throw new OAuthError("ID token is missing a subject.");
}

function normalizeOAuthProfile(provider, claims, profile) {
  const emailVerified = claims.email_verified === true || claims.email_verified === "true";
  const email = emailVerified && claims.email ? String(claims.email).trim() : "";
  const callbackName = profile?.name
    ? [profile.name.firstName, profile.name.lastName].filter(Boolean).join(" ")
    : "";
  const name = String(claims.name || callbackName || email || `${provider.label} user`).trim();

  return {
    provider: provider.id,
    providerLabel: provider.label,
    providerUserId: String(claims.sub),
    email,
    name,
    pictureUrl: String(claims.picture || ""),
  };
}

function hasAppleClientSecretConfig() {
  return Boolean(
    APPLE_CLIENT_SECRET ||
      (APPLE_TEAM_ID && APPLE_KEY_ID && (APPLE_PRIVATE_KEY || APPLE_PRIVATE_KEY_PATH)),
  );
}

function appleClientSecret() {
  if (APPLE_CLIENT_SECRET) return APPLE_CLIENT_SECRET;
  if (!hasAppleClientSecretConfig()) return "";

  const issuedAt = Math.floor(Date.now() / 1000);
  const header = base64urlJson({ alg: "ES256", kid: APPLE_KEY_ID, typ: "JWT" });
  const payload = base64urlJson({
    iss: APPLE_TEAM_ID,
    iat: issuedAt,
    exp: issuedAt + 60 * 60,
    aud: "https://appleid.apple.com",
    sub: APPLE_CLIENT_ID,
  });
  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign("SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign({ key: applePrivateKey(), dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${signingInput}.${signature}`;
}

function applePrivateKey() {
  const key = APPLE_PRIVATE_KEY_PATH
    ? fs.readFileSync(APPLE_PRIVATE_KEY_PATH, "utf8")
    : APPLE_PRIVATE_KEY;
  return key.replace(/\\n/g, "\n");
}

function base64urlJson(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}
