# Speech recognition for Gora: TinyASR (https://github.com/dkaraush/tinyasr, Apache-2.0) behind the OpenAI audio API.
# The image carries the Russian-English-Ukrainian model; `fetch-models.sh` puts the other languages into the volume.
FROM rust:1.94-slim-trixie AS build
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /src
# The library at a pinned commit, without its 2 GB of models.
ARG TINYASR_COMMIT=c2e03f26442ab2e4b9e14c3919a85eede2f86d84
RUN git init -q vendor/tinyasr && cd vendor/tinyasr \
 && git remote add origin https://github.com/dkaraush/tinyasr.git && git config remote.origin.promisor true && git config remote.origin.partialclonefilter blob:none \
 && git sparse-checkout set --no-cone '/src/*' '/include/*' /Cargo.toml /README.md /LICENSE \
 && git fetch -q --depth 1 --filter=blob:none origin "$TINYASR_COMMIT" && git checkout -q FETCH_HEAD
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo test --release --locked && cargo build --release --locked

FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg curl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY fetch-models.sh models.sha256 ./
RUN sh fetch-models.sh /app/models en-ru-uk.tzf.gz silero_vad.onnx.gz tinylid.bin.gz tinypar.tpar.gz
COPY --from=build /src/target/release/gora-tinyasr /usr/local/bin/
RUN mkdir /models
USER nobody
ENV TINYASR_MODELS=/app/models:/models
CMD ["gora-tinyasr"]
