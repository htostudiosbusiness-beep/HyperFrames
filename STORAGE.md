# Shared object storage

The HyperFrames shim stores render job state (`status.json`) and finished videos
(`output.mp4`) in shared S3-compatible object storage. This is required whenever
more than one shim replica is running: each replica has its own `/tmp`, so a poll
or file download cannot rely on local disk.

## Supported providers

Select providers in priority order with `HYPERFRAMES_STORAGE_PROVIDERS` (comma
separated). Reads check each configured provider until the object is found;
writes try them in order and quarantine a failing provider for
`HYPERFRAMES_STORAGE_FAILURE_COOLDOWN_MS` (default `30000` ms).

| Provider | Selector | Configuration |
| --- | --- | --- |
| Backblaze B2 | `b2` | `HYPERFRAMES_B2_ENDPOINT`, `HYPERFRAMES_B2_REGION`, `HYPERFRAMES_B2_BUCKET`, `HYPERFRAMES_B2_ACCESS_KEY_ID`, `HYPERFRAMES_B2_SECRET_ACCESS_KEY` (also accepts `B2_*` or `S3_FALLBACK_*` aliases) |
| Cloudflare R2 | `r2` | `HYPERFRAMES_R2_ENDPOINT` (or `R2_ENDPOINT` / `R2_ACCOUNT_ID`), `HYPERFRAMES_R2_REGION` (default `auto`), `HYPERFRAMES_R2_BUCKET`, `HYPERFRAMES_R2_ACCESS_KEY_ID`, `HYPERFRAMES_R2_SECRET_ACCESS_KEY` (also accepts `R2_*` aliases) |
| AWS S3 | `s3` | `HYPERFRAMES_S3_BUCKET` (or `S3_BUCKET`), `HYPERFRAMES_S3_REGION` / `AWS_REGION`, access key / secret (`HYPERFRAMES_S3_*` or `AWS_*`) |
| Any S3-compatible endpoint | `custom` | `HYPERFRAMES_STORAGE_ENDPOINT`, `HYPERFRAMES_STORAGE_REGION`, `HYPERFRAMES_STORAGE_BUCKET`, `HYPERFRAMES_STORAGE_ACCESS_KEY_ID`, `HYPERFRAMES_STORAGE_SECRET_ACCESS_KEY`, optional `HYPERFRAMES_STORAGE_SESSION_TOKEN` and `HYPERFRAMES_STORAGE_FORCE_PATH_STYLE` (default `true`) |

Shared options:

- `HYPERFRAMES_STORAGE_PREFIX` (default `hyperframes-renders`)
- Legacy `HF_S3_*` variables are still supported as a `custom` provider.
- If `HYPERFRAMES_STORAGE_PROVIDERS` is omitted, the shim auto-detects in the
  order `custom`, `b2`, `r2`, `s3`.

## Examples

B2 only (current production):

```bash
HYPERFRAMES_STORAGE_PROVIDERS=b2
# plus HYPERFRAMES_B2_* connection variables
```

R2 primary, B2 fallback:

```bash
HYPERFRAMES_STORAGE_PROVIDERS=r2,b2
# plus R2_* and HYPERFRAMES_B2_* variables
```

A new S3-compatible provider (MinIO, Wasabi, Spaces, etc.):

```bash
HYPERFRAMES_STORAGE_PROVIDERS=custom
HYPERFRAMES_STORAGE_ENDPOINT=https://s3.example.com
HYPERFRAMES_STORAGE_REGION=us-east-1
HYPERFRAMES_STORAGE_BUCKET=my-bucket
HYPERFRAMES_STORAGE_ACCESS_KEY_ID=...
HYPERFRAMES_STORAGE_SECRET_ACCESS_KEY=...
```

Provider resolution and failover live in `storage.js`; the shim only calls
`put`, `readJson`, and `getObject`.
