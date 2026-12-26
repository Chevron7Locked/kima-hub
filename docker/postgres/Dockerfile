# Patched pgvector Postgres for the split and development stacks. The upstream 0.8.7-pg16 tag ships stale
# Debian packages and a gosu binary built with an old Go stdlib; upgrade the packages and rebuild gosu with
# the current Go toolchain. Keep the base tag on the pgvector 0.8.7 / PostgreSQL 16 series the all-in-one uses.
FROM golang:1.27-bookworm AS gosu-build
RUN git clone --depth 1 --branch 1.20 https://github.com/tianon/gosu /src \
    && cd /src \
    && CGO_ENABLED=0 go build -ldflags "-s -w" -o /gosu .

FROM pgvector/pgvector:0.8.7-pg16
RUN apt-get update \
    && apt-get upgrade -y \
    && rm -rf /var/lib/apt/lists/*
COPY --from=gosu-build /gosu /usr/local/bin/gosu
RUN chmod +x /usr/local/bin/gosu && gosu --version
