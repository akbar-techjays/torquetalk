#!/usr/bin/env bash
# Deploy TorqueTalk to Cloud Run: one public HTTPS link (the phone microphone works without certificates).
#   scripts/deploy-cloudrun.sh <gcp-project-id> [region]
# Needs: gcloud installed and logged in (`gcloud auth login`), billing (credits) on the project, GEMINI_API_KEY in .env.
# The Gemini key goes into Secret Manager straight from .env; it is never printed.
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT="${1:?usage: scripts/deploy-cloudrun.sh <gcp-project-id> [region]}"
REGION="${2:-asia-south1}"
BUDGET="${DAILY_BUDGET_INR:-300}" # Gemini spend per day for the public demo; 0 = no limit
envval() { grep -E "^$1=" .env 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r"' || true; }
MODEL="$(envval GEMINI_LIVE_MODEL)"; MODEL="${MODEL:-gemini-3.8-live}"
APIV="$(envval GEMINI_API_VERSION)"; APIV="${APIV:-v1alpha}"

command -v gcloud >/dev/null || { echo "✘ gcloud is not installed: brew install --cask google-cloud-sdk, then gcloud auth login"; exit 1; }
[ -n "$(envval GEMINI_API_KEY)" ] || { echo "✘ GEMINI_API_KEY is missing in .env"; exit 1; }

echo "▸ Project $PROJECT, region $REGION"
gcloud config set project "$PROJECT" >/dev/null
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com

echo "▸ Secrets"
if gcloud secrets describe gemini-api-key >/dev/null 2>&1; then
  printf '%s' "$(envval GEMINI_API_KEY)" | gcloud secrets versions add gemini-api-key --data-file=- >/dev/null
else
  printf '%s' "$(envval GEMINI_API_KEY)" | gcloud secrets create gemini-api-key --replication-policy=automatic --data-file=- >/dev/null
fi
if ! gcloud secrets describe tt-session >/dev/null 2>&1; then
  openssl rand -hex 32 | tr -d '\n' | gcloud secrets create tt-session --replication-policy=automatic --data-file=- >/dev/null
fi
SA="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')-compute@developer.gserviceaccount.com"
for s in gemini-api-key tt-session; do
  gcloud secrets add-iam-policy-binding "$s" --member="serviceAccount:$SA" --role=roles/secretmanager.secretAccessor >/dev/null
done

# New projects: the default compute account builds the image from source and needs the builder role.
gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$SA" --role=roles/run.builder --condition=None >/dev/null

echo "▸ Building and deploying (3-5 minutes)"
# One instance: the job data and the agent sessions live in that process. Long timeout for the voice WebSockets.
gcloud run deploy torquetalk --source . --region "$REGION" --allow-unauthenticated \
  --min-instances 1 --max-instances 1 --session-affinity --timeout 3600 --concurrency 100 \
  --cpu 1 --memory 1Gi \
  --set-env-vars "GEMINI_LIVE_MODEL=$MODEL,GEMINI_API_VERSION=$APIV,DEMO_LOGINS=1,PERSIST=0,DAILY_BUDGET_INR=$BUDGET" \
  --set-secrets "GEMINI_API_KEY=gemini-api-key:latest,SESSION_SECRET=tt-session:latest"

URL="$(gcloud run services describe torquetalk --region "$REGION" --format='value(status.url)')"
echo
echo "✔ TorqueTalk is live: $URL/login"
echo "  Logins: R01/1111 reception · M01/2222 Mani · M02/3333 Karthik · G01/9999 manager (one-tap buttons on /login)"
echo "  Gemini spend is capped at ₹$BUDGET a day (DAILY_BUDGET_INR)."
