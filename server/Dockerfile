# syntax=docker/dockerfile:1
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Build from the root of the `suite` umbrella checkout (path dependencies on
# packages/kit-rs and apps/sarau/engine):
#   docker build -f apps/sarau/server/Dockerfile -t sarau-server .

FROM rust:1-bookworm AS builder
WORKDIR /src
COPY packages/kit-rs/Cargo.toml packages/kit-rs/Cargo.toml
COPY packages/kit-rs/src packages/kit-rs/src
COPY packages/kit-rs/examples packages/kit-rs/examples
COPY apps/sarau/engine apps/sarau/engine
COPY apps/sarau/server apps/sarau/server
RUN rm -rf apps/sarau/engine/target apps/sarau/server/target \
 && cargo build --release --locked --manifest-path apps/sarau/server/Cargo.toml

FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10560 --home-dir /data --shell /usr/sbin/nologin sarau \
 && mkdir -p /data && chown sarau:sarau /data
COPY --from=builder /src/apps/sarau/server/target/release/sarau-server /usr/local/bin/sarau-server
USER sarau
# Inside the container bind on all interfaces; publish ports ONLY on the host loopback:
#   docker run -p 127.0.0.1:4560:4560 -p 127.0.0.1:4561:4561 -p 127.0.0.1:4562:4562 \
#     -v <SUITE_DATA_ROOT>/sarau:/data sarau-server
ENV SARAU_DATA_DIR=/data \
    SARAU_BIND=0.0.0.0
EXPOSE 4560 4561 4562
VOLUME ["/data"]
ENTRYPOINT ["/usr/local/bin/sarau-server"]
CMD ["all"]
