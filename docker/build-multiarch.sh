#!/bin/sh
# Build the hub image for linux/amd64 and linux/arm64 with buildx, on this computer only. Nothing is pushed: the result is
# an OCI archive (a multi-platform image can't be loaded into the local image store) under dist/.
#
#   docker/build-multiarch.sh [--build-arg DOTNET=1 ...]      all of its arguments go to `docker buildx build`
#
# Environment: IMAGE (name:tag recorded in the archive, default glassgames-hub:dev), OUT (archive path, default
# dist/glassgames-hub-oci.tar), PLATFORMS (default linux/amd64,linux/arm64).
# To run one platform here instead: docker buildx build --load --platform linux/arm64 -t glassgames-hub:dev .
set -eu
cd "$(dirname "$0")/.."
IMAGE=${IMAGE:-glassgames-hub:dev}
OUT=${OUT:-dist/glassgames-hub-oci.tar}
PLATFORMS=${PLATFORMS:-linux/amd64,linux/arm64}
mkdir -p "$(dirname "$OUT")"
# A builder that can do several platforms (the default docker driver can't); made once, local only.
if ! docker buildx inspect glassgames-multiarch >/dev/null 2>&1; then
  docker buildx create --name glassgames-multiarch --driver docker-container >/dev/null
fi
# --output type=oci writes a file; there is no --push here, and nothing in this script talks to a registry but pulling the base image.
docker buildx build --builder glassgames-multiarch --platform "$PLATFORMS" --tag "$IMAGE" --output "type=oci,dest=$OUT" "$@" .
echo "built $IMAGE for $PLATFORMS: $OUT (not pushed)"
