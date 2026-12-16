"use strict";

// Provider-agnostic S3-compatible object storage for the HyperFrames shim.
//
// Supported presets:
//   custom - any S3-compatible endpoint (MinIO, Wasabi, DigitalOcean Spaces, ...)
//   b2     - Backblaze B2 S3 API (env: B2_* or S3_FALLBACK_*)
//   r2     - Cloudflare R2 (env: R2_*)
//   s3     - AWS S3 (env: AWS_* + S3 bucket)
//
// Multiple providers can be configured in priority order with
// HYPERFRAMES_STORAGE_PROVIDERS=r2,b2 (first working writer wins; reads try
// every configured provider until the object is found). Failed providers are
// quarantined briefly so a broken backend (e.g. R2 not entitled) does not slow
// every request while B2 serves traffic.

const { S3Client, PutObjectCommand, GetObjectCommand } = require("@aws-sdk/client-s3");

const DEFAULT_PREFIX = "hyperframes-renders";
const DEFAULT_COOLDOWN_MS = 30000;

function envVal(env, ...names) {
  for (const name of names) {
    const value = env[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function envBool(env, names, defaultValue) {
  const value = envVal(env, ...names);
  if (!value) return defaultValue;
  return !["0", "false", "no", "off"].includes(value.toLowerCase());
}

function sharedPrefix(env) {
  return envVal(
    env,
    "HYPERFRAMES_STORAGE_PREFIX",
    "HF_STORAGE_PREFIX",
    "HF_S3_PREFIX",
    "STORAGE_PREFIX"
  ) || DEFAULT_PREFIX;
}

function normalizeProviderName(raw) {
  const name = String(raw || "").trim().toLowerCase();
  if (["aws", "aws-s3", "amazon-s3"].includes(name)) return "s3";
  if (["s3compatible", "s3-compatible", "minio", "wasabi", "spaces", "digitalocean", "other"].includes(name)) {
    return "custom";
  }
  return name;
}

function providerConfig(name, env) {
  const prefix = sharedPrefix(env);
  if (name === "custom") {
    const endpoint = envVal(env, "HYPERFRAMES_STORAGE_ENDPOINT", "HF_STORAGE_ENDPOINT", "HF_S3_ENDPOINT");
    const bucket = envVal(env, "HYPERFRAMES_STORAGE_BUCKET", "HF_STORAGE_BUCKET", "HF_S3_BUCKET");
    const accessKeyId = envVal(env, "HYPERFRAMES_STORAGE_ACCESS_KEY_ID", "HF_STORAGE_ACCESS_KEY_ID", "HF_S3_ACCESS_KEY_ID");
    const secretAccessKey = envVal(env, "HYPERFRAMES_STORAGE_SECRET_ACCESS_KEY", "HF_STORAGE_SECRET_ACCESS_KEY", "HF_S3_SECRET_ACCESS_KEY");
    const region = envVal(env, "HYPERFRAMES_STORAGE_REGION", "HF_STORAGE_REGION", "HF_S3_REGION") || "us-east-1";
    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
    return {
      name: "custom",
      endpoint,
      bucket,
      region,
      accessKeyId,
      secretAccessKey,
      sessionToken: envVal(env, "HYPERFRAMES_STORAGE_SESSION_TOKEN", "HF_S3_SESSION_TOKEN"),
      forcePathStyle: envBool(env, ["HYPERFRAMES_STORAGE_FORCE_PATH_STYLE", "HF_S3_FORCE_PATH_STYLE"], true),
      prefix,
    };
  }
  if (name === "b2") {
    const region = envVal(env, "HYPERFRAMES_B2_REGION", "B2_REGION", "B2_REGION_NAME", "S3_FALLBACK_REGION") || "us-east-005";
    const endpoint = envVal(env, "HYPERFRAMES_B2_ENDPOINT", "B2_ENDPOINT", "S3_FALLBACK_ENDPOINT") || `https://s3.${region}.backblazeb2.com`;
    const bucket = envVal(env, "HYPERFRAMES_B2_BUCKET", "B2_BUCKET", "B2_BUCKET_NAME", "S3_FALLBACK_BUCKET");
    const accessKeyId = envVal(env, "HYPERFRAMES_B2_ACCESS_KEY_ID", "B2_ACCESS_KEY_ID", "B2_KEY_ID", "B2_APPLICATION_KEY_ID", "S3_FALLBACK_ACCESS_KEY_ID");
    const secretAccessKey = envVal(env, "HYPERFRAMES_B2_SECRET_ACCESS_KEY", "B2_SECRET_ACCESS_KEY", "B2_APPLICATION_KEY", "S3_FALLBACK_SECRET_ACCESS_KEY");
    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
    return {
      name: "b2",
      endpoint,
      bucket,
      region,
      accessKeyId,
      secretAccessKey,
      forcePathStyle: true,
      prefix,
    };
  }
  if (name === "r2") {
    const accountId = envVal(env, "HYPERFRAMES_R2_ACCOUNT_ID", "R2_ACCOUNT_ID");
    const endpoint = envVal(env, "HYPERFRAMES_R2_ENDPOINT", "R2_ENDPOINT") || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : "");
    const bucket = envVal(env, "HYPERFRAMES_R2_BUCKET", "R2_BUCKET");
    const accessKeyId = envVal(env, "HYPERFRAMES_R2_ACCESS_KEY_ID", "R2_ACCESS_KEY_ID");
    const secretAccessKey = envVal(env, "HYPERFRAMES_R2_SECRET_ACCESS_KEY", "R2_SECRET_ACCESS_KEY");
    const region = envVal(env, "HYPERFRAMES_R2_REGION", "R2_REGION") || "auto";
    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
    return {
      name: "r2",
      endpoint,
      bucket,
      region,
      accessKeyId,
      secretAccessKey,
      sessionToken: envVal(env, "HYPERFRAMES_R2_SESSION_TOKEN", "R2_SESSION_TOKEN"),
      forcePathStyle: true,
      prefix,
    };
  }
  if (name === "s3") {
    const region = envVal(env, "HYPERFRAMES_S3_REGION", "AWS_REGION", "AWS_DEFAULT_REGION") || "us-east-1";
    const bucket = envVal(env, "HYPERFRAMES_S3_BUCKET", "AWS_S3_BUCKET", "S3_BUCKET");
    const accessKeyId = envVal(env, "HYPERFRAMES_S3_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID");
    const secretAccessKey = envVal(env, "HYPERFRAMES_S3_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY");
    const endpoint = envVal(env, "HYPERFRAMES_S3_ENDPOINT", "S3_ENDPOINT");
    if (!bucket || !accessKeyId || !secretAccessKey) return null;
    return {
      name: "s3",
      endpoint,
      bucket,
      region,
      accessKeyId,
      secretAccessKey,
      sessionToken: envVal(env, "HYPERFRAMES_S3_SESSION_TOKEN", "AWS_SESSION_TOKEN"),
      forcePathStyle: envBool(env, ["HYPERFRAMES_S3_FORCE_PATH_STYLE"], !!endpoint),
      prefix,
    };
  }
  return null;
}

function resolveProviderConfigs(env, log = console) {
  const names = [];
  const requested = envVal(
    env,
    "HYPERFRAMES_STORAGE_PROVIDERS",
    "HYPERFRAMES_STORAGE_PROVIDER",
    "HF_STORAGE_PROVIDERS",
    "HF_STORAGE_PROVIDER",
    "HF_S3_PROVIDER"
  );
  if (requested) {
    for (const token of requested.split(",")) {
      const name = normalizeProviderName(token);
      if (!name) continue;
      if (!["custom", "b2", "r2", "s3"].includes(name)) {
        if (log && log.warn) log.warn(`Ignoring unknown storage provider: ${token}`);
        continue;
      }
      if (!names.includes(name)) names.push(name);
    }
  } else {
    // Auto-detect. Prefer an explicitly supplied generic endpoint first, then
    // presets. B2 is ahead of R2 because it is the active production fallback
    // while the R2 subscription is unavailable; set HYPERFRAMES_STORAGE_PROVIDERS
    // explicitly to change priority/failover order.
    for (const name of ["custom", "b2", "r2", "s3"]) {
      if (providerConfig(name, env)) names.push(name);
    }
  }

  const configs = [];
  const seen = new Set();
  for (const name of names) {
    const cfg = providerConfig(name, env);
    if (!cfg) {
      if (log && log.warn) log.warn(`Storage provider "${name}" is requested but its configuration is incomplete`);
      continue;
    }
    const dedupe = `${cfg.endpoint}|${cfg.bucket}|${cfg.region}|${cfg.accessKeyId}|${cfg.prefix}|${cfg.forcePathStyle}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    configs.push(cfg);
  }
  return configs;
}

function isMissingObjectError(err) {
  if (!err) return false;
  const status = err.$metadata && err.$metadata.httpStatusCode;
  const name = String(err.name || err.Code || "");
  const message = String(err.message || "");
  if (name === "NoSuchKey" || name === "NotFound" || status === 404) return true;
  // Backblaze B2 restricted application keys return 403 AccessDenied
  // ("Cannot access bucket") instead of 404 when GET/HEAD targets a key that
  // does not exist. Treat it as a miss for reads; writes still fail loudly.
  if (status === 403 && /cannot access bucket/i.test(message)) return true;
  return false;
}

function errorText(err) {
  return `${(err && err.name) || "Error"}: ${(err && err.message) || String(err)}`;
}

function createStorageRouter(env = process.env, log = console) {
  const configs = resolveProviderConfigs(env, log);
  const cooldownRaw = envVal(env, "HYPERFRAMES_STORAGE_FAILURE_COOLDOWN_MS");
  const cooldownParsed = cooldownRaw === "" ? NaN : Number(cooldownRaw);
  const cooldownMs = Number.isFinite(cooldownParsed) && cooldownParsed >= 0 ? cooldownParsed : DEFAULT_COOLDOWN_MS;

  const providers = configs.map((cfg) => {
    const clientConfig = {
      region: cfg.region,
      forcePathStyle: cfg.forcePathStyle,
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
        ...(cfg.sessionToken ? { sessionToken: cfg.sessionToken } : {}),
      },
      // R2 and some S3-compatible providers reject the optional CRC checksum
      // headers that newer AWS SDK v3 versions add by default.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    };
    if (cfg.endpoint) clientConfig.endpoint = cfg.endpoint;
    return {
      ...cfg,
      client: new S3Client(clientConfig),
      unhealthyUntil: 0,
      lastError: "",
      lastLoggedError: "",
    };
  });

  function describeProvider(p) {
    return `${p.name} bucket=${p.bucket} endpoint=${p.endpoint || "aws-default"} region=${p.region}`;
  }

  function keyFor(provider, relativeKey) {
    const clean = String(relativeKey || "").replace(/^\/+/, "");
    return provider.prefix ? `${provider.prefix}/${clean}` : clean;
  }

  function markHealthy(provider) {
    provider.unhealthyUntil = 0;
    provider.lastError = "";
    provider.lastLoggedError = "";
  }

  function markFailed(provider, err) {
    const now = Date.now();
    const text = errorText(err);
    provider.lastError = text;
    provider.unhealthyUntil = now + cooldownMs;
    if (provider.lastLoggedError !== text) {
      provider.lastLoggedError = text;
      if (log && log.warn) {
        log.warn(`Storage provider "${provider.name}" failed (${describeProvider(provider)}): ${text}; retrying after ${cooldownMs}ms`);
      }
    }
  }

  function activeProviders() {
    const now = Date.now();
    const healthy = providers.filter((p) => p.unhealthyUntil <= now);
    if (healthy.length) return healthy;
    if (!providers.length) return [];
    // All providers are cooling down: retry in order so recovery is automatic.
    return providers.slice().sort((a, b) => a.unhealthyUntil - b.unhealthyUntil);
  }

  return {
    enabled: providers.length > 0,
    providers,
    providerNames: providers.map((p) => p.name),
    cooldownMs,
    describe() {
      if (!providers.length) return "disabled (local disk only)";
      return providers.map(describeProvider).join(" | ");
    },
    keyFor(provider, relativeKey) {
      return keyFor(provider, relativeKey);
    },
    async put(relativeKey, body, contentType) {
      if (!providers.length) return null;
      const errors = [];
      for (const provider of activeProviders()) {
        try {
          await provider.client.send(
            new PutObjectCommand({
              Bucket: provider.bucket,
              Key: keyFor(provider, relativeKey),
              Body: body,
              ContentType: contentType,
            })
          );
          markHealthy(provider);
          return provider.name;
        } catch (err) {
          markFailed(provider, err);
          errors.push(`${provider.name}: ${errorText(err)}`);
        }
      }
      throw new Error(`all storage providers failed for ${relativeKey}: ${errors.join("; ")}`);
    },
    async getObject(relativeKey) {
      if (!providers.length) return null;
      const errors = [];
      for (const provider of activeProviders()) {
        try {
          const object = await provider.client.send(
            new GetObjectCommand({
              Bucket: provider.bucket,
              Key: keyFor(provider, relativeKey),
            })
          );
          markHealthy(provider);
          return {
            body: object.Body,
            contentLength: object.ContentLength,
            contentType: object.ContentType,
            provider: provider.name,
          };
        } catch (err) {
          if (isMissingObjectError(err)) continue;
          markFailed(provider, err);
          errors.push(`${provider.name}: ${errorText(err)}`);
        }
      }
      if (errors.length) {
        throw new Error(`object read failed for ${relativeKey}: ${errors.join("; ")}`);
      }
      return null;
    },
    async readJson(relativeKey) {
      if (!providers.length) return null;
      const candidates = [];
      for (const provider of activeProviders()) {
        try {
          const object = await provider.client.send(
            new GetObjectCommand({
              Bucket: provider.bucket,
              Key: keyFor(provider, relativeKey),
            })
          );
          markHealthy(provider);
          const bytes = await object.Body.transformToByteArray();
          const parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
          const updatedAt = parsed && parsed.updatedAt ? Date.parse(parsed.updatedAt) : NaN;
          candidates.push({
            parsed,
            updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
          });
        } catch (err) {
          if (isMissingObjectError(err)) continue;
          markFailed(provider, err);
        }
      }
      if (!candidates.length) return null;
      // After a mid-job provider failover, a recovered primary can still hold
      // an older running status while the fallback holds the terminal one.
      // Always return the newest status by updatedAt across all providers.
      candidates.sort((a, b) => b.updatedAt - a.updatedAt);
      return candidates[0].parsed;
    },
  };
}

module.exports = {
  createStorageRouter,
  resolveProviderConfigs,
  isMissingObjectError,
  normalizeProviderName,
};
