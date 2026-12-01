FROM golang:1.24.11-bookworm AS build

ARG MINIO_COMMIT=9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a
RUN git clone https://github.com/minio/minio.git /src \
    && cd /src \
    && git checkout --detach "$MINIO_COMMIT" \
    && go build -trimpath -ldflags='-s -w' -o /out/minio ./cmd/minio

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --home-dir /data minio \
    && mkdir /data \
    && chown minio:minio /data
COPY --from=build /out/minio /usr/local/bin/minio
USER minio
EXPOSE 9000 9001
